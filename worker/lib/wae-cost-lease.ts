import { HTTPException } from "hono/http-exception";

export function spendBusy(): never {
  throw new HTTPException(409, { message: "An overlapping spend update is still processing. Retry after it appears in reports." });
}

// Serialize planning and publication across isolates so each replacement sees the prior ledger.
export function withCostLease<T>(db: D1Database, account: string, run: () => Promise<T>): Promise<T>;
export function withCostLease<T>(db: D1Database, account: string, run: () => Promise<T>, skipBusy: true): Promise<T | undefined>;
export async function withCostLease<T>(db: D1Database, account: string, run: () => Promise<T>, skipBusy = false): Promise<T | undefined> {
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
    return await run();
  } finally {
    await db.prepare("DELETE FROM wae_cost_leases WHERE account_id = ? AND token = ?").bind(account, token).run();
  }
}
