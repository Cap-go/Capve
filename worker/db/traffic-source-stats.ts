import { id, isUniqueConstraintError } from "../lib/utils";

export type TrafficSourceDailyStats = {
  id: string;
  user_id: string;
  program_id: string;
  traffic_source_id: string;
  date: string;
  external_campaign_id: string | null;
  external_zone_id: string | null;
  impressions: number;
  spend_cents: number;
  /** Wallet currency of `spend_cents`. Null on rows imported before that was stored. */
  currency: string | null;
  origin: "api" | "manual";
  created_at: number;
  updated_at: number;
};

export type TrafficSourceCampaignMapping = {
  id: string;
  user_id: string;
  traffic_source_id: string;
  program_id: string;
  external_campaign_id: string;
  created_at: number;
};

/**
 * Upsert daily stats for a campaign from a traffic source cost API.
 * When a row exists for (program_id, date, external_campaign_id, external_zone_id),
 * campaign profit/ROI/CPC/CPA use this spend. Click cost stays on the click.
 */
export async function upsertDailyStats(
  db: D1Database,
  input: {
    userId: string;
    programId: string;
    trafficSourceId: string;
    date: string;
    externalCampaignId?: string;
    externalZoneId?: string;
    impressions: number;
    spendCents: number;
    /** Wallet currency of `spendCents` (Adcash EUR, PropellerAds USD). */
    currency: string;
    origin?: "api" | "manual";
  },
): Promise<TrafficSourceDailyStats> {
  const now = Date.now();
  const existing = await db
    .prepare(
      `SELECT * FROM traffic_source_daily_stats 
       WHERE program_id = ? AND date = ? 
         AND COALESCE(external_campaign_id, '') = ? 
         AND COALESCE(external_zone_id, '') = ?`,
    )
    .bind(
      input.programId,
      input.date,
      input.externalCampaignId ?? "",
      input.externalZoneId ?? "",
    )
    .first<TrafficSourceDailyStats>();

  if (existing) {
    const updated: TrafficSourceDailyStats = {
      ...existing,
      impressions: input.impressions,
      spend_cents: input.spendCents,
      currency: input.currency,
      updated_at: now,
    };
    await db
      .prepare(
        `UPDATE traffic_source_daily_stats 
         SET impressions = ?, spend_cents = ?, currency = ?, updated_at = ? 
         WHERE id = ?`,
      )
      .bind(updated.impressions, updated.spend_cents, updated.currency, updated.updated_at, updated.id)
      .run();
    return updated;
  }

  const stats: TrafficSourceDailyStats = {
    id: id("tss"),
    user_id: input.userId,
    program_id: input.programId,
    traffic_source_id: input.trafficSourceId,
    date: input.date,
    external_campaign_id: input.externalCampaignId ?? null,
    external_zone_id: input.externalZoneId ?? null,
    impressions: input.impressions,
    spend_cents: input.spendCents,
    currency: input.currency,
    origin: input.origin ?? "api",
    created_at: now,
    updated_at: now,
  };

  await db
    .prepare(
      `INSERT INTO traffic_source_daily_stats 
       (id, user_id, program_id, traffic_source_id, date, external_campaign_id, external_zone_id, 
        impressions, spend_cents, currency, origin, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      stats.id,
      stats.user_id,
      stats.program_id,
      stats.traffic_source_id,
      stats.date,
      stats.external_campaign_id,
      stats.external_zone_id,
      stats.impressions,
      stats.spend_cents,
      stats.currency,
      stats.origin,
      stats.created_at,
      stats.updated_at,
    )
    .run();

  return stats;
}

export type DailyStatsReplacement = {
  programId: string;
  date: string;
  externalCampaignId?: string;
  externalZoneId?: string;
  impressions: number;
  spendCents: number;
  currency: string;
};

/**
 * One `db.batch()` is one SQL transaction. Cloudflare's own example runs 2,000
 * statements in a single batch, and that call counts as one Worker query.
 * Stay under that so a sync is one transaction when it fits, and never split a day.
 */
export const D1_BATCH_STATEMENTS = 1_000;

/** Pack whole groups into batches. A group larger than `limit` is refused instead of split. */
export function packStatementGroups<T>(groups: T[][], limit = D1_BATCH_STATEMENTS): T[][] {
  for (const group of groups) {
    if (group.length > limit) {
      throw new Error(`One day needs ${group.length} statements, above the D1 batch limit of ${limit}.`);
    }
  }
  const batches: T[][] = [];
  let current: T[] = [];
  for (const group of groups) {
    if (current.length > 0 && current.length + group.length > limit) {
      batches.push(current);
      current = [];
    }
    current = current.concat(group);
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

/**
 * Replace one traffic source's API rows for the given UTC days.
 * Manual rows (`origin = 'manual'`) are left in place.
 * A day the API does not return is cleared of API rows, so a dropped zone cannot keep stale cents.
 * Each day's delete and inserts share one batch, so a failure rolls that day back.
 */
export async function replaceSourceDailyStats(
  db: D1Database,
  input: {
    userId: string;
    trafficSourceId: string;
    dates: string[];
    rows: DailyStatsReplacement[];
    replaceJobs?: (date: string) => D1PreparedStatement[];
    origin?: string;
  },
): Promise<void> {
  const now = Date.now();
  const origin = input.origin ?? "api";
  const byDate = new Map<string, DailyStatsReplacement[]>();
  for (const date of input.dates) byDate.set(date, byDate.get(date) ?? []);
  for (const row of input.rows) {
    const list = byDate.get(row.date) ?? [];
    list.push(row);
    byDate.set(row.date, list);
  }
  const groups: D1PreparedStatement[][] = [];
  for (const [date, rows] of byDate) {
    const statements: D1PreparedStatement[] = [
      db
        .prepare(
          `DELETE FROM traffic_source_daily_stats
           WHERE traffic_source_id = ? AND date = ? AND origin = 'api'`,
        )
        .bind(input.trafficSourceId, date),
    ];
    for (let i = 0; i < rows.length; i += 100) {
      const chunk = rows.slice(i, i + 100).map((row) => ({
        id: id("tss"),
        programId: row.programId,
        date: row.date,
        externalCampaignId: row.externalCampaignId ?? null,
        externalZoneId: row.externalZoneId ?? null,
        impressions: row.impressions,
        spendCents: row.spendCents,
        currency: row.currency,
      }));
      statements.push(
        db
          .prepare(
            `INSERT INTO traffic_source_daily_stats
             (id, user_id, program_id, traffic_source_id, date, external_campaign_id, external_zone_id,
              impressions, spend_cents, currency, origin, created_at, updated_at)
             SELECT json_extract(value, '$.id'), ?, json_extract(value, '$.programId'), ?,
                    json_extract(value, '$.date'), json_extract(value, '$.externalCampaignId'),
                    json_extract(value, '$.externalZoneId'), json_extract(value, '$.impressions'),
                    json_extract(value, '$.spendCents'), json_extract(value, '$.currency'),
                    ?, ?, ?
             FROM json_each(?)`,
          )
          .bind(input.userId, input.trafficSourceId, origin, now, now, JSON.stringify(chunk)),
      );
    }
    if (input.replaceJobs) statements.push(...input.replaceJobs(date));
    groups.push(statements);
  }
  for (const batch of packStatementGroups(groups)) {
    await db.batch(batch);
  }
}

/**
 * Get daily stats for a campaign in a date range.
 */
export async function getDailyStats(
  db: D1Database,
  programId: string,
  from: string,
  to: string,
): Promise<TrafficSourceDailyStats[]> {
  const { results } = await db
    .prepare(
      `SELECT * FROM traffic_source_daily_stats 
       WHERE program_id = ? AND date >= ? AND date <= ? 
       ORDER BY date`,
    )
    .bind(programId, from, to)
    .all<TrafficSourceDailyStats>();
  return results ?? [];
}

/**
 * Get or create a mapping from external campaign ID to Capve campaign.
 */
export async function getCampaignMapping(
  db: D1Database,
  trafficSourceId: string,
  externalCampaignId: string,
): Promise<string | null> {
  const row = await db
    .prepare(
      `SELECT program_id FROM traffic_source_campaign_mapping 
       WHERE traffic_source_id = ? AND external_campaign_id = ?`,
    )
    .bind(trafficSourceId, externalCampaignId)
    .first<{ program_id: string }>();
  return row?.program_id ?? null;
}

const MAPPING_COLUMNS =
  "id, user_id, traffic_source_id, program_id, external_campaign_id, created_at";

/**
 * Link an external campaign id to a Capve campaign.
 * One statement: a check-then-insert raced the UNIQUE(traffic_source_id, external_campaign_id)
 * constraint, so the first of two simultaneous links returned 500 and the retry found the row.
 * A repeat of the same external id updates the Capve campaign instead of failing.
 */
export async function upsertCampaignMapping(
  db: D1Database,
  input: {
    userId: string;
    trafficSourceId: string;
    programId: string;
    externalCampaignId: string;
  },
): Promise<TrafficSourceCampaignMapping> {
  const now = Date.now();
  try {
    const row = await db
      .prepare(
        `INSERT INTO traffic_source_campaign_mapping
           (id, user_id, traffic_source_id, program_id, external_campaign_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(traffic_source_id, external_campaign_id) DO UPDATE SET
           program_id = excluded.program_id
         RETURNING ${MAPPING_COLUMNS}`,
      )
      .bind(id("tsm"), input.userId, input.trafficSourceId, input.programId, input.externalCampaignId, now)
      .first<TrafficSourceCampaignMapping>();
    if (row) return row;
  } catch (error) {
    if (!isUniqueConstraintError(error)) throw error;
  }

  const existing = await db
    .prepare(
      `SELECT ${MAPPING_COLUMNS} FROM traffic_source_campaign_mapping
       WHERE traffic_source_id = ? AND external_campaign_id = ?`,
    )
    .bind(input.trafficSourceId, input.externalCampaignId)
    .first<TrafficSourceCampaignMapping>();
  if (!existing) throw new Error("Could not store the campaign link");
  if (existing.program_id === input.programId) return existing;
  await db
    .prepare("UPDATE traffic_source_campaign_mapping SET program_id = ? WHERE id = ?")
    .bind(input.programId, existing.id)
    .run();
  return { ...existing, program_id: input.programId };
}

/**
 * List all campaign mappings for a traffic source.
 */
export async function listCampaignMappings(
  db: D1Database,
  trafficSourceId: string,
): Promise<TrafficSourceCampaignMapping[]> {
  const { results } = await db
    .prepare(
      `SELECT * FROM traffic_source_campaign_mapping 
       WHERE traffic_source_id = ? 
       ORDER BY created_at`,
    )
    .bind(trafficSourceId)
    .all<TrafficSourceCampaignMapping>();
  return results ?? [];
}

/**
 * Delete a campaign mapping.
 */
export async function deleteCampaignMapping(
  db: D1Database,
  mappingId: string,
): Promise<void> {
  await db
    .prepare("DELETE FROM traffic_source_campaign_mapping WHERE id = ?")
    .bind(mappingId)
    .run();
}
