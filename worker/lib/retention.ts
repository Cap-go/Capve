import type { Env } from "../types";

/** Postback delivery log entries are kept this long. */
export const POSTBACK_DELIVERY_RETENTION_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

export async function purgePostbackDeliveries(db: D1Database, now = Date.now()): Promise<number> {
  const result = await db
    .prepare("DELETE FROM postback_deliveries WHERE created_at < ?")
    .bind(now - POSTBACK_DELIVERY_RETENTION_DAYS * DAY_MS)
    .run();
  return result.meta.changes ?? 0;
}

/**
 * Cron entry point: prunes the 30-day postback delivery log. Raw clicks live in
 * Workers Analytics Engine (90d) and R2 archives (forever), never in D1.
 */
export async function runRetention(env: Pick<Env, "DB">) {
  const deliveries = await purgePostbackDeliveries(env.DB);
  console.log(`retention: deleted ${deliveries} postback deliveries`);
  return { deliveries };
}
