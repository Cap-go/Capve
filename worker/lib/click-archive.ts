/**
 * Lossless R2 click archive & daily rollup engine.
 *
 * Storage layout in `env.CLICKS_ARCHIVE` (R2):
 * - Daily rollups (fast >90d grouped reports, trends, overview, creatives, affiliate stats):
 *     `rollups/v1/{program_id}/{YYYY-MM-DD}.json.gz`
 * - Compressed raw click archive (lossless >90d click logs, CSV exports, rare raw-dim scans,
 *   and delayed >90d conversion attribution lookups):
 *     `raw/v1/{program_id}/{YYYY-MM-DD}/part-{0000}.ndjson.gz`
 *
 * Invariants:
 * 1. Never prune any D1 click row before its UTC day's rollup + raw NDJSON are written to R2
 *    and verified via `R2.head()`.
 * 2. Never prune converted D1 click rows (`EXISTS (SELECT 1 FROM conversions WHERE click_id = c.id)`)
 *    so all conversion attribution joins remain exact forever.
 * 3. Never double-count: any `(program_id, day)` with `pruned_at IS NOT NULL` (or `source = 'wae'`
 *    outside the hot WAE window) is read exclusively from R2 rollups/raw, and excluded from D1 click scans.
 */

import type { ClickLogRow, Env } from "../types";
import {
  addBucket,
  emptyBucket,
  hotRetentionDays,
  isWaeReadReady,
  queryWaeGroupedClicks,
  queryWaeMonthlyBillingClicks,
  resolveClickStorageMode,
  type ClickAggregateBucket,
  type WaeClickRecord,
} from "./wae-clicks";

const DAY_MS = 86_400_000;
const RAW_PART_MAX_ROWS = 25_000;
const MAX_ROLLUP_KEYS_PER_DIM = 5_000;
const R2_READ_CONCURRENCY = 12;

export const ROLLUP_DIMENSIONS = [
  "affiliate",
  "offer",
  "lander",
  "path",
  "traffic_source",
  "creative_id",
  "country",
  "continent",
  "region",
  "city",
  "device_type",
  "os",
  "browser",
  "isp",
  "asn",
  "language",
  "connection",
  "referrer_domain",
  "uniqueness",
  "bot",
  "sub1",
  "sub2",
  "sub3",
  "sub4",
  "sub5",
  "sub6",
  "sub7",
  "sub8",
  "sub9",
  "sub10",
] as const;

export const ROLLUP_DIM_SET = new Set<string>(ROLLUP_DIMENSIONS);

export type DailyClickRollup = {
  version: 1;
  program_id: string;
  day: string; // UTC YYYY-MM-DD
  source: "d1" | "wae";
  total: ClickAggregateBucket;
  /** UTC hour ("00".."23") buckets so local-timezone date/hour/weekday/week/month reports stay exact. */
  byHour: Record<string, ClickAggregateBucket>;
  /** Dimension -> key ("" represents NULL) -> ClickAggregateBucket. */
  byDim: Record<string, Record<string, ClickAggregateBucket>>;
  /** Optional creative-fallback index: subSlot -> key -> ClickAggregateBucket (clicks where creative_id is null). */
  byCreativeSlot?: Record<string, Record<string, ClickAggregateBucket>>;
};

export type ArchivedRawClick = WaeClickRecord & {
  lp_clicked_at?: number | null;
};

export type ArchiveDayRow = {
  program_id: string;
  day: string;
  source: "d1" | "wae";
  clicks_count: number;
  real_clicks_count: number;
  rollup_key: string;
  raw_keys_json: string;
  archived_at: number;
  pruned_at: number | null;
};

export type StorageState = {
  cutover_at: number | null;
  wae_billing_synced_at: number | null;
};

export function utcDayString(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function utcDayStartMs(day: string): number {
  return Date.parse(`${day}T00:00:00.000Z`);
}

export function utcDayEndMs(day: string): number {
  return utcDayStartMs(day) + DAY_MS - 1;
}

export function rollupKeyFor(programId: string, day: string): string {
  return `rollups/v1/${programId}/${day}.json.gz`;
}

export function rawPartKeyFor(programId: string, day: string, partIndex: number): string {
  return `raw/v1/${programId}/${day}/part-${String(partIndex).padStart(4, "0")}.ndjson.gz`;
}

async function gzipBytes(input: Uint8Array): Promise<Uint8Array> {
  const cs = new CompressionStream("gzip");
  const writer = cs.writable.getWriter();
  await writer.write(input as BufferSource);
  await writer.close();
  return new Uint8Array(await new Response(cs.readable).arrayBuffer());
}

async function gunzipText(body: ReadableStream<Uint8Array>): Promise<string> {
  const ds = new DecompressionStream("gzip");
  return new Response(
    body.pipeThrough(ds as unknown as ReadableWritablePair<Uint8Array, Uint8Array>),
  ).text();
}

export async function putGzipJson(bucket: R2Bucket, key: string, data: unknown): Promise<void> {
  const bytes = await gzipBytes(new TextEncoder().encode(JSON.stringify(data)));
  await bucket.put(key, bytes, {
    httpMetadata: { contentType: "application/json", contentEncoding: "gzip" },
  });
}

export async function getGzipJson<T>(bucket: R2Bucket, key: string): Promise<T | null> {
  const obj = await bucket.get(key);
  if (!obj) return null;
  const text = await gunzipText(obj.body);
  return JSON.parse(text) as T;
}

export async function putGzipNdjson(bucket: R2Bucket, key: string, lines: string[]): Promise<void> {
  const bytes = await gzipBytes(new TextEncoder().encode(lines.join("\n")));
  await bucket.put(key, bytes, {
    httpMetadata: { contentType: "application/x-ndjson", contentEncoding: "gzip" },
  });
}

export async function readGzipNdjson<T>(bucket: R2Bucket, key: string): Promise<T[]> {
  const obj = await bucket.get(key);
  if (!obj) return [];
  const text = await gunzipText(obj.body);
  if (!text) return [];
  const out: T[] = [];
  for (const line of text.split("\n")) {
    if (!line) continue;
    out.push(JSON.parse(line) as T);
  }
  return out;
}

async function mapConcurrent<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await fn(items[idx]);
    }
  });
  await Promise.all(workers);
  return results;
}

export async function getClickStorageState(db: D1Database): Promise<StorageState> {
  try {
    const row = await db
      .prepare("SELECT cutover_at, wae_billing_synced_at FROM click_storage_state WHERE id = 1")
      .first<StorageState>();
    return row ?? { cutover_at: null, wae_billing_synced_at: null };
  } catch {
    // Table not yet created on older test schemas that don't run migration 0047.
    return { cutover_at: null, wae_billing_synced_at: null };
  }
}

export async function ensureWaeCutoverAt(db: D1Database, now = Date.now()): Promise<number> {
  await db
    .prepare("INSERT OR IGNORE INTO click_storage_state (id, cutover_at) VALUES (1, ?)")
    .bind(now)
    .run();
  await db
    .prepare(
      `UPDATE click_storage_state
       SET cutover_at = CASE WHEN cutover_at IS NULL THEN ? ELSE MIN(cutover_at, ?) END
       WHERE id = 1`,
    )
    .bind(now, now)
    .run();
  const state = await getClickStorageState(db);
  return state.cutover_at ?? now;
}

export async function listArchivedDaysBatch(
  db: D1Database,
  programIds: string[],
  opts: { fromMs?: number; toMs?: number } = {},
): Promise<Map<string, ArchiveDayRow[]>> {
  const out = new Map<string, ArchiveDayRow[]>();
  if (programIds.length === 0) return out;
  try {
    for (let i = 0; i < programIds.length; i += 80) {
      const chunk = programIds.slice(i, i + 80);
      const conds = [`program_id IN (${chunk.map(() => "?").join(",")})`];
      const binds: unknown[] = [...chunk];
      if (opts.fromMs != null) {
        conds.push("day >= ?");
        binds.push(utcDayString(opts.fromMs - DAY_MS));
      }
      if (opts.toMs != null) {
        conds.push("day <= ?");
        binds.push(utcDayString(opts.toMs + DAY_MS));
      }
      const res = await db
        .prepare(`SELECT * FROM click_archive_days WHERE ${conds.join(" AND ")} ORDER BY day ASC`)
        .bind(...binds)
        .all<ArchiveDayRow>();
      for (const row of res.results) {
        const list = out.get(row.program_id);
        if (list) list.push(row);
        else out.set(row.program_id, [row]);
      }
    }
    return out;
  } catch {
    return out;
  }
}

/** Lists archived days for a program overlapping [fromMs, toMs] (or all archived days if unbounded). */
export async function listArchivedDays(
  db: D1Database,
  programId: string,
  opts: { fromMs?: number; toMs?: number; onlyPrunedOrWae?: boolean } = {},
): Promise<ArchiveDayRow[]> {
  try {
    const conds = ["program_id = ?"];
    const binds: unknown[] = [programId];
    if (opts.onlyPrunedOrWae) {
      conds.push("(pruned_at IS NOT NULL OR source = 'wae')");
    }
    if (opts.fromMs != null) {
      // Pad by 1 day on each side to account for non-UTC account timezones.
      conds.push("day >= ?");
      binds.push(utcDayString(opts.fromMs - DAY_MS));
    }
    if (opts.toMs != null) {
      conds.push("day <= ?");
      binds.push(utcDayString(opts.toMs + DAY_MS));
    }
    const res = await db
      .prepare(`SELECT * FROM click_archive_days WHERE ${conds.join(" AND ")} ORDER BY day ASC`)
      .bind(...binds)
      .all<ArchiveDayRow>();
    return res.results;
  } catch {
    return [];
  }
}

function addToDimMap(
  map: Record<string, ClickAggregateBucket>,
  key: string,
  delta: ClickAggregateBucket,
): void {
  const existing = map[key];
  if (existing) {
    addBucket(existing, delta);
    return;
  }
  if (Object.keys(map).length >= MAX_ROLLUP_KEYS_PER_DIM) return;
  map[key] = { ...delta };
}

function addClickToRollup(rollup: DailyClickRollup, click: ArchivedRawClick): void {
  const isBot = click.is_bot ? 1 : 0;
  const isUnique = click.is_unique === false ? 0 : 1;
  const isLp = isBot === 0 && click.lp_clicked_at != null ? 1 : 0;
  const cost = isBot === 0 && typeof click.cost_cents === "number" && Number.isFinite(click.cost_cents)
    ? click.cost_cents
    : 0;

  const delta: ClickAggregateBucket = {
    clicks: 1,
    unique_clicks: isUnique,
    bots: isBot,
    lp_clicks: isLp,
    click_cost_cents: cost,
  };

  addBucket(rollup.total, delta);

  const utcHour = new Date(click.created_at).toISOString().slice(11, 13);
  const hourBucket = rollup.byHour[utcHour] ?? (rollup.byHour[utcHour] = emptyBucket());
  addBucket(hourBucket, delta);

  const dimValues: Record<string, string> = {
    affiliate: click.affiliate_id ?? "",
    offer: click.offer_id ?? "",
    lander: click.lander_id ?? "",
    path: click.path_id ?? "",
    traffic_source: click.traffic_source_id ?? "",
    creative_id: click.creative_id ?? "",
    country: click.country ?? "",
    continent: click.continent ?? "",
    region: click.region ?? "",
    city: click.city ?? "",
    device_type: click.device_type ?? "",
    os: click.os ?? "",
    browser: click.browser ?? "",
    isp: click.isp ?? "",
    asn: click.asn != null ? String(click.asn) : "",
    language: click.language ?? "",
    connection: click.connection ?? "",
    referrer_domain: click.referrer_domain ?? "",
    uniqueness: isUnique ? "unique" : "repeat",
    bot: isBot ? "bot" : "human",
    sub1: click.sub1 ?? "",
    sub2: click.sub2 ?? "",
    sub3: click.sub3 ?? "",
    sub4: click.sub4 ?? "",
    sub5: click.sub5 ?? "",
    sub6: click.sub6 ?? "",
    sub7: click.sub7 ?? "",
    sub8: click.sub8 ?? "",
    sub9: click.sub9 ?? "",
    sub10: click.sub10 ?? "",
  };

  for (const dim of ROLLUP_DIMENSIONS) {
    const dimMap = rollup.byDim[dim] ?? (rollup.byDim[dim] = {});
    addToDimMap(dimMap, dimValues[dim], delta);
  }
}

export function createEmptyRollup(programId: string, day: string, source: "d1" | "wae"): DailyClickRollup {
  return {
    version: 1,
    program_id: programId,
    day,
    source,
    total: emptyBucket(),
    byHour: {},
    byDim: {},
  };
}

/**
 * Archives completed UTC days in D1 `clicks` older than `hotDays` to R2 (both daily rollup and
 * lossless gzipped raw NDJSON), verifying R2 persistence before recording `click_archive_days`.
 * Never deletes any D1 rows itself (see `pruneArchivedD1Clicks`).
 */
export async function archiveD1ClicksToR2(
  env: Env,
  opts: { now?: number; hotDays?: number; maxDaysPerRun?: number } = {},
): Promise<{ archivedDays: number; archivedClicks: number }> {
  if (!env.CLICKS_ARCHIVE) return { archivedDays: 0, archivedClicks: 0 };
  const now = opts.now ?? Date.now();
  const hotDays = opts.hotDays ?? hotRetentionDays(env);
  const maxDays = opts.maxDaysPerRun ?? 14;
  // Never archive today's incomplete UTC day; cutoff is start of UTC day `hotDays` ago.
  const cutoffDay = utcDayString(now - hotDays * DAY_MS);
  const cutoffMs = utcDayStartMs(cutoffDay);

  // Find distinct (program_id, UTC day) pairs in D1 older than cutoff that are not yet archived.
  const candidates = await env.DB.prepare(
    `SELECT DISTINCT c.program_id, strftime('%Y-%m-%d', c.created_at / 1000, 'unixepoch') AS day
     FROM clicks c
     LEFT JOIN click_archive_days a ON a.program_id = c.program_id AND a.day = strftime('%Y-%m-%d', c.created_at / 1000, 'unixepoch')
     WHERE c.created_at < ?
       AND substr(c.id, 1, 9) != 'clk_test_'
       AND substr(c.id, 1, 6) != 'clk_w_'
       AND COALESCE(c.user_agent, '') != 'Capve Funnel Test'
       AND a.day IS NULL
     ORDER BY day ASC
     LIMIT ?`,
  )
    .bind(cutoffMs, maxDays)
    .all<{ program_id: string; day: string }>();

  let archivedDays = 0;
  let archivedClicks = 0;

  for (const { program_id: programId, day } of candidates.results) {
    const startMs = utcDayStartMs(day);
    const endMs = startMs + DAY_MS;
    const rollup = createEmptyRollup(programId, day, "d1");
    const rawKeys: string[] = [];
    let partLines: string[] = [];
    let partIndex = 0;
    let totalClicks = 0;
    let realClicks = 0;

    let cursorCreatedAt = -1;
    let cursorId = "";
    const PAGE = 2_000;

    while (true) {
      const rows = await env.DB.prepare(
        `SELECT id, program_id, affiliate_id, ip, user_agent, path_id, lander_id, offer_id,
                creative_id, traffic_source_id, country, continent, region, city, device_type,
                os, browser, isp, asn, language, connection, referrer_domain, external_id,
                sub1, sub2, sub3, sub4, sub5, sub6, sub7, sub8, sub9, sub10,
                cost_cents, cpa_cost_cents, is_unique, is_bot, lp_clicked_at, created_at
         FROM clicks
         WHERE program_id = ?
           AND created_at >= ? AND created_at < ?
           AND substr(id, 1, 9) != 'clk_test_'
           AND substr(id, 1, 6) != 'clk_w_'
           AND COALESCE(user_agent, '') != 'Capve Funnel Test'
           AND (created_at > ? OR (created_at = ? AND id > ?))
         ORDER BY created_at ASC, id ASC
         LIMIT ?`,
      )
        .bind(programId, startMs, endMs, cursorCreatedAt, cursorCreatedAt, cursorId, PAGE)
        .all<Record<string, unknown>>();

      if (rows.results.length === 0) break;

      for (const r of rows.results) {
        const click: ArchivedRawClick = {
          id: String(r.id),
          program_id: String(r.program_id),
          affiliate_id: String(r.affiliate_id),
          ip: (r.ip as string | null) ?? null,
          user_agent: (r.user_agent as string | null) ?? null,
          path_id: (r.path_id as string | null) ?? null,
          lander_id: (r.lander_id as string | null) ?? null,
          offer_id: (r.offer_id as string | null) ?? null,
          creative_id: (r.creative_id as string | null) ?? null,
          traffic_source_id: (r.traffic_source_id as string | null) ?? null,
          country: (r.country as string | null) ?? null,
          continent: (r.continent as string | null) ?? null,
          region: (r.region as string | null) ?? null,
          city: (r.city as string | null) ?? null,
          device_type: (r.device_type as string | null) ?? null,
          os: (r.os as string | null) ?? null,
          browser: (r.browser as string | null) ?? null,
          isp: (r.isp as string | null) ?? null,
          asn: r.asn != null ? Number(r.asn) : null,
          language: (r.language as string | null) ?? null,
          connection: (r.connection as string | null) ?? null,
          referrer_domain: (r.referrer_domain as string | null) ?? null,
          external_id: (r.external_id as string | null) ?? null,
          sub1: (r.sub1 as string | null) ?? null,
          sub2: (r.sub2 as string | null) ?? null,
          sub3: (r.sub3 as string | null) ?? null,
          sub4: (r.sub4 as string | null) ?? null,
          sub5: (r.sub5 as string | null) ?? null,
          sub6: (r.sub6 as string | null) ?? null,
          sub7: (r.sub7 as string | null) ?? null,
          sub8: (r.sub8 as string | null) ?? null,
          sub9: (r.sub9 as string | null) ?? null,
          sub10: (r.sub10 as string | null) ?? null,
          cost_cents: r.cost_cents != null ? Number(r.cost_cents) : null,
          cpa_cost_cents: r.cpa_cost_cents != null ? Number(r.cpa_cost_cents) : null,
          is_unique: Number(r.is_unique ?? 1) === 1,
          is_bot: Number(r.is_bot ?? 0) === 1,
          lp_clicked_at: r.lp_clicked_at != null ? Number(r.lp_clicked_at) : null,
          created_at: Number(r.created_at),
        };
        addClickToRollup(rollup, click);
        partLines.push(JSON.stringify(click));
        totalClicks++;
        if (!click.is_bot) realClicks++;
        if (partLines.length >= RAW_PART_MAX_ROWS) {
          const partKey = rawPartKeyFor(programId, day, partIndex++);
          await putGzipNdjson(env.CLICKS_ARCHIVE, partKey, partLines);
          rawKeys.push(partKey);
          partLines = [];
        }
        cursorCreatedAt = click.created_at;
        cursorId = click.id;
      }

      if (rows.results.length < PAGE) break;
    }

    if (partLines.length > 0) {
      const partKey = rawPartKeyFor(programId, day, partIndex++);
      await putGzipNdjson(env.CLICKS_ARCHIVE, partKey, partLines);
      rawKeys.push(partKey);
    }

    const rKey = rollupKeyFor(programId, day);
    await putGzipJson(env.CLICKS_ARCHIVE, rKey, rollup);

    // Verify every R2 object exists before marking the day durably archived.
    const verifiedRollup = await env.CLICKS_ARCHIVE.head(rKey);
    if (!verifiedRollup) continue;
    let allPartsOk = true;
    for (const pk of rawKeys) {
      if (!(await env.CLICKS_ARCHIVE.head(pk))) {
        allPartsOk = false;
        break;
      }
    }
    if (!allPartsOk) continue;

    await env.DB.prepare(
      `INSERT INTO click_archive_days
         (program_id, day, source, clicks_count, real_clicks_count, rollup_key, raw_keys_json, archived_at, pruned_at)
       VALUES (?, ?, 'd1', ?, ?, ?, ?, ?, NULL)
       ON CONFLICT (program_id, day) DO UPDATE SET
         clicks_count = excluded.clicks_count,
         real_clicks_count = excluded.real_clicks_count,
         rollup_key = excluded.rollup_key,
         raw_keys_json = excluded.raw_keys_json,
         archived_at = excluded.archived_at`,
    )
      .bind(programId, day, totalClicks, realClicks, rKey, JSON.stringify(rawKeys), now)
      .run();

    archivedDays++;
    archivedClicks += totalClicks;
  }

  return { archivedDays, archivedClicks };
}

/**
 * Prunes non-converted raw clicks from D1 `clicks` ONLY for UTC days that already have a
 * verified R2 archive (`click_archive_days.archived_at IS NOT NULL`) and are older than `hotDays`.
 * Converted clicks stay in D1 forever so conversion attribution joins never break.
 */
export async function pruneArchivedD1Clicks(
  env: Env,
  opts: { now?: number; hotDays?: number; batchSize?: number; maxBatches?: number } = {},
): Promise<{ prunedClicks: number; finalizedDays: number }> {
  if (!env.CLICKS_ARCHIVE) return { prunedClicks: 0, finalizedDays: 0 };
  const now = opts.now ?? Date.now();
  const hotDays = opts.hotDays ?? hotRetentionDays(env);
  const batchSize = opts.batchSize ?? 1_000;
  const maxBatches = opts.maxBatches ?? 50;
  const cutoffDay = utcDayString(now - hotDays * DAY_MS);

  const pending = await env.DB.prepare(
    `SELECT program_id, day, rollup_key FROM click_archive_days
     WHERE source = 'd1' AND pruned_at IS NULL AND day < ?
     ORDER BY day ASC LIMIT 20`,
  )
    .bind(cutoffDay)
    .all<{ program_id: string; day: string; rollup_key: string }>();

  let prunedClicks = 0;
  let finalizedDays = 0;
  let batchesUsed = 0;

  for (const row of pending.results) {
    if (batchesUsed >= maxBatches) break;
    // Double-check R2 rollup is still present before pruning D1 rows.
    if (!(await env.CLICKS_ARCHIVE.head(row.rollup_key))) continue;

    const startMs = utcDayStartMs(row.day);
    const endMs = startMs + DAY_MS;
    let dayDone = false;

    while (batchesUsed < maxBatches) {
      batchesUsed++;
      const res = await env.DB.prepare(
        `DELETE FROM clicks WHERE id IN (
           SELECT c.id FROM clicks c
           WHERE c.program_id = ?
             AND c.created_at >= ? AND c.created_at < ?
             AND substr(c.id, 1, 9) != 'clk_test_'
             AND substr(c.id, 1, 6) != 'clk_w_'
             AND COALESCE(c.user_agent, '') != 'Capve Funnel Test'
             AND NOT EXISTS (SELECT 1 FROM conversions cv WHERE cv.click_id = c.id)
           LIMIT ?
         )`,
      )
        .bind(row.program_id, startMs, endMs, batchSize)
        .run();
      const deleted = res.meta?.changes ?? 0;
      prunedClicks += deleted;
      if (deleted < batchSize) {
        dayDone = true;
        break;
      }
    }

    if (dayDone) {
      await env.DB.prepare(
        "UPDATE click_archive_days SET pruned_at = ? WHERE program_id = ? AND day = ?",
      )
        .bind(now, row.program_id, row.day)
        .run();
      finalizedDays++;
    }
  }

  return { prunedClicks, finalizedDays };
}

/**
 * Snapshots completed UTC days from Workers Analytics Engine into R2 daily rollups
 * before WAE's 90-day retention expires, so historical reports stay lossless forever.
 */
export async function archiveWaeDaysToR2(
  env: Env,
  opts: { now?: number; lookbackDays?: number; maxProgramsPerRun?: number } = {},
): Promise<{ archivedDays: number }> {
  if (!env.CLICKS_ARCHIVE || !isWaeReadReady(env)) return { archivedDays: 0 };
  const mode = resolveClickStorageMode(env);
  if (mode !== "wae") return { archivedDays: 0 };

  const now = opts.now ?? Date.now();
  const yesterday = utcDayString(now - DAY_MS);
  const startMs = utcDayStartMs(yesterday);
  const endMs = startMs + DAY_MS - 1;
  const maxPrograms = opts.maxProgramsPerRun ?? 25;

  // Query active programs that have not yet archived `yesterday` from WAE.
  const programs = await env.DB.prepare(
    `SELECT p.id FROM programs p
     LEFT JOIN click_archive_days a ON a.program_id = p.id AND a.day = ?
     WHERE p.status != 'archived' AND a.day IS NULL
     LIMIT ?`,
  )
    .bind(yesterday, maxPrograms)
    .all<{ id: string }>();

  let archivedDays = 0;
  for (const { id: programId } of programs.results) {
    const campaignTotals = await queryWaeGroupedClicks(env, programId, "campaign", startMs, endMs, 0);
    const total = campaignTotals.get(programId);
    if (!total || (total.clicks === 0 && total.lp_clicks === 0 && total.click_cost_cents === 0)) {
      continue;
    }

    const rollup = createEmptyRollup(programId, yesterday, "wae");
    addBucket(rollup.total, total);

    const hourBuckets = await queryWaeGroupedClicks(env, programId, "hour", startMs, endMs, 0);
    for (const [hr, bucket] of hourBuckets) {
      if (hr) rollup.byHour[hr] = bucket;
    }

    for (const dim of ROLLUP_DIMENSIONS) {
      const grouped = await queryWaeGroupedClicks(env, programId, dim, startMs, endMs, 0);
      const dimMap: Record<string, ClickAggregateBucket> = {};
      for (const [k, bucket] of grouped) {
        addToDimMap(dimMap, k ?? "", bucket);
      }
      rollup.byDim[dim] = dimMap;
    }

    const rKey = rollupKeyFor(programId, yesterday);
    await putGzipJson(env.CLICKS_ARCHIVE, rKey, rollup);
    if (!(await env.CLICKS_ARCHIVE.head(rKey))) continue;

    await env.DB.prepare(
      `INSERT INTO click_archive_days
         (program_id, day, source, clicks_count, real_clicks_count, rollup_key, raw_keys_json, archived_at, pruned_at)
       VALUES (?, ?, 'wae', ?, ?, ?, '[]', ?, ?)
       ON CONFLICT (program_id, day) DO UPDATE SET
         clicks_count = excluded.clicks_count,
         real_clicks_count = excluded.real_clicks_count,
         rollup_key = excluded.rollup_key,
         archived_at = excluded.archived_at`,
    )
      .bind(
        programId,
        yesterday,
        total.clicks,
        Math.max(0, total.clicks - total.bots),
        rKey,
        now,
        now,
      )
      .run();
    archivedDays++;
  }

  return { archivedDays };
}

/**
 * Syncs current UTC month billable real-click counts from WAE into D1 `billing_usage`.
 * Runs periodically (1 write per active account per 15 min instead of 1 D1 trigger write per click).
 */
export async function syncWaeBillingUsage(env: Env, now = Date.now()): Promise<{ accountsUpdated: number }> {
  if (resolveClickStorageMode(env) !== "wae") return { accountsUpdated: 0 };
  const period = new Date(now).toISOString().slice(0, 7);
  const monthStartMs = Date.parse(`${period}-01T00:00:00.000Z`);
  const nextMonth = new Date(monthStartMs);
  nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1);
  const state = await getClickStorageState(env.DB);
  const queryFrom = state.cutover_at && state.cutover_at > monthStartMs ? state.cutover_at : monthStartMs;

  const waeByProgram = await queryWaeMonthlyBillingClicks(env, queryFrom, nextMonth.getTime());
  if (waeByProgram.size === 0) return { accountsUpdated: 0 };

  const programIds = [...waeByProgram.keys()];
  const accountWaeTotals = new Map<string, number>();

  for (let i = 0; i < programIds.length; i += 50) {
    const chunk = programIds.slice(i, i + 50);
    const res = await env.DB.prepare(
      `SELECT id, user_id FROM programs WHERE id IN (${chunk.map(() => "?").join(",")})`,
    )
      .bind(...chunk)
      .all<{ id: string; user_id: string }>();
    for (const row of res.results) {
      accountWaeTotals.set(
        row.user_id,
        (accountWaeTotals.get(row.user_id) ?? 0) + (waeByProgram.get(row.id) ?? 0),
      );
    }
  }

  let accountsUpdated = 0;
  for (const [accountId, waeClicks] of accountWaeTotals) {
    // Preserve any pre-cutover D1 clicks recorded earlier in this same UTC month.
    let preCutoverClicks = 0;
    if (state.cutover_at && state.cutover_at > monthStartMs) {
      const pre = await env.DB.prepare(
        `SELECT COUNT(*) AS n FROM clicks c JOIN programs p ON p.id = c.program_id
         WHERE p.user_id = ? AND c.created_at >= ? AND c.created_at < ?
           AND c.is_bot = 0 AND substr(c.id, 1, 9) != 'clk_test_' AND substr(c.id, 1, 6) != 'clk_w_'`,
      )
        .bind(accountId, monthStartMs, state.cutover_at)
        .first<{ n: number }>();
      preCutoverClicks = Number(pre?.n ?? 0);
    }
    const totalMonthClicks = preCutoverClicks + waeClicks;
    await env.DB.prepare(
      `INSERT INTO billing_usage (account_id, period, clicks) VALUES (?, ?, ?)
       ON CONFLICT (account_id, period) DO UPDATE SET clicks = MAX(billing_usage.clicks, excluded.clicks)`,
    )
      .bind(accountId, period, totalMonthClicks)
      .run();
    accountsUpdated++;
  }

  await env.DB.prepare("UPDATE click_storage_state SET wae_billing_synced_at = ? WHERE id = 1")
    .bind(now)
    .run();

  return { accountsUpdated };
}

function localTimeKey(utcMs: number, dimension: string, tzOffsetMinutes: number): string {
  const shifted = new Date(utcMs + tzOffsetMinutes * 60_000);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const d = String(shifted.getUTCDate()).padStart(2, "0");
  const h = String(shifted.getUTCHours()).padStart(2, "0");
  switch (dimension) {
    case "date":
      return `${y}-${m}-${d}`;
    case "hour":
      return h;
    case "month":
      return `${y}-${m}`;
    case "weekday": {
      const dow = shifted.getUTCDay(); // 0=Sun..6=Sat
      const names = ["7 Sunday", "1 Monday", "2 Tuesday", "3 Wednesday", "4 Thursday", "5 Friday", "6 Saturday"];
      return names[dow] ?? "1 Monday";
    }
    case "week": {
      const jan1 = Date.UTC(y, 0, 1);
      const dayOfYear = Math.floor((Date.UTC(y, shifted.getUTCMonth(), shifted.getUTCDate()) - jan1) / DAY_MS);
      const jan1Dow = new Date(jan1).getUTCDay();
      const firstMondayOffset = (8 - jan1Dow) % 7;
      const weekNum = dayOfYear < firstMondayOffset ? 0 : Math.floor((dayOfYear - firstMondayOffset) / 7) + 1;
      return `${y}-W${String(weekNum).padStart(2, "0")}`;
    }
    default:
      return `${y}-${m}-${d}`;
  }
}

function rawClickDimKey(click: ArchivedRawClick, dimension: string, tzOffsetMinutes: number): string | null {
  if (["date", "hour", "weekday", "week", "month"].includes(dimension)) {
    return localTimeKey(click.created_at, dimension, tzOffsetMinutes);
  }
  switch (dimension) {
    case "campaign":
      return click.program_id;
    case "affiliate":
      return click.affiliate_id;
    case "offer":
    case "network":
      return click.offer_id ?? null;
    case "lander":
      return click.lander_id ?? null;
    case "path":
      return click.path_id ?? null;
    case "traffic_source":
      return click.traffic_source_id ?? null;
    case "asn":
      return click.asn != null ? String(click.asn) : null;
    case "uniqueness":
      return click.is_unique === false ? "repeat" : "unique";
    case "bot":
      return click.is_bot ? "bot" : "human";
    case "ip_range": {
      if (!click.ip) return null;
      const parts = click.ip.split(".");
      return parts.length === 4 && parts.every((p) => /^\d+$/.test(p))
        ? `${parts[0]}.${parts[1]}.${parts[2]}.xxx`
        : click.ip;
    }
    default: {
      const val = (click as Record<string, unknown>)[dimension];
      return typeof val === "string" && val ? val : null;
    }
  }
}

/**
 * Queries archived R2 daily rollups (or compressed raw NDJSON when grouping by high-cardinality
 * raw-only dimensions `ip`/`ip_range`/`user_agent`/`external_id`, or when a partial day boundary
 * is intersected) for the given list of archived day rows.
 */
export async function queryR2ArchivedGroupedClicks(
  env: Env,
  archivedDays: ArchiveDayRow[],
  dimension: string,
  fromMs: number | undefined,
  toMs: number | undefined,
  tzOffsetMinutes: number,
  thenBy?: string[],
): Promise<Map<string | null, ClickAggregateBucket>> {
  const out = new Map<string | null, ClickAggregateBucket>();
  if (!env.CLICKS_ARCHIVE || archivedDays.length === 0) return out;

  const extraDims = thenBy?.length ? thenBy : [];
  const allDims = [dimension, ...extraDims];
  const isMultiDim = extraDims.length > 0;
  const isTimeDim = !isMultiDim && ["date", "hour", "weekday", "week", "month"].includes(dimension);
  const rawOnlyDim = isMultiDim || ["ip", "ip_range", "user_agent", "external_id"].includes(dimension);
  const rollupDim = dimension === "network" ? "offer" : dimension;
  const canUseRollup = !rawOnlyDim && (dimension === "campaign" || isTimeDim || ROLLUP_DIM_SET.has(rollupDim));

  await mapConcurrent(archivedDays, R2_READ_CONCURRENCY, async (row) => {
    const dayStart = utcDayStartMs(row.day);
    const dayEnd = dayStart + DAY_MS - 1;
    if (fromMs != null && dayEnd < fromMs) return;
    if (toMs != null && dayStart > toMs) return;

    const fullDayInsideRange =
      (fromMs == null || dayStart >= fromMs) && (toMs == null || dayEnd <= toMs);
    const rawKeys: string[] = (() => {
      try {
        const parsed = JSON.parse(row.raw_keys_json);
        return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
      } catch {
        return [];
      }
    })();

    // Fast path: read the compact daily rollup (~2-25 KB gzipped).
    if (canUseRollup && (fullDayInsideRange || rawKeys.length === 0)) {
      const rollup = await getGzipJson<DailyClickRollup>(env.CLICKS_ARCHIVE!, row.rollup_key);
      if (!rollup) return;

      if (dimension === "campaign") {
        if (fullDayInsideRange) {
          const b = out.get(row.program_id) ?? emptyBucket();
          addBucket(b, rollup.total);
          out.set(row.program_id, b);
        } else {
          for (const [hr, bucket] of Object.entries(rollup.byHour)) {
            const hrStart = dayStart + Number(hr) * 3_600_000;
            const hrEnd = hrStart + 3_599_999;
            if ((fromMs != null && hrEnd < fromMs) || (toMs != null && hrStart > toMs)) continue;
            const b = out.get(row.program_id) ?? emptyBucket();
            addBucket(b, bucket);
            out.set(row.program_id, b);
          }
        }
        return;
      }

      if (isTimeDim) {
        for (const [hr, bucket] of Object.entries(rollup.byHour)) {
          const hrStart = dayStart + Number(hr) * 3_600_000;
          const hrEnd = hrStart + 3_599_999;
          if ((fromMs != null && hrEnd < fromMs) || (toMs != null && hrStart > toMs)) continue;
          const k = localTimeKey(hrStart, dimension, tzOffsetMinutes);
          const b = out.get(k) ?? emptyBucket();
          addBucket(b, bucket);
          out.set(k, b);
        }
        return;
      }

      const dimMap = rollup.byDim[rollupDim] ?? {};
      for (const [rawKey, bucket] of Object.entries(dimMap)) {
        const key = rawKey === "" ? null : rawKey;
        const b = out.get(key) ?? emptyBucket();
        addBucket(b, bucket);
        out.set(key, b);
      }
      return;
    }

    // Raw fallback path: stream compressed NDJSON parts for raw-only dims or exact sub-day boundaries.
    for (const partKey of rawKeys) {
      const clicks = await readGzipNdjson<ArchivedRawClick>(env.CLICKS_ARCHIVE!, partKey);
      for (const click of clicks) {
        if (fromMs != null && click.created_at < fromMs) continue;
        if (toMs != null && click.created_at > toMs) continue;
        const key = isMultiDim
          ? JSON.stringify(allDims.map((d) => rawClickDimKey(click, d, tzOffsetMinutes)))
          : rawClickDimKey(click, dimension, tzOffsetMinutes);
        const isBot = click.is_bot ? 1 : 0;
        const b = out.get(key) ?? emptyBucket();
        addBucket(b, {
          clicks: 1,
          unique_clicks: click.is_unique === false ? 0 : 1,
          bots: isBot,
          lp_clicks: isBot === 0 && click.lp_clicked_at != null ? 1 : 0,
          click_cost_cents: isBot === 0 && typeof click.cost_cents === "number" ? click.cost_cents : 0,
        });
        out.set(key, b);
      }
    }
  });

  return out;
}

/** Queries archived R2 daily rollups for per-affiliate all-time totals (used by getProgramStats). */
export async function queryR2ArchivedAffiliateTotals(
  env: Env,
  archivedDays: ArchiveDayRow[],
): Promise<Map<string, { clicks: number; bots: number }>> {
  const out = new Map<string, { clicks: number; bots: number }>();
  if (!env.CLICKS_ARCHIVE || archivedDays.length === 0) return out;
  await mapConcurrent(archivedDays, R2_READ_CONCURRENCY, async (row) => {
    const rollup = await getGzipJson<DailyClickRollup>(env.CLICKS_ARCHIVE!, row.rollup_key);
    if (!rollup) return;
    for (const [affId, bucket] of Object.entries(rollup.byDim.affiliate ?? {})) {
      if (!affId) continue;
      const prev = out.get(affId) ?? { clicks: 0, bots: 0 };
      prev.clicks += bucket.clicks;
      prev.bots += bucket.bots;
      out.set(affId, prev);
    }
  });
  return out;
}

/** Queries archived R2 rollups for local-day click cost (used to reconcile imported daily spend). */
export async function queryR2ArchivedDayClickCosts(
  env: Env,
  archivedDays: ArchiveDayRow[],
  fromMs: number,
  toMs: number,
  tzOffsetMinutes: number,
): Promise<Map<string, number>> {
  const grouped = await queryR2ArchivedGroupedClicks(env, archivedDays, "date", fromMs, toMs, tzOffsetMinutes);
  const out = new Map<string, number>();
  for (const [day, bucket] of grouped) {
    if (day) out.set(day, bucket.click_cost_cents);
  }
  return out;
}

/** Queries archived R2 rollups for creative stats over [fromMs, toMs]. */
export async function queryR2ArchivedCreativeClicks(
  env: Env,
  archivedDays: ArchiveDayRow[],
  creativeSubSlot: string | null,
  fromMs: number,
  toMs: number,
): Promise<Map<string, { clicks: number; bots: number; cost_cents: number }>> {
  const out = new Map<string, { clicks: number; bots: number; cost_cents: number }>();
  if (!env.CLICKS_ARCHIVE || archivedDays.length === 0) return out;
  await mapConcurrent(archivedDays, R2_READ_CONCURRENCY, async (row) => {
    const dayStart = utcDayStartMs(row.day);
    const dayEnd = dayStart + DAY_MS - 1;
    if (dayEnd < fromMs || dayStart > toMs) return;
    const rawKeys: string[] = (() => {
      try {
        const parsed = JSON.parse(row.raw_keys_json);
        return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
      } catch {
        return [];
      }
    })();
    if (creativeSubSlot && rawKeys.length > 0) {
      for (const pk of rawKeys) {
        const clicks = await readGzipNdjson<ArchivedRawClick>(env.CLICKS_ARCHIVE!, pk);
        for (const c of clicks) {
          if (c.created_at < fromMs || c.created_at > toMs) continue;
          const explicit = (c.creative_id ?? "").trim();
          const fallback = String((c as Record<string, unknown>)[creativeSubSlot] ?? "").trim();
          const key = explicit || fallback;
          const prev = out.get(key) ?? { clicks: 0, bots: 0, cost_cents: 0 };
          prev.clicks += 1;
          prev.bots += c.is_bot ? 1 : 0;
          prev.cost_cents += !c.is_bot && typeof c.cost_cents === "number" ? c.cost_cents : 0;
          out.set(key, prev);
        }
      }
      return;
    }
    const rollup = await getGzipJson<DailyClickRollup>(env.CLICKS_ARCHIVE!, row.rollup_key);
    if (!rollup) return;
    for (const [cid, bucket] of Object.entries(rollup.byDim.creative_id ?? {})) {
      const prev = out.get(cid) ?? { clicks: 0, bots: 0, cost_cents: 0 };
      prev.clicks += bucket.clicks;
      prev.bots += bucket.bots;
      prev.cost_cents += bucket.click_cost_cents;
      out.set(cid, prev);
    }
  });
  return out;
}

/** Reads archived raw click logs from R2 in descending chronological order (newest days first). */
export async function queryR2ArchivedClickLog(
  env: Env,
  archivedDays: ArchiveDayRow[],
  opts: { from?: number; to?: number; limit: number; offset: number },
): Promise<Array<Pick<ClickLogRow, "id" | "program_id" | "affiliate_id" | "ip" | "user_agent" | "created_at"> & {
  lander_id: string | null;
  offer_id: string | null;
  path_id: string | null;
}>> {
  if (!env.CLICKS_ARCHIVE || archivedDays.length === 0) return [];
  const daysDesc = [...archivedDays].sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : 0));
  const out: Array<Pick<ClickLogRow, "id" | "program_id" | "affiliate_id" | "ip" | "user_agent" | "created_at"> & {
    lander_id: string | null;
    offer_id: string | null;
    path_id: string | null;
  }> = [];
  let skipped = 0;

  for (const row of daysDesc) {
    if (out.length >= opts.limit) break;
    const dayStart = utcDayStartMs(row.day);
    const dayEnd = dayStart + DAY_MS - 1;
    if (opts.from != null && dayEnd < opts.from) continue;
    if (opts.to != null && dayStart > opts.to) continue;

    let rawKeys: string[] = [];
    try {
      const parsed = JSON.parse(row.raw_keys_json);
      if (Array.isArray(parsed)) rawKeys = parsed.filter((x): x is string => typeof x === "string");
    } catch {
      rawKeys = [];
    }
    // Parts are written ascending; read descending for newest-first order.
    for (let i = rawKeys.length - 1; i >= 0 && out.length < opts.limit; i--) {
      const clicks = await readGzipNdjson<ArchivedRawClick>(env.CLICKS_ARCHIVE, rawKeys[i]);
      for (let j = clicks.length - 1; j >= 0 && out.length < opts.limit; j--) {
        const c = clicks[j];
        if (opts.from != null && c.created_at < opts.from) continue;
        if (opts.to != null && c.created_at > opts.to) continue;
        if (skipped < opts.offset) {
          skipped++;
          continue;
        }
        out.push({
          id: c.id,
          program_id: c.program_id,
          affiliate_id: c.affiliate_id,
          ip: c.ip ?? null,
          user_agent: c.user_agent ?? null,
          lander_id: c.lander_id ?? null,
          offer_id: c.offer_id ?? null,
          path_id: c.path_id ?? null,
          created_at: c.created_at,
        });
      }
    }
  }

  return out;
}

/** Looks up a single archived raw click by ID using its UTC day partition (for >90d delayed postbacks). */
export async function lookupR2ArchivedClickById(
  env: Env,
  programId: string,
  clickId: string,
  approxCreatedAtMs: number,
): Promise<ArchivedRawClick | null> {
  if (!env.CLICKS_ARCHIVE) return null;
  const day = utcDayString(approxCreatedAtMs);
  const row = await env.DB.prepare("SELECT raw_keys_json FROM click_archive_days WHERE program_id = ? AND day = ?")
    .bind(programId, day)
    .first<{ raw_keys_json: string }>();
  if (!row) return null;
  let rawKeys: string[] = [];
  try {
    const parsed = JSON.parse(row.raw_keys_json);
    if (Array.isArray(parsed)) rawKeys = parsed.filter((x): x is string => typeof x === "string");
  } catch {
    return null;
  }
  for (const pk of rawKeys) {
    const clicks = await readGzipNdjson<ArchivedRawClick>(env.CLICKS_ARCHIVE, pk);
    const found = clicks.find((c) => c.id === clickId);
    if (found) return found;
  }
  return null;
}

/** Returns earliest archived day start timestamp (ms) for open-ended "all time" report bounds. */
export async function earliestArchivedClickMs(db: D1Database, programIds: string[]): Promise<number | null> {
  if (programIds.length === 0) return null;
  try {
    const row = await db
      .prepare(
        `SELECT MIN(day) AS min_day FROM click_archive_days
         WHERE program_id IN (${programIds.map(() => "?").join(",")})
           AND (pruned_at IS NOT NULL OR source = 'wae')`,
      )
      .bind(...programIds)
      .first<{ min_day: string | null }>();
    return row?.min_day ? utcDayStartMs(row.min_day) : null;
  } catch {
    return null;
  }
}
