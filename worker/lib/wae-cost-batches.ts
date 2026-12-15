import { costFence, spendBusy, withCostLease } from "./wae-cost-lease";
import type { Env } from "../types";
import { pointId, visiblePoints } from "./wae-cost-receipts";
import { utcDayString } from "./click-archive";
import { DEFAULT_HOT_DAYS, clickCostGroupKey, clickCostMetadataKey, getWaeDataset, isWaeReadReady, MAX_WAE_COST_WRITES_PER_INVOCATION, writeCostAdjustmentDataPoint } from "./wae-clicks";

type Adjustment = Parameters<typeof writeCostAdjustmentDataPoint>[1];
type PendingPoint = Adjustment & { accepted?: boolean; owner?: string };
export type CostScope = { lease?: string; jobId?: string; updateId?: string; origin?: "manual" | "api"; userId: string; programId?: string; trafficSourceId?: string | null; from: number; to: number; filters?: { dim: string; value: string }[] };
type Batch = { id: string; payload: string; points: number; filters: string; attempted_at: number | null; sent_at: number | null };
export type CostWriteBudget = { remaining: number };

/** Send only wakeups. If delivery fails the next cron picks up the same D1 work. */
export async function wakeCostWorkers(env: Env, invocations: number, delaySeconds = 2) {
  if (!env.COST_WORK) return;
  try {
    for (let i = 0; i < invocations; i += 100) {
      await env.COST_WORK.sendBatch(Array.from({ length: Math.min(100, invocations - i) },
        () => ({ body: "drain" as const })), { delaySeconds });
    }
  } catch {
    console.warn("[cost-sync] Queue unavailable, work retained in D1");
  }
}

export async function serializeCostUpdate<T>(env: Env, scope: CostScope, run: (lease: string) => Promise<T>): Promise<T> {
  return withCostLease(env.DB, scope.userId, async lease => {
    if (await env.DB.prepare("SELECT 1 FROM wae_cost_plans WHERE account_id = ?").bind(scope.userId).first()) spendBusy();
    // Do not let an older pending archive repair overwrite a newer replacement.
    if (await env.DB.prepare(`SELECT 1 FROM wae_cost_archive_repairs r JOIN programs p ON p.id = r.program_id
      WHERE p.user_id = ? AND r.terminal_reason IS NULL AND r.day BETWEEN ? AND ? AND (? IS NULL OR p.id = ?)
        AND (? IS NULL OR p.traffic_source_id = ?) LIMIT 1`)
      .bind(scope.userId, utcDayString(scope.from), utcDayString(scope.to), scope.programId ?? null,
        scope.programId ?? null, scope.programId ? null : scope.trafficSourceId ?? null,
        scope.programId ? null : scope.trafficSourceId ?? null).first()) spendBusy();
    // Scheduled replacements include queued deltas in their baseline under this lease.
    if (scope.origin === "api") return run(lease);
    const queued = await env.DB.prepare(
      `SELECT 1 FROM source_cost_jobs j JOIN programs p ON p.traffic_source_id = j.source_id
       WHERE j.account_id = ? AND j.day BETWEEN ? AND ? AND (? IS NULL OR p.id = ?)
         AND (? IS NULL OR j.source_id = ?)
         AND NOT EXISTS (SELECT 1 FROM json_each(j.filters) a JOIN json_each(?) b
           ON json_extract(a.value, '$.dim') = json_extract(b.value, '$.dim')
          AND json_extract(a.value, '$.value') != json_extract(b.value, '$.value'))
       LIMIT 1`,
    ).bind(scope.userId, utcDayString(scope.from), utcDayString(scope.to), scope.programId ?? null,
      scope.programId ?? null, scope.trafficSourceId ?? null, scope.trafficSourceId ?? null, JSON.stringify(scope.filters ?? [])).first();
    if (queued) spendBusy();
    const prior = await env.DB.prepare(
      `SELECT filters FROM wae_cost_batches b
       WHERE account_id = ? AND sent_at IS NULL AND from_ms <= ? AND to_ms >= ?
         AND EXISTS (
           SELECT 1 FROM wae_cost_batch_days d JOIN programs p ON p.id = d.program_id
           WHERE d.batch_id = b.id AND (? IS NULL OR d.program_id = ?)
             AND (? IS NULL OR p.traffic_source_id = ?)
         )`,
    ).bind(scope.userId, scope.to, scope.from, scope.programId ?? null, scope.programId ?? null,
      scope.programId ? null : scope.trafficSourceId ?? null, scope.programId ? null : scope.trafficSourceId ?? null).all<Pick<Batch, "filters">>();
    for (const batch of prior.results) {
      const filters = JSON.parse(batch.filters) as CostScope["filters"];
      if (filters?.some(a => scope.filters?.some(b => a.dim === b.dim && a.value !== b.value))) continue;
      spendBusy();
    }
    return run(lease);
  });
}

async function publish(env: Env, batch: Batch, budget: CostWriteBudget, lease?: string) {
  const ae = getWaeDataset(env);
  if (!ae) return false;
  const writes = JSON.parse(batch.payload) as PendingPoint[];
  // The account lease excludes concurrent publishers. A previous attempt can have
  // stopped anywhere, including after the last append but before committing sent_at.
  const visible = batch.attempted_at == null ? new Set<string>() : await visiblePoints(env, batch);
  const missing = writes.flatMap((point, index) => {
    const id = pointId(batch, index);
    if (visible.has(id)) point.accepted = true;
    return point.accepted ? [] : [{ point, id }];
  });
  if (missing.length > budget.remaining) return false;
  const attempt = await env.DB.prepare(
    "UPDATE wae_cost_batches SET attempted_at = ? WHERE id = ? AND sent_at IS NULL " +
    "AND (? IS NULL OR EXISTS (SELECT 1 FROM wae_cost_leases l WHERE l.account_id = wae_cost_batches.account_id AND token = ? AND expires_at > ?)) RETURNING id",
  ).bind(Date.now(), batch.id, lease ?? null, lease ?? null, Date.now()).first();
  if (!attempt) return false;
  budget.remaining -= missing.length;
  try {
    for (const { point, id } of missing) {
      writeCostAdjustmentDataPoint(ae, { ...point, batch_id: id });
      point.accepted = true;
    }
  } catch (error) {
    // Preserve the known successful prefix even if SQL has not indexed it yet.
    await env.DB.prepare("UPDATE wae_cost_batches SET payload = ? WHERE id = ? AND sent_at IS NULL")
      .bind(JSON.stringify(writes), batch.id).run();
    throw error;
  }
  // The cumulative ledger was committed atomically with the queue entry.
  await env.DB.prepare("DELETE FROM wae_cost_batches WHERE id = ?").bind(batch.id).run();
  return true;
}

function adjustmentKey(w: Adjustment) {
  return JSON.stringify([w.program_id, w.created_at, clickCostMetadataKey(clickCostGroupKey(w), w)]);
}

// Keep the lookup compact. A collision can only add an extra candidate read.
function fingerprint(key: string) {
  let hash = 2166136261;
  for (let i = 0; i < key.length; i++) hash = Math.imul(hash ^ key.charCodeAt(i), 16777619);
  return hash;
}

// Allocate the entire provider group before splitting it. Never reallocate the day's spend
// to the remaining subset when the next scheduled invocation continues the import.
export async function enqueueAdjustments(env: Env, scope: CostScope, writes: Adjustment[], budget: CostWriteBudget,
  checkpoint: D1PreparedStatement[] = []) {
  const updates = scope.lease ? [costFence(env.DB, scope.userId, scope.lease, scope.jobId)] : [];
  updates.push(...checkpoint);
  if (!writes.length) {
    if (checkpoint.length) await env.DB.batch(updates);
    return 0;
  }
  // Record the incoming delta exactly once, even when folded into an older
  // unsent batch. Publication and receipt recovery never alter this baseline.
  for (let i = 0; i < writes.length; i += 200) {
    updates.push(env.DB.prepare(`INSERT INTO wae_cost_ledger(program_id, anchor, metadata, cents, resolved)
      SELECT json_extract(value, '$.program_id'), json_extract(value, '$.created_at'),
        json_remove(value, '$.program_id', '$.created_at', '$.delta_cost_cents', '$.resolved_unknown_costs'),
        json_extract(value, '$.delta_cost_cents'), coalesce(json_extract(value, '$.resolved_unknown_costs'), 0)
      FROM json_each(?) WHERE true
      ON CONFLICT(program_id, anchor, metadata) DO UPDATE SET
        cents = cents + excluded.cents, resolved = resolved + excluded.resolved`)
      .bind(JSON.stringify(writes.slice(i, i + 200))));
  }
  const affectedDays = new Set(writes.map(w => JSON.stringify([w.program_id, utcDayString(w.created_at)])));
  // Under the account lease, fold replacements into untouched points only.
  // An attempted batch retains immutable point IDs and amounts for receipt recovery.
  if (scope.origin === "api") {
    const incoming = new Map(writes.map(w => [adjustmentKey(w), w]));
    const hashes = JSON.stringify(Array.from(incoming.keys(), fingerprint));
    const candidates = await env.DB.prepare(
      `SELECT DISTINCT b.id FROM json_each(?) h
       CROSS JOIN wae_pending_groups g ON g.fingerprint = h.value
       CROSS JOIN wae_cost_batches b ON b.id = g.batch_id
       WHERE b.account_id = ? AND b.sent_at IS NULL AND b.attempted_at IS NULL
         AND b.from_ms <= ? AND b.to_ms >= ? AND b.filters = ?
         AND (? IS NULL OR b.update_id IS NOT ?)`,
    ).bind(hashes, scope.userId, scope.to, scope.from, JSON.stringify(scope.filters ?? []),
      scope.updateId ?? null, scope.updateId ?? null).all<{ id: string }>();
    for (let i = 0; i < candidates.results.length && incoming.size; i += 8) {
      const ids = candidates.results.slice(i, i + 8).map(row => row.id);
      const rows = await env.DB.prepare(
        "SELECT id, payload FROM wae_cost_batches WHERE id IN (SELECT value FROM json_each(?))",
      ).bind(JSON.stringify(ids)).all<{ id: string; payload: string }>();
      const changedBatches: [string, string][] = [];
      for (const row of rows.results) {
        const points = JSON.parse(row.payload) as PendingPoint[];
        let changed = false;
        for (const point of points) {
          const id = adjustmentKey(point);
          const next = incoming.get(id);
          if (!next) continue;
          point.delta_cost_cents += next.delta_cost_cents;
          point.resolved_unknown_costs = (point.resolved_unknown_costs ?? 0) + (next.resolved_unknown_costs ?? 0);
          point.owner = scope.updateId;
          incoming.delete(id);
          changed = true;
        }
        if (changed) changedBatches.push([row.id, JSON.stringify(points)]);
      }
      if (changedBatches.length) {
        updates.push(env.DB.prepare(`WITH changes(id, payload) AS
          (VALUES ${changedBatches.map(() => "(?, ?)").join(",")})
          UPDATE wae_cost_batches SET payload = (SELECT payload FROM changes WHERE changes.id = wae_cost_batches.id)
          WHERE id IN (SELECT id FROM changes) AND attempted_at IS NULL AND sent_at IS NULL`)
          .bind(...changedBatches.flat()));
        // A batch can contain untouched points as well as several replacements.
        // Index the latest owner of each point without changing its receipt ID.
        const ids = JSON.stringify(changedBatches.map(([id]) => id));
        updates.push(
          env.DB.prepare("DELETE FROM wae_cost_owners WHERE batch_id IN (SELECT value FROM json_each(?))").bind(ids),
          env.DB.prepare(`INSERT INTO wae_cost_owners(batch_id, update_id, points)
            SELECT b.id, coalesce(json_extract(p.value, '$.owner'), b.update_id), count(*)
            FROM wae_cost_batches b, json_each(b.payload) p
            WHERE b.id IN (SELECT value FROM json_each(?))
              AND coalesce(json_extract(p.value, '$.owner'), b.update_id) IS NOT NULL
            GROUP BY 1, 2`).bind(ids),
        );
      }
    }
    writes = [...incoming.values()];
  }
  const batches: Batch[] = [];
  const partitions: [string, string, string][] = [];
  const fingerprints: [number, string][] = [];
  for (let i = 0; i < writes.length; i += 100) {
    const chunk = writes.slice(i, i + 100);
    const id = crypto.randomUUID();
    const seen = new Set<string>();
    for (const point of chunk) {
      fingerprints.push([fingerprint(adjustmentKey(point)), id]);
      const day = utcDayString(point.created_at);
      const key = day + point.program_id;
      if (!seen.has(key)) partitions.push([point.program_id, day, id]);
      seen.add(key);
    }
    batches.push({ id, filters: JSON.stringify(scope.filters ?? []),
      payload: JSON.stringify(chunk), points: chunk.length, attempted_at: null, sent_at: null });
  }

  // A page can contain many batches. Keep each SQL payload bounded while
  // sharing one statement across batches to leave room for the next page.
  for (let i = 0; i < batches.length; i += 4) {
    const chunk = batches.slice(i, i + 4);
    updates.push(env.DB.prepare(`INSERT INTO wae_cost_batches
      (id, update_id, account_id, from_ms, to_ms, filters, payload, points)
      VALUES ${chunk.map(() => "(?, ?, ?, ?, ?, ?, ?, ?)").join(",")}`)
      .bind(...chunk.flatMap(batch => [batch.id, scope.updateId ?? null, scope.userId,
        scope.from, scope.to, batch.filters, batch.payload, batch.points])));
  }

  if (fingerprints.length) updates.push(env.DB.prepare(`INSERT OR IGNORE INTO wae_pending_groups
    SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?)`)
    .bind(JSON.stringify(fingerprints)));

  // Make the visibility barrier and invalidation atomic with queueing, even if the
  // invocation stops before it can emit the first adjustment.
  const days = JSON.stringify(partitions);
  const affectedJson = "[" + [...affectedDays].join(",") + "]";
  const affected = `SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?)`;
  await env.DB.batch([
    ...updates,
    env.DB.prepare(`INSERT OR IGNORE INTO wae_cost_batch_days (program_id, day, batch_id)
      SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]')
      FROM json_each(?)`).bind(days),
    env.DB.prepare(`UPDATE wae_snapshot_versions SET version = version + 1
      WHERE (program_id, day) IN (${affected})`).bind(affectedJson),
    env.DB.prepare(`UPDATE click_archive_days SET needs_refresh = 1
      WHERE source = 'wae' AND (program_id, day) IN (${affected})`).bind(affectedJson),
  ]);
  if (scope.origin === "api") {
    // Use the import invocation's allowance on the oldest queued points, too.
    const before = budget.remaining;
    await drainAccount(env, scope.userId, budget, Date.now() - 5 * 60_000, scope.lease);
    const deferred = Math.max(0, writes.length - (before - budget.remaining));
    if (deferred) await wakeCostWorkers(env, Math.ceil(deferred / MAX_WAE_COST_WRITES_PER_INVOCATION));
    return 0;
  }
  let remaining = writes.length;
  for (const batch of batches) {
    if (!await publish(env, batch, budget, scope.lease)) break;
    remaining -= batch.points;
  }
  if (remaining) await wakeCostWorkers(env, Math.ceil(remaining / MAX_WAE_COST_WRITES_PER_INVOCATION));
  return remaining;
}

export async function resumeCostBatches(env: Env, budget: CostWriteBudget) {
  if (!getWaeDataset(env) || !isWaeReadReady(env)) return;
  // Allow the SQL index time to catch up before checking an interrupted attempt.
  const retryBefore = Date.now() - 5 * 60_000;
  const pending = await env.DB.prepare(
    `SELECT b.account_id
     FROM wae_cost_batches b
     JOIN (
       SELECT account_id, MIN(rowid) AS head_rowid
       FROM wae_cost_batches
       WHERE sent_at IS NULL
       GROUP BY account_id
     ) h ON b.rowid = h.head_rowid
     WHERE b.attempted_at IS NULL OR b.attempted_at <= ?
     ORDER BY b.rowid
     LIMIT 10`,
  ).bind(retryBefore).all<{ account_id: string }>();
  for (const { account_id } of pending.results) {
    if (!budget.remaining) break;
    try {
      await withCostLease(env.DB, account_id, async lease => {
        await drainAccount(env, account_id, budget, retryBefore, lease);
      }, true);
    } catch (error) {
      console.error("[cost-sync] Account publication deferred", account_id, error);
    }
  }
  // A final snapshot started before midnight may still be reading the previous UTC day.
  const cutoff = Date.now() - (DEFAULT_HOT_DAYS + 1) * 86_400_000;
  await env.DB.prepare("DELETE FROM wae_cost_ledger WHERE anchor < ?").bind(cutoff).run();
}

async function drainAccount(env: Env, account: string, budget: CostWriteBudget, retryBefore: number, lease?: string) {
  if (!budget.remaining) return;
  const rows = await env.DB.prepare(
    "SELECT * FROM wae_cost_batches WHERE account_id = ? AND sent_at IS NULL ORDER BY rowid LIMIT 10",
  ).bind(account).all<Batch>();
  for (const batch of rows.results) {
    if (batch.attempted_at != null && batch.attempted_at > retryBefore) break;
    if (!await publish(env, batch, budget, lease)) break;
  }
}
