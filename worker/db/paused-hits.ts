import { id } from "../lib/utils";

/** UTC calendar day YYYY-MM-DD. */
export function utcDay(now = Date.now()): string {
  return new Date(now).toISOString().slice(0, 10);
}

/**
 * Cheap upsert for a visit that arrived while the campaign was Paused.
 * Never throws to callers — swallow D1 errors so the redirect hot path still
 * records the click and redirects.
 */
export async function recordPausedHit(db: D1Database, programId: string, now = Date.now()): Promise<void> {
  const day = utcDay(now);
  try {
    await db
      .prepare(
        `INSERT INTO paused_hits (program_id, day, hits) VALUES (?, ?, 1)
         ON CONFLICT(program_id, day) DO UPDATE SET hits = hits + 1`,
      )
      .bind(programId, day)
      .run();
  } catch (err) {
    console.error("[paused-hits] record failed", err instanceof Error ? err.name : "error");
  }
}

export type PausedHitSummary = {
  program_id: string;
  hits_7d: number;
  hits_today: number;
};

/** Last 7 UTC days of paused visits for one campaign (including today). */
export async function getPausedHitSummary(
  db: D1Database,
  programId: string,
  now = Date.now(),
): Promise<PausedHitSummary> {
  const today = utcDay(now);
  const from = utcDay(now - 6 * 24 * 60 * 60 * 1000);
  const row = await db
    .prepare(
      `SELECT
         COALESCE(SUM(hits), 0) AS hits_7d,
         COALESCE(SUM(CASE WHEN day = ? THEN hits ELSE 0 END), 0) AS hits_today
       FROM paused_hits
       WHERE program_id = ? AND day >= ? AND day <= ?`,
    )
    .bind(today, programId, from, today)
    .first<{ hits_7d: number; hits_today: number }>();
  return {
    program_id: programId,
    hits_7d: row?.hits_7d ?? 0,
    hits_today: row?.hits_today ?? 0,
  };
}

/**
 * D1 caps bound parameters at 100. Each summary query binds today + from + to
 * plus one id, so keep chunks well under that.
 */
export const PAUSED_HIT_SUMMARY_CHUNK = 80;

/** Aggregates for many campaigns (campaigns list). Chunks IN lists for D1. */
export async function listPausedHitSummaries(
  db: D1Database,
  programIds: string[],
  now = Date.now(),
): Promise<Map<string, PausedHitSummary>> {
  const out = new Map<string, PausedHitSummary>();
  if (programIds.length === 0) return out;
  const today = utcDay(now);
  const from = utcDay(now - 6 * 24 * 60 * 60 * 1000);
  for (let offset = 0; offset < programIds.length; offset += PAUSED_HIT_SUMMARY_CHUNK) {
    const chunk = programIds.slice(offset, offset + PAUSED_HIT_SUMMARY_CHUNK);
    const placeholders = chunk.map(() => "?").join(", ");
    const { results } = await db
      .prepare(
        `SELECT program_id,
           COALESCE(SUM(hits), 0) AS hits_7d,
           COALESCE(SUM(CASE WHEN day = ? THEN hits ELSE 0 END), 0) AS hits_today
         FROM paused_hits
         WHERE program_id IN (${placeholders}) AND day >= ? AND day <= ?
         GROUP BY program_id`,
      )
      .bind(today, ...chunk, from, today)
      .all<{ program_id: string; hits_7d: number; hits_today: number }>();
    for (const row of results ?? []) {
      out.set(row.program_id, {
        program_id: row.program_id,
        hits_7d: row.hits_7d,
        hits_today: row.hits_today,
      });
    }
  }
  return out;
}

export type PausedAlertCandidate = {
  program_id: string;
  user_id: string;
  name: string;
  hits: number;
  day: string;
};

/** Paused campaigns with hits today that have not been alerted yet. */
export async function listPausedAlertCandidates(
  db: D1Database,
  now = Date.now(),
  limit = 40,
): Promise<PausedAlertCandidate[]> {
  const day = utcDay(now);
  const { results } = await db
    .prepare(
      `SELECT p.id AS program_id, p.user_id, p.name, h.hits, h.day
       FROM paused_hits h
       JOIN programs p ON p.id = h.program_id
       LEFT JOIN paused_hit_alerts a ON a.program_id = h.program_id AND a.day = h.day
       WHERE h.day = ? AND h.hits > 0 AND p.status = 'paused' AND a.program_id IS NULL
       ORDER BY h.hits DESC
       LIMIT ?`,
    )
    .bind(day, limit)
    .all<PausedAlertCandidate>();
  return results ?? [];
}

/** Claim the once-per-day alert slot. Returns false if another worker already claimed it. */
export async function claimPausedHitAlert(
  db: D1Database,
  programId: string,
  day: string,
  now = Date.now(),
): Promise<boolean> {
  const result = await db
    .prepare(
      `INSERT OR IGNORE INTO paused_hit_alerts (program_id, day, notified_at) VALUES (?, ?, ?)`,
    )
    .bind(programId, day, now)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

export async function createAccountNotification(
  db: D1Database,
  input: {
    userId: string;
    type: string;
    title: string;
    body: string;
    href: string;
    programId?: string | null;
    createdAt?: number;
  },
): Promise<string> {
  const notificationId = id("ntf");
  await db
    .prepare(
      `INSERT INTO account_notifications (id, user_id, type, title, body, href, program_id, created_at, read_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    )
    .bind(
      notificationId,
      input.userId,
      input.type,
      input.title,
      input.body,
      input.href,
      input.programId ?? null,
      input.createdAt ?? Date.now(),
    )
    .run();
  return notificationId;
}

export type AccountNotificationRow = {
  id: string;
  user_id: string;
  type: string;
  title: string;
  body: string;
  href: string;
  program_id: string | null;
  created_at: number;
  read_at: number | null;
};

export async function listAccountNotifications(
  db: D1Database,
  userId: string,
  limit = 50,
): Promise<AccountNotificationRow[]> {
  const { results } = await db
    .prepare(
      `SELECT id, user_id, type, title, body, href, program_id, created_at, read_at
       FROM account_notifications
       WHERE user_id = ?
       ORDER BY created_at DESC
       LIMIT ?`,
    )
    .bind(userId, limit)
    .all<AccountNotificationRow>();
  return results ?? [];
}
