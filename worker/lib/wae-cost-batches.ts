import { HTTPException } from "hono/http-exception";
import type { Env } from "../types";
import { invalidateArchivedWaeDays } from "./click-archive";
import { queryWaeSql, resolveClickStorageMode, waeDatasetName, writeCostAdjustmentDataPoint } from "./wae-clicks";

type Adjustment = Parameters<typeof writeCostAdjustmentDataPoint>[1];
type Scope = { userId: string; from: number; to: number; filters?: { dim: string; value: string }[] };
type Batch = { id: string; payload: string; points: number; filters: string; sent_at: number | null };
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
      const [receipt] = await queryWaeSql(env,
        `SELECT COUNT() AS visible_points FROM ${waeDatasetName(env)}
         WHERE blob1 = 'cost_adj' AND blob17 = '${batch.id}'`);
      if (Number(receipt?.visible_points) !== batch.points) busy();
      await env.DB.prepare("DELETE FROM wae_cost_batches WHERE id = ?").bind(batch.id).run();
    }
    return run();
  });
}

async function publish(env: Env, batch: Batch, budget: CostWriteBudget) {
  const writes = JSON.parse(batch.payload) as Adjustment[];
  if (writes.length > budget.remaining || !env.CLICKS_AE) return false;
  budget.remaining -= writes.length;
  // Reserve the batch durably before emitting. If the worker exits between writes, a
  // retry must not replay already accepted deltas from the beginning of the batch.
  const claimed = await env.DB.prepare(
    "UPDATE wae_cost_batches SET sent_at = ? WHERE id = ? AND sent_at IS NULL RETURNING id",
  ).bind(Date.now(), batch.id).first();
  if (!claimed) return false;
  for (const point of writes) writeCostAdjustmentDataPoint(env.CLICKS_AE, { ...point, batch_id: batch.id });
  await env.DB.prepare("UPDATE wae_cost_batches SET payload = '[]' WHERE id = ?").bind(batch.id).run();
  return true;
}

// Allocate the entire provider group before splitting it. Never reallocate the day's spend
// to the remaining subset when the next scheduled invocation continues the import.
export async function enqueueAdjustments(env: Env, scope: Scope, writes: Adjustment[], budget: CostWriteBudget) {
  const batches: Batch[] = [];
  for (let i = 0; i < writes.length; i += 100) {
    const chunk = writes.slice(i, i + 100);
    batches.push({ id: crypto.randomUUID(), filters: JSON.stringify(scope.filters ?? []),
      payload: JSON.stringify(chunk), points: chunk.length, sent_at: null });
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
  const pending = await env.DB.prepare(
    "SELECT DISTINCT account_id FROM wae_cost_batches WHERE sent_at IS NULL LIMIT 10",
  ).all<{ account_id: string }>();
  for (const { account_id } of pending.results) {
    if (!budget.remaining) break;
    await withLease(env.DB, account_id, async () => {
      const rows = await env.DB.prepare(
        "SELECT * FROM wae_cost_batches WHERE account_id = ? AND sent_at IS NULL ORDER BY rowid LIMIT 10",
      ).bind(account_id).all<Batch>();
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
