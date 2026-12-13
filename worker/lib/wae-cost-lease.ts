import { HTTPException } from "hono/http-exception";

export function spendBusy(): never {
  throw new HTTPException(409, { message: "An overlapping spend update is still processing. Retry after it appears in reports." });
}

// Serialize planning and publication across isolates so each replacement sees the prior ledger.
export function withCostLease<T>(db: D1Database, account: string, run: (token: string) => Promise<T>): Promise<T>;
export function withCostLease<T>(db: D1Database, account: string, run: (token: string) => Promise<T>, skipBusy: true): Promise<T | undefined>;
export async function withCostLease<T>(db: D1Database, account: string, run: (token: string) => Promise<T>, skipBusy = false): Promise<T | undefined> {
  const token = crypto.randomUUID();
  const now = Date.now();
  const lease = await db.prepare(
    `INSERT INTO wae_cost_leases(account_id, token, expires_at) VALUES (?, ?, ?)
     ON CONFLICT(account_id) DO UPDATE SET token = excluded.token, expires_at = excluded.expires_at
     WHERE expires_at <= ? RETURNING token`,
  ).bind(account, token, now + 16 * 60_000, now).first();
  if (!lease && skipBusy) return;
  if (!lease) spendBusy();
  try {
    return await run(token);
  } finally {
    await db.prepare("DELETE FROM wae_cost_leases WHERE account_id = ? AND token = ?").bind(account, token).run();
  }
}

// The CHECK constraint rejects a stale owner inside the same transaction as
// its writes. A valid owner inserts no rows, so this table always stays empty.
export function costFence(db: D1Database, account: string, token: string, jobId?: string) {
  return db.prepare(`INSERT INTO wae_cost_fence(stale) SELECT 1 WHERE NOT EXISTS (
    SELECT 1 FROM wae_cost_leases WHERE account_id = ? AND token = ? AND expires_at > ?
  ) OR (? IS NOT NULL AND NOT EXISTS (SELECT 1 FROM source_cost_jobs WHERE id = ?))`)
    .bind(account, token, Date.now(), jobId ?? null, jobId ?? null);
}
