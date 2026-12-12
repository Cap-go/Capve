import { HTTPException } from "hono/http-exception";
import type { Env } from "../types";
import { invalidateArchivedWaeDays } from "./click-archive";
import { queryWaeSql, resolveClickStorageMode, waeDatasetName, writeCostAdjustmentDataPoint } from "./wae-clicks";

type Adjustment = Parameters<typeof writeCostAdjustmentDataPoint>[1];
type PendingPoint = Adjustment & { accepted?: boolean };
type Scope = { userId: string; from: number; to: number; filters?: { dim: string; value: string }[] };
type Batch = { id: string; payload: string; points: number; filters: string; attempted_at: number | null; sent_at: number | null };
export type CostWriteBudget = { remaining: number };

function busy(): never {
  throw new HTTPException(409, { message: "An overlapping spend update is still processing. Retry after it appears in reports." });
}

// Serialize planning and publication across isolates. After release the visibility check below
// prevents a second replacement from calculating a delta against stale Analytics Engine data.
async function withLease<T>(db: D1Database, account: string, run: () => Promise<T>): Promise<T> {
  const token = crypto.randomUUID();
  const now = Date.now();
  const lease = await db.prepare(
    `INSERT INTO wae_cost_leases(account_id, token, expires_at) VALUES (?, ?, ?)
     ON CONFLICT(account_id) DO UPDATE SET token = excluded.token, expires_at = excluded.expires_at
     WHERE expires_at <= ? RETURNING token`,
  ).bind(account, token, now + 16 * 60_000, now).first();
  if (!lease) busy();
  try {
    return await run();
  } finally {
    await db.prepare("DELETE FROM wae_cost_leases WHERE account_id = ? AND token = ?").bind(account, token).run();
  }
}

export async function serializeCostUpdate<T>(env: Env, scope: Scope, run: () => Promise<T>): Promise<T> {
  return withLease(env.DB, scope.userId, async () => {
    const prior = await env.DB.prepare(
      `SELECT id, points, filters, sent_at FROM wae_cost_batches
       WHERE account_id = ? AND from_ms <= ? AND to_ms >= ?`,
    ).bind(scope.userId, scope.to, scope.from).all<Batch>();
    for (const batch of prior.results) {
      const filters = JSON.parse(batch.filters) as Scope["filters"];
      if (filters?.some(a => scope.filters?.some(b => a.dim === b.dim && a.value !== b.value))) continue;
      if (batch.sent_at == null) busy();
      if ((await visiblePoints(env, batch)).size !== batch.points) busy();
      await env.DB.prepare("DELETE FROM wae_cost_batches WHERE id = ?").bind(batch.id).run();
    }
    return run();
  });
}

const pointId = (batch: Batch, index: number) => `${batch.id}:${index}`;

async function visiblePoints(env: Env, batch: Batch): Promise<Set<string>> {
  const ids = Array.from({ length: batch.points }, (_, i) => pointId(batch, i));
  const rows = await queryWaeSql(env,
    `SELECT blob17 AS point_id FROM ${waeDatasetName(env)}
     WHERE blob1 = 'cost_adj' AND blob17 IN (${ids.map(id => `'${id}'`).join(",")})
     GROUP BY blob17`);
  return new Set(rows.map(row => String(row.point_id)).filter(id => ids.includes(id)));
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
  await env.DB.prepare("UPDATE wae_cost_batches SET sent_at = ?, payload = '[]' WHERE id = ?")
    .bind(Date.now(), batch.id).run();
  return true;
}

// Allocate the entire provider group before splitting it. Never reallocate the day's spend
// to the remaining subset when the next scheduled invocation continues the import.
export async function enqueueAdjustments(env: Env, scope: Scope, writes: Adjustment[], budget: CostWriteBudget) {
  const batches: Batch[] = [];
  for (let i = 0; i < writes.length; i += 100) {
    const chunk = writes.slice(i, i + 100);
    batches.push({ id: crypto.randomUUID(), filters: JSON.stringify(scope.filters ?? []),
      payload: JSON.stringify(chunk), points: chunk.length, attempted_at: null, sent_at: null });
  }
  await env.DB.batch(batches.map(batch => env.DB.prepare(
    "INSERT INTO wae_cost_batches(id, account_id, from_ms, to_ms, filters, payload, points) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).bind(batch.id, scope.userId, scope.from, scope.to, batch.filters, batch.payload, batch.points)));
  for (const batch of batches) {
    if (!await publish(env, batch, budget)) break;
  }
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
      const rows = await env.DB.prepare(
        "SELECT * FROM wae_cost_batches WHERE account_id = ? AND sent_at IS NULL AND (attempted_at IS NULL OR attempted_at <= ?) ORDER BY rowid LIMIT 10",
      ).bind(account_id, retryBefore).all<Batch>();
      for (const batch of rows.results) {
        if (!await publish(env, batch, budget)) break;
        const writes = JSON.parse(batch.payload) as Adjustment[];
        const times = writes.map(w => w.created_at);
        await invalidateArchivedWaeDays(env.DB, [...new Set(writes.map(w => w.program_id))],
          Math.min(...times), Math.max(...times), env, Date.now());
      }
    });
  }
  await env.DB.prepare("DELETE FROM wae_cost_batches WHERE sent_at < ?").bind(Date.now() - 90 * 86_400_000).run();
}
