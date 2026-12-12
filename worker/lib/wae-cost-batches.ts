import { HTTPException } from "hono/http-exception";
import type { Env } from "../types";
import { pointId, visiblePoints } from "./wae-cost-receipts";
import { utcDayString } from "./click-archive";
import { clickCostGroupKey, resolveClickStorageMode, writeCostAdjustmentDataPoint } from "./wae-clicks";

type Adjustment = Parameters<typeof writeCostAdjustmentDataPoint>[1];
type PendingPoint = Adjustment & { accepted?: boolean };
type Scope = { origin?: "manual" | "api"; userId: string; programId?: string; trafficSourceId?: string | null; from: number; to: number; filters?: { dim: string; value: string }[] };
type Batch = { id: string; payload: string; points: number; filters: string; attempted_at: number | null; sent_at: number | null };
export type CostWriteBudget = { remaining: number };

function busy(): never {
  throw new HTTPException(409, { message: "An overlapping spend update is still processing. Retry after it appears in reports." });
}

// Serialize planning and publication across isolates so each replacement sees the prior ledger.
function withLease<T>(db: D1Database, account: string, run: () => Promise<T>): Promise<T>;
function withLease<T>(db: D1Database, account: string, run: () => Promise<T>, skipBusy: true): Promise<T | undefined>;
async function withLease<T>(db: D1Database, account: string, run: () => Promise<T>, skipBusy = false): Promise<T | undefined> {
  const token = crypto.randomUUID();
  const now = Date.now();
  const lease = await db.prepare(
    `INSERT INTO wae_cost_leases(account_id, token, expires_at) VALUES (?, ?, ?)
     ON CONFLICT(account_id) DO UPDATE SET token = excluded.token, expires_at = excluded.expires_at
     WHERE expires_at <= ? RETURNING token`,
  ).bind(account, token, now + 16 * 60_000, now).first();
  if (!lease && skipBusy) return;
  if (!lease) busy();
  try {
    return await run();
  } finally {
    await db.prepare("DELETE FROM wae_cost_leases WHERE account_id = ? AND token = ?").bind(account, token).run();
  }
}

export async function serializeCostUpdate<T>(env: Env, scope: Scope, run: () => Promise<T>): Promise<T> {
  return withLease(env.DB, scope.userId, async () => {
    // Scheduled replacements include queued deltas in their baseline under this lease.
    if (scope.origin === "api") return run();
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
      const filters = JSON.parse(batch.filters) as Scope["filters"];
      if (filters?.some(a => scope.filters?.some(b => a.dim === b.dim && a.value !== b.value))) continue;
      busy();
    }
    return run();
  });
}

async function publish(env: Env, batch: Batch, budget: CostWriteBudget) {
  if (!env.CLICKS_AE) return false;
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
    "UPDATE wae_cost_batches SET attempted_at = ? WHERE id = ? AND sent_at IS NULL RETURNING id",
  ).bind(Date.now(), batch.id).first();
  if (!attempt) return false;
  budget.remaining -= missing.length;
  try {
    for (const { point, id } of missing) {
      writeCostAdjustmentDataPoint(env.CLICKS_AE, { ...point, batch_id: id });
      point.accepted = true;
    }
  } catch (error) {
    // Preserve the known successful prefix even if SQL has not indexed it yet.
    await env.DB.prepare("UPDATE wae_cost_batches SET payload = ? WHERE id = ? AND sent_at IS NULL")
      .bind(JSON.stringify(writes), batch.id).run();
    throw error;
  }
  // Retain the adjustment ledger throughout the hot window. WAE may sample individual writes.
  await env.DB.prepare("UPDATE wae_cost_batches SET sent_at = ? WHERE id = ?")
    .bind(Date.now(), batch.id).run();
  return true;
}

// Allocate the entire provider group before splitting it. Never reallocate the day's spend
// to the remaining subset when the next scheduled invocation continues the import.
export async function enqueueAdjustments(env: Env, scope: Scope, writes: Adjustment[], budget: CostWriteBudget) {
  if (!writes.length) return 0;
  const updates: D1PreparedStatement[] = [];
  const affectedDays = new Set(writes.map(w => JSON.stringify([w.program_id, utcDayString(w.created_at)])));
  // Under the account lease, fold replacements into untouched points only.
  // An attempted batch retains immutable point IDs and amounts for receipt recovery.
  if (scope.origin === "api") {
    const key = (w: Adjustment) => JSON.stringify([w.program_id, w.created_at, clickCostGroupKey(w), w.external_id ?? null]);
    const incoming = new Map(writes.map(w => [key(w), w]));
    let cursor = 0;
    while (incoming.size) {
      const rows = await env.DB.prepare(
        `SELECT rowid AS seq, id, payload FROM wae_cost_batches
         WHERE account_id = ? AND sent_at IS NULL AND attempted_at IS NULL
           AND from_ms <= ? AND to_ms >= ? AND rowid > ? ORDER BY rowid LIMIT 8`,
      ).bind(scope.userId, scope.to, scope.from, cursor).all<{ seq: number; id: string; payload: string }>();
      for (const row of rows.results) {
        cursor = row.seq;
        const points = JSON.parse(row.payload) as Adjustment[];
        let changed = false;
        for (const point of points) {
          const id = key(point);
          const next = incoming.get(id);
          if (!next) continue;
          point.delta_cost_cents += next.delta_cost_cents;
          point.resolved_unknown_costs = (point.resolved_unknown_costs ?? 0) + (next.resolved_unknown_costs ?? 0);
          incoming.delete(id);
          changed = true;
        }
        if (changed) updates.push(env.DB.prepare(
          "UPDATE wae_cost_batches SET payload = ? WHERE id = ? AND attempted_at IS NULL AND sent_at IS NULL",
        ).bind(JSON.stringify(points), row.id));
      }
      if (rows.results.length < 8) break;
    }
    writes = [...incoming.values()];
  }
  const batches: Batch[] = [];
  const partitions: [string, string, string][] = [];
  for (let i = 0; i < writes.length; i += 100) {
    const chunk = writes.slice(i, i + 100);
    const id = crypto.randomUUID();
    const seen = new Set<string>();
    for (const point of chunk) {
      const day = utcDayString(point.created_at);
      const key = day + point.program_id;
      if (!seen.has(key)) partitions.push([point.program_id, day, id]);
      seen.add(key);
    }
    batches.push({ id, filters: JSON.stringify(scope.filters ?? []),
      payload: JSON.stringify(chunk), points: chunk.length, attempted_at: null, sent_at: null });
  }

  // Make the visibility barrier and invalidation atomic with queueing, even if the
  // invocation stops before it can emit the first adjustment.
  const days = JSON.stringify(partitions);
  const affectedJson = "[" + [...affectedDays].join(",") + "]";
  const affected = `SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?)`;
  await env.DB.batch([
    ...updates,
    ...batches.map(batch => env.DB.prepare(
      "INSERT INTO wae_cost_batches(id, account_id, from_ms, to_ms, filters, payload, points) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).bind(batch.id, scope.userId, scope.from, scope.to, batch.filters, batch.payload, batch.points)),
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
    await drainAccount(env, scope.userId, budget, Date.now() - 5 * 60_000);
    return 0;
  }
  let remaining = writes.length;
  for (const batch of batches) {
    if (!await publish(env, batch, budget)) break;
    remaining -= batch.points;
  }
  return remaining;
}

export async function resumeCostBatches(env: Env, budget: CostWriteBudget) {
  if (resolveClickStorageMode(env) !== "wae") return;
  // Allow the SQL index time to catch up before checking an interrupted attempt.
  const retryBefore = Date.now() - 5 * 60_000;
  const pending = await env.DB.prepare(
    "SELECT DISTINCT account_id FROM wae_cost_batches WHERE sent_at IS NULL AND (attempted_at IS NULL OR attempted_at <= ?) LIMIT 10",
  ).bind(retryBefore).all<{ account_id: string }>();
  for (const { account_id } of pending.results) {
    if (!budget.remaining) break;
    await withLease(env.DB, account_id, async () => {
      await drainAccount(env, account_id, budget, retryBefore);
    }, true);
  }
  await env.DB.prepare("DELETE FROM wae_cost_batches WHERE sent_at < ?").bind(Date.now() - 90 * 86_400_000).run();
}

async function drainAccount(env: Env, account: string, budget: CostWriteBudget, retryBefore: number) {
  if (!budget.remaining) return;
  const rows = await env.DB.prepare(
    "SELECT * FROM wae_cost_batches WHERE account_id = ? AND sent_at IS NULL ORDER BY rowid LIMIT 10",
  ).bind(account).all<Batch>();
  for (const batch of rows.results) {
    if (batch.attempted_at != null && batch.attempted_at > retryBefore) break;
    if (!await publish(env, batch, budget)) break;
  }
}
