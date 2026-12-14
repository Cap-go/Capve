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
 * WAE snapshots add a generation UUID to both paths. Read keys from the published manifest.
 *
 * Invariants:
 * 1. Never prune any D1 click row before its UTC day's rollup + raw NDJSON are written to R2
 *    and verified via `R2.head()`.
 * 2. Never prune converted D1 click rows (`EXISTS (SELECT 1 FROM conversions WHERE click_id = c.id)`)
 *    so all conversion attribution joins remain exact forever.
 * 3. Never double-count: any `(program_id, day)` with `pruned_at IS NOT NULL` (or `source = 'wae'`
 *    outside the hot WAE window) is read exclusively from R2 rollups/raw, and excluded from D1 click scans.
 */

import type { Defer } from "./background";
import { withCostLease } from "./wae-cost-lease";
import type { ClickLogRow, Env } from "../types";
import {
  addBucket,
  clickCostGroupKey,
  clickCostMetadataKey,
  costSlices,
  DEFAULT_HOT_DAYS,
  emptyBucket,
  forEachWaeRawClicksPageForDay,
  hotRetentionDays,
  isWaeReadReady,
  listActiveWaeProgramDays,
  packGeoNet,
  unpackGeoNet,
  packSubs6To10,
  queryWaeMonthlyBillingClicks,
  queryWaeReconciledCostPerClick,
  resolveClickStorageMode,
  type ClickAggregateBucket,
  type WaeClickRecord,
} from "./wae-clicks";

const DAY_MS = 86_400_000;
const WAE_INDEXING_GRACE_MS = 3_600_000;
const RAW_PART_MAX_ROWS = 25_000;
const MAX_ROLLUP_KEYS_PER_DIM = 5_000;
export const R2_READ_CONCURRENCY = 12;
export const R2_RAW_READ_CONCURRENCY = 2;

export type ConcurrencyLimiter = <T>(fn: () => Promise<T>) => Promise<T>;

/**
 * Per-request/per-report concurrency limiter. Always instantiate per call/request rather than
 * at module scope so a failed or canceled Cloudflare Worker request can never leak slots or
 * stall a separate request in the same isolate.
 */
export function createConcurrencyLimiter(limit: number): ConcurrencyLimiter {
  const max = Math.max(1, limit);
  let active = 0;
  const waiters: Array<() => void> = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= max) {
      await new Promise<void>((resolve) => waiters.push(resolve));
    } else {
      active++;
    }
    try {
      return await fn();
    } finally {
      const next = waiters.shift();
      if (next) next();
      else active--;
    }
  };
}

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
  /** Dimensions that hit MAX_ROLLUP_KEYS_PER_DIM; readers automatically fall back to raw NDJSON. */
  overflowDims?: string[];
  /** Optional creative-fallback index: subSlot -> key -> ClickAggregateBucket (clicks where creative_id is null). */
  byCreativeSlot?: Record<string, Record<string, ClickAggregateBucket>>;
};

export type ArchivedRawClick = WaeClickRecord & {
  lp_clicked_at?: number | null;
  lp_weight?: number;
  lp_only?: boolean;
  /** Preserved WAE `_sample_interval` weight when a click observation was burst-sampled (>1). Defaults to 1. */
  sample_weight?: number;
  /** Unresolved portion of a partially priced sampled observation. */
  unknown_cost_weight?: number;
};

function clickSampleWeight(click: ArchivedRawClick): number {
  if (click.lp_only) return 0;
  return typeof click.sample_weight === "number" &&
    Number.isFinite(click.sample_weight) &&
    click.sample_weight > 0
    ? click.sample_weight
    : 1;
}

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
  needs_refresh?: number;
  overflow_dims_json?: string | null;
};

function serializeOverflowDims(rollup: DailyClickRollup): string | null {
  return rollup.overflowDims?.length ? JSON.stringify(rollup.overflowDims) : null;
}

export type StorageState = {
  cutover_at: number | null;
  wae_billing_synced_at: number | null;
  wae_billing_cursor_period?: string | null;
  wae_billing_cursor_account_id?: string | null;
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
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(input);
      controller.close();
    },
  });
  const compressed = source.pipeThrough(
    cs as unknown as ReadableWritablePair<Uint8Array, Uint8Array>,
  );
  return new Uint8Array(await new Response(compressed).arrayBuffer());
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

export async function putGzipJsonIfMatch(
  bucket: R2Bucket,
  key: string,
  data: unknown,
  etag?: string | null,
): Promise<boolean> {
  const bytes = await gzipBytes(new TextEncoder().encode(JSON.stringify(data)));
  const res = await bucket.put(key, bytes, {
    httpMetadata: { contentType: "application/json", contentEncoding: "gzip" },
    onlyIf: etag ? { etagMatches: etag } : { etagDoesNotMatch: "*" },
  });
  return res != null;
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

export async function putGzipNdjsonIfMatch(
  bucket: R2Bucket,
  key: string,
  lines: string[],
  etag?: string,
): Promise<boolean> {
  const bytes = await gzipBytes(new TextEncoder().encode(lines.join("\n")));
  const res = await bucket.put(key, bytes, {
    httpMetadata: { contentType: "application/x-ndjson", contentEncoding: "gzip" },
    ...(etag ? { onlyIf: { etagMatches: etag } } : {}),
  });
  return res != null;
}

export async function readGzipNdjsonWithEtag<T>(
  bucket: R2Bucket,
  key: string,
): Promise<{ items: T[]; etag: string } | null> {
  const obj = await bucket.get(key);
  if (!obj) return null;
  const text = await gunzipText(obj.body);
  const out: T[] = [];
  if (text) {
    for (const line of text.split("\n")) {
      if (!line) continue;
      out.push(JSON.parse(line) as T);
    }
  }
  return { items: out, etag: obj.etag };
}

export async function readGzipNdjson<T>(bucket: R2Bucket, key: string, includeLpOnly = false): Promise<T[]> {
  const res = await readGzipNdjsonWithEtag<T>(bucket, key);
  return res ? (includeLpOnly ? res.items : res.items.filter(r => !(r as ArchivedRawClick).lp_only)) : [];
}

/**
 * Streams a gzipped NDJSON R2 object line-by-line with explicit chunk backpressure so raw
 * archive scans never buffer whole 25k-row files. Pass a per-report `rawLimiter` to cap
 * concurrent raw streams across multi-campaign/multi-day fan-outs without sharing state across
 * Worker requests. Returning `false` from `onItem` stops reading early and cancels the underlying R2 body stream.
 */
export async function forEachGzipNdjson<T>(
  bucket: R2Bucket,
  key: string,
  onItem: (item: T) => boolean | void,
  includeLpOnly = false,
  rawLimiter?: ConcurrencyLimiter,
): Promise<void> {
  const run = async () => {
    const obj = await bucket.get(key);
    if (!obj) return;
    const rawReader = obj.body.getReader();
    const ds = new DecompressionStream("gzip");
    const writer = ds.writable.getWriter();
    const outReader = ds.readable.getReader();
    const decoder = new TextDecoder();
    let stopped = false;
    let pumpError: unknown = null;

    const pump = (async () => {
      try {
        while (!stopped) {
          await writer.ready;
          if (stopped) break;
          const { value, done } = await rawReader.read();
          if (done) {
            await writer.close();
            return;
          }
          if (stopped) break;
          await writer.write(value);
        }
        await writer.abort().catch(() => {});
      } catch (err) {
        if (!stopped) {
          pumpError = err;
          await writer.abort(err).catch(() => {});
        }
      } finally {
        await rawReader.cancel().catch(() => {});
        rawReader.releaseLock();
        writer.releaseLock();
      }
    })();

    let remainder = "";
    const emitLines = (chunk: string) => {
      const buf = remainder ? remainder + chunk : chunk;
      let start = 0;
      let nl = buf.indexOf("\n", start);
      while (nl !== -1) {
        if (nl > start) {
          const item = JSON.parse(buf.slice(start, nl)) as T;
          if (includeLpOnly || !(item as ArchivedRawClick).lp_only) {
            if (onItem(item) === false) {
              stopped = true;
              return;
            }
          }
        }
        start = nl + 1;
        nl = buf.indexOf("\n", start);
      }
      remainder = buf.slice(start);
    };

    try {
      while (!stopped) {
        const { value, done } = await outReader.read();
        if (done) break;
        emitLines(decoder.decode(value, { stream: true }));
      }
      if (!stopped) {
        const tail = decoder.decode();
        if (tail) emitLines(tail);
        if (!stopped && remainder) {
          const item = JSON.parse(remainder) as T;
          if (includeLpOnly || !(item as ArchivedRawClick).lp_only) {
            onItem(item);
          }
        }
      }
      if (pumpError) throw pumpError;
    } catch (err) {
      stopped = true;
      throw err;
    } finally {
      if (stopped) {
        await outReader.cancel().catch(() => {});
      }
      outReader.releaseLock();
      await pump;
    }
  };
  await (rawLimiter ? rawLimiter(run) : run());
}

export async function mapConcurrent<T, R>(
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
      .prepare(
        `SELECT cutover_at, wae_billing_synced_at, wae_billing_cursor_period, wae_billing_cursor_account_id
         FROM click_storage_state WHERE id = 1`,
      )
      .first<StorageState>();
    return (
      row ?? {
        cutover_at: null,
        wae_billing_synced_at: null,
        wae_billing_cursor_period: null,
        wae_billing_cursor_account_id: null,
      }
    );
  } catch (error) {
    if (!/no such table: (?:main\.)?click_storage_state/i.test(String(error))) throw error;
    // Table not yet created on older test schemas that don't run migration 0048.
    return {
      cutover_at: null,
      wae_billing_synced_at: null,
      wae_billing_cursor_period: null,
      wae_billing_cursor_account_id: null,
    };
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

const dimKeyCounts = new WeakMap<object, number>();

function markRollupOverflow(rollup: DailyClickRollup, dim: string): void {
  if (!rollup.overflowDims) rollup.overflowDims = [dim];
  else if (!rollup.overflowDims.includes(dim)) rollup.overflowDims.push(dim);
}

function addToDimMap(
  map: Record<string, ClickAggregateBucket>,
  key: string,
  delta: ClickAggregateBucket,
  maxKeys = MAX_ROLLUP_KEYS_PER_DIM,
): boolean {
  const existing = Object.prototype.hasOwnProperty.call(map, key) ? map[key] : undefined;
  if (existing) {
    addBucket(existing, delta);
    return false;
  }
  let count = dimKeyCounts.get(map);
  if (count === undefined) {
    count = Object.keys(map).length;
    dimKeyCounts.set(map, count);
  }
  if (count >= maxKeys) return true;
  Object.defineProperty(map, key, {
    value: { ...delta },
    enumerable: true,
    writable: true,
    configurable: true,
  });
  dimKeyCounts.set(map, count + 1);
  return false;
}

function addClickToRollup(
  rollup: DailyClickRollup,
  click: ArchivedRawClick,
  maxKeysPerDim = MAX_ROLLUP_KEYS_PER_DIM,
): void {
  const w = clickSampleWeight(click);
  const isBot = click.is_bot ? 1 : 0;
  const isUnique = click.is_unique === false ? 0 : 1;
  const isLp = isBot === 0 && click.lp_clicked_at != null ? 1 : 0;
  const hasKnownCost =
    typeof click.cost_cents === "number" && Number.isFinite(click.cost_cents) && click.cost_cents >= 0;
  const cost = isBot === 0 && hasKnownCost ? click.cost_cents! : 0;
  const unknownWeight = isBot ? 0 : click.unknown_cost_weight ?? (hasKnownCost ? 0 : w);

  const delta: ClickAggregateBucket = {
    clicks: w,
    unique_clicks: isUnique * w,
    bots: isBot * w,
    lp_clicks: isLp * (click.lp_weight ?? w),
    click_cost_cents: cost * w,
    ...(unknownWeight > 0 ? { unknown_costs: unknownWeight } : {}),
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
    const dimMap =
      (Object.prototype.hasOwnProperty.call(rollup.byDim, dim) ? rollup.byDim[dim] : undefined) ??
      (rollup.byDim[dim] = Object.create(null) as Record<string, ClickAggregateBucket>);
    if (addToDimMap(dimMap, dimValues[dim], delta, maxKeysPerDim)) {
      markRollupOverflow(rollup, dim);
    }
  }
}

export function createEmptyRollup(programId: string, day: string, source: "d1" | "wae"): DailyClickRollup {
  return {
    version: 1,
    program_id: programId,
    day,
    source,
    total: emptyBucket(),
    byHour: Object.create(null) as Record<string, ClickAggregateBucket>,
    byDim: Object.create(null) as Record<string, Record<string, ClickAggregateBucket>>,
  };
}

// References are monotonic. Even an interrupted export has observed a real click.
async function indexArchiveRefs(db: D1Database, programId: string, lines: string[]) {
  const refs = new Set<string>();
  for (const line of lines) {
    const c = JSON.parse(line) as ArchivedRawClick;
    if (c.offer_id) refs.add(JSON.stringify(["offer", c.offer_id]));
    if (c.lander_id) refs.add(JSON.stringify(["lander", c.lander_id]));
    if (c.creative_id) refs.add(JSON.stringify(["creative", c.creative_id]));
  }
  if (refs.size) await db.prepare(`INSERT OR IGNORE INTO archived_click_refs(program_id, kind, entity_id)
    SELECT ?, json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?)`)
    .bind(programId, "[" + [...refs].join(",") + "]").run();
}

async function indexLegacyPart(db: D1Database, programId: string, key: string, lines: string[]) {
  await indexArchiveRefs(db, programId, lines);
  const ids = lines.map(line => (JSON.parse(line) as ArchivedRawClick).id)
    .filter(id => !id.startsWith("clk_w_"));
  if (!ids.length) return;
  await db.prepare(
    `INSERT OR REPLACE INTO legacy_click_parts (click_id, program_id, part_key)
     SELECT value, ?, ? FROM json_each(?)`,
  ).bind(programId, key, JSON.stringify(ids)).run();
}

export function d1ArchiveAfterDays(env: Env): number {
  const hot = hotRetentionDays(env);
  const str = env.D1_ARCHIVE_AFTER_DAYS?.trim();
  if (!str) return hot;
  const raw = Number(str);
  if (!Number.isFinite(raw) || raw < 0) return hot;
  return Math.min(hot, Math.floor(raw));
}

export function d1PruneAfterDays(env: Env): number {
  const hot = hotRetentionDays(env);
  const str = env.D1_PRUNE_AFTER_DAYS?.trim();
  if (!str) return hot;
  const raw = Number(str);
  if (!Number.isFinite(raw) || raw < 0) return hot;
  return Math.max(d1ArchiveAfterDays(env), Math.min(hot, Math.floor(raw)));
}

/**
 * Archives completed UTC days in D1 `clicks` older than `D1_ARCHIVE_AFTER_DAYS` (default `hotDays`)
 * to R2 (both daily rollup and lossless gzipped raw NDJSON), verifying R2 persistence before recording
 * `click_archive_days`. Never deletes any D1 rows itself (see `pruneArchivedD1Clicks`, which enforces
 * `D1_PRUNE_AFTER_DAYS` for `source = 'd1'` and `CLICK_HOT_DAYS` for `source = 'wae'`).
 */
export async function archiveD1ClicksToR2(
  env: Env,
  opts: { now?: number; hotDays?: number; maxDaysPerRun?: number; maxPagesPerRun?: number; pageSize?: number; maxKeysPerDim?: number } = {},
): Promise<{ archivedDays: number; archivedClicks: number }> {
  if (!env.CLICKS_ARCHIVE) return { archivedDays: 0, archivedClicks: 0 };
  const now = opts.now ?? Date.now();
  const archiveAfterDays = opts.hotDays ?? d1ArchiveAfterDays(env);
  const maxDays = opts.maxDaysPerRun ?? 14;
  // Never archive an active D1 UTC day; cutoff is start of UTC day `archiveAfterDays` ago.
  // When `archiveAfterDays === 0` in full WAE mode and cutover is at least 1 minute in the past,
  // also archive the frozen pre-cutover D1 slice on the cutover day itself so D1 can drain to 0
  // analytics clicks without waiting for the next UTC midnight.
  const cutoffDay = utcDayString(now - archiveAfterDays * DAY_MS);
  const cutover = resolveClickStorageMode(env) === "wae" ? (await getClickStorageState(env.DB)).cutover_at : null;
  const cutoverDay = cutover != null ? utcDayString(cutover) : null;
  const allowCutoverDayD1 =
    archiveAfterDays === 0 &&
    cutover != null &&
    cutoverDay != null &&
    cutover > utcDayStartMs(cutoverDay) &&
    now >= cutover + 60_000 &&
    utcDayStartMs(cutoffDay) >= utcDayStartMs(cutoverDay);
  const cutoffMs = allowCutoverDayD1
    ? utcDayStartMs(cutoverDay) + DAY_MS
    : Math.min(utcDayStartMs(cutoffDay), cutover == null ? Infinity : utcDayStartMs(cutoverDay!));

  // Find distinct (program_id, UTC day) pairs in D1 older than cutoff that are not yet archived.
  const candidates = await env.DB.prepare(
    `SELECT p.user_id, c.program_id, c.day
     FROM d1_click_days c JOIN programs p ON p.id = c.program_id
     LEFT JOIN click_archive_days a ON a.program_id = c.program_id AND a.day = c.day
     WHERE c.day < ? AND a.day IS NULL
     ORDER BY c.last_attempt, c.day ASC
     LIMIT ?`,
  )
    .bind(utcDayString(cutoffMs), maxDays)
    .all<{ user_id: string; program_id: string; day: string }>();

  await env.DB.prepare("DELETE FROM click_archive_guards WHERE expires_at <= ?").bind(Date.now()).run();
  let archivedDays = 0;
  let archivedClicks = 0;
  const budget = { pages: opts.maxPagesPerRun ?? 40, pageSize: Math.max(1, Math.min(2000, opts.pageSize ?? 2000)) };

  for (const { user_id: accountId, program_id: programId, day } of candidates.results) {
    if (budget.pages <= 0) break;
    const archiveStartedAt = Date.now();
    const startMs = utcDayStartMs(day);
    // On the cutover day, only [dayStart, cutover_at) is frozen; post-cutover fallback inserts
    // remain owned by D1 until `archiveWaeDaysToR2` seals the full day after midnight.
    const isCutoverPreSlice = allowCutoverDayD1 && cutover != null && day === cutoverDay;
    const endMs = isCutoverPreSlice ? cutover : startMs + DAY_MS;
    if (endMs <= startMs) continue;
    const token = crypto.randomUUID();
    const guard = await env.DB.prepare(
      `INSERT INTO click_archive_guards (token, account_id, program_id, from_ms, to_ms, kind, expires_at)
       SELECT ?, ?, ?, ?, ?, 'archive', ?
       WHERE NOT EXISTS (SELECT 1 FROM click_archive_guards
         WHERE account_id = ? AND (program_id IS NULL OR program_id = ?) AND from_ms < ? AND to_ms >= ?)
       AND NOT EXISTS (SELECT 1 FROM click_archive_days WHERE program_id = ? AND day = ?)
       RETURNING token`,
    ).bind(token, accountId, programId, startMs, endMs - 1, archiveStartedAt + 16 * 60_000,
      accountId, programId, endMs, startMs, programId, day).first();
    if (!guard) continue;
    try {
      const exportToken = await env.DB.prepare(
        `UPDATE d1_click_days SET last_attempt = ?, export_token = COALESCE(export_token, ?)
         WHERE program_id = ? AND day = ? RETURNING export_token`,
      ).bind(archiveStartedAt, token, programId, day).first<string>("export_token");
      if (!exportToken) continue;
      const totalClicks = await archiveGuardedDay(env, env.CLICKS_ARCHIVE, programId, day,
        startMs, endMs, token, now, exportToken, budget, opts.maxKeysPerDim);
      if (totalClicks != null) {
        archivedDays++;
        archivedClicks += totalClicks;
      }
    } catch (error) {
      console.error("[archive] D1 export failed", programId, day, error);
    } finally {
      try {
        await env.DB.prepare("DELETE FROM click_archive_guards WHERE token = ?").bind(token).run();
      } catch (error) {
        // The lease expires independently of the committed archive.
        console.error("[archive] guard cleanup failed", error);
      }
    }
  }
  return { archivedDays, archivedClicks };
}

async function archiveGuardedDay(
  env: Env, bucket: R2Bucket, programId: string, day: string, startMs: number, endMs: number,
  token: string, now: number, exportToken: string,
  budget: { pages: number; pageSize: number }, maxKeysPerDim?: number,
): Promise<number | null> {
  const progressKey = `progress/d1/${programId}/${day}.json.gz`;
  const saved = await getGzipJson<{
    exportToken: string; cursorCreatedAt: number; cursorId: string;
    rawKeys: string[]; rollup: DailyClickRollup;
  }>(bucket, progressKey);
  const progress = saved?.exportToken === exportToken ? saved : null;
  const rollup = progress?.rollup ?? createEmptyRollup(programId, day, "d1");
  const rawKeys = progress?.rawKeys ?? [];
  let partLines: string[] = [];
  let partIndex = rawKeys.length;
  let totalClicks = rollup.total.clicks;
  let realClicks = totalClicks - rollup.total.bots;
  let cursorCreatedAt = progress?.cursorCreatedAt ?? -1;
  let cursorId = progress?.cursorId ?? "";
  const PAGE = budget.pageSize;
  let complete = false;
  while (budget.pages > 0) {
    budget.pages--;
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
         AND (created_at, id) > (?, ?)
       ORDER BY created_at ASC, id ASC
       LIMIT ?`,
    )
      .bind(programId, Math.max(startMs, cursorCreatedAt), endMs, cursorCreatedAt, cursorId, PAGE)
      .all<Record<string, unknown>>();

    if (rows.results.length === 0) { complete = true; break; }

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
      addClickToRollup(rollup, click, maxKeysPerDim ?? MAX_ROLLUP_KEYS_PER_DIM);
      partLines.push(JSON.stringify(click));
      totalClicks++;
      if (!click.is_bot) realClicks++;
      if (partLines.length >= RAW_PART_MAX_ROWS) {
        const partKey = rawPartKeyFor(programId, day, partIndex++);
        await putGzipNdjson(bucket, partKey, partLines);
        await indexLegacyPart(env.DB, programId, partKey, partLines);
        rawKeys.push(partKey);
        partLines = [];
      }
      cursorCreatedAt = click.created_at;
      cursorId = click.id;
    }

    if (rows.results.length < PAGE) { complete = true; break; }
  }

  if (partLines.length > 0) {
    const partKey = rawPartKeyFor(programId, day, partIndex++);
    await putGzipNdjson(bucket, partKey, partLines);
    await indexLegacyPart(env.DB, programId, partKey, partLines);
    rawKeys.push(partKey);
  }

  if (!complete) {
    await putGzipJson(bucket, progressKey, { exportToken, cursorCreatedAt, cursorId, rawKeys, rollup });
    return null;
  }

  const rKey = rollupKeyFor(programId, day);
  await putGzipJson(bucket, rKey, rollup);

  // Verify every R2 object exists before marking the day durably archived.
  const verifiedRollup = await bucket.head(rKey);
  if (!verifiedRollup) return null;
  let allPartsOk = true;
  for (const pk of rawKeys) {
    if (!(await bucket.head(pk))) {
      allPartsOk = false;
      break;
    }
  }
  if (!allPartsOk) {
    await bucket.delete(progressKey);
    return null;
  }

  // Both checks must be atomic with publication. A racing writer either dirties this
  // snapshot first or sees the published R2 day when it plans its update.
  // Mark `d1_click_days.last_attempt = -2` atomically with publication to prove this
  // day was archived under intact-tracking (distinguishing it from legacy pre-change
  // archives whose pruning history is unknown, which have `last_attempt >= 0`).
  const [published] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO click_archive_days
         (program_id, day, source, clicks_count, real_clicks_count, rollup_key, raw_keys_json, archived_at, pruned_at, needs_refresh, overflow_dims_json)
       SELECT ?, ?, 'd1', ?, ?, ?, ?, ?, NULL, 0, ?
       WHERE EXISTS (SELECT 1 FROM click_archive_guards WHERE token = ? AND dirty = 0 AND expires_at > ?)
         AND EXISTS (SELECT 1 FROM d1_click_days WHERE program_id = ? AND day = ? AND export_token = ?)
       ON CONFLICT (program_id, day) DO NOTHING`,
    ).bind(programId, day, totalClicks, realClicks, rKey, JSON.stringify(rawKeys), now,
      serializeOverflowDims(rollup), token, Date.now(), programId, day, exportToken),
    env.DB.prepare(
      `UPDATE d1_click_days SET last_attempt = -2
       WHERE program_id = ? AND day = ? AND last_attempt >= 0 AND export_token = ?
         AND EXISTS (
           SELECT 1 FROM click_archive_days
           WHERE program_id = ? AND day = ? AND source = 'd1' AND rollup_key = ?
             AND archived_at = ? AND pruned_at IS NULL
         )`,
    ).bind(programId, day, exportToken, programId, day, rKey, now),
  ]);
  const inserted = published!.meta.changes;
  if (inserted && saved) await bucket.delete(progressKey).catch(error => console.error("[archive] progress cleanup failed", error));
  return inserted ? totalClicks : null;
}

/**
 * Prunes non-converted raw clicks from D1 `clicks` ONLY for UTC days that already have a
 * verified R2 archive (`click_archive_days.archived_at IS NOT NULL`) and are older than
 * `D1_PRUNE_AFTER_DAYS` (for `source = 'd1'`, defaults to `hotDays`) or `hotDays` (for `source = 'wae'`).
 * Converted clicks stay in D1 forever so conversion attribution joins never break.
 */
export async function pruneArchivedD1Clicks(
  env: Env,
  opts: {
    now?: number;
    hotDays?: number;
    batchSize?: number;
    maxBatches?: number;
    /** Optional grace window after `archived_at` so in-flight D1 report scans finish before deletion. */
    pruneGraceMs?: number;
  } = {},
): Promise<{ prunedClicks: number; finalizedDays: number }> {
  if (!env.CLICKS_ARCHIVE) return { prunedClicks: 0, finalizedDays: 0 };
  const now = opts.now ?? Date.now();
  const hotDays = opts.hotDays ?? hotRetentionDays(env);
  const d1PruneDays = opts.hotDays ?? d1PruneAfterDays(env);
  const batchSize = opts.batchSize ?? 1_000;
  const maxBatches = opts.maxBatches ?? 50;
  const pruneGraceMs = Math.max(0, opts.pruneGraceMs ?? 0);
  const d1CutoffDay = utcDayString(now - d1PruneDays * DAY_MS);
  const waeCutoffDay = utcDayString(now - hotDays * DAY_MS);
  const maxArchivedAt = now - pruneGraceMs;
  const cutover = d1PruneDays === 0 && resolveClickStorageMode(env) === "wae"
    ? (await getClickStorageState(env.DB)).cutover_at
    : null;
  const cutoverDay = cutover != null && now >= cutover + 60_000 && cutover > utcDayStartMs(utcDayString(cutover))
    ? utcDayString(cutover)
    : null;
  const effectiveD1CutoffDay =
    cutoverDay != null && utcDayStartMs(d1CutoffDay) >= utcDayStartMs(cutoverDay)
      ? utcDayString(utcDayStartMs(cutoverDay) + DAY_MS)
      : d1CutoffDay;

  const pending = await env.DB.prepare(
    `SELECT program_id, day, source, rollup_key, raw_keys_json FROM click_archive_days
     WHERE pruned_at IS NULL AND needs_refresh = 0
       AND ((source = 'd1' AND day < ?) OR (source = 'wae' AND day < ?))
       AND archived_at <= ?
     ORDER BY day ASC LIMIT 20`,
  )
    .bind(effectiveD1CutoffDay, waeCutoffDay, maxArchivedAt)
    .all<{ program_id: string; day: string; source: "d1" | "wae"; rollup_key: string; raw_keys_json: string }>();

  let prunedClicks = 0;
  let finalizedDays = 0;
  let batchesUsed = 0;

  for (const row of pending.results) {
    if (batchesUsed >= maxBatches) break;
    // Double-check R2 rollup AND every recorded raw part are still present before pruning D1 rows.
    if (!(await env.CLICKS_ARCHIVE.head(row.rollup_key))) continue;
    let rawKeys: string[] = [];
    let rawKeysValid = true;
    try {
      const parsed = JSON.parse(row.raw_keys_json);
      if (Array.isArray(parsed)) {
        rawKeys = parsed.filter((k): k is string => typeof k === "string" && k.length > 0);
      } else {
        rawKeysValid = false;
      }
    } catch {
      rawKeysValid = false;
    }
    if (!rawKeysValid) continue;
    let allRawPartsPresent = true;
    for (const pk of rawKeys) {
      if (!(await env.CLICKS_ARCHIVE.head(pk))) {
        allRawPartsPresent = false;
        break;
      }
    }
    if (!allRawPartsPresent) continue;

    const startMs = utcDayStartMs(row.day);
    // On the cutover day, a `source = 'd1'` archive covers strictly [dayStart, cutover_at);
    // never delete post-cutover fallback clicks before `archiveWaeDaysToR2` captures them.
    const endMs =
      row.source === "d1" && cutover != null && cutoverDay != null && row.day === cutoverDay
        ? cutover
        : startMs + DAY_MS;
    let dayDone = false;

    while (batchesUsed < maxBatches) {
      batchesUsed++;
      // A spend edit or LP visit can invalidate the day during the R2 checks.
      // Atomically mark `d1_click_days.last_attempt = -1` alongside the first deletion
      // (untouched by triggers) so read planners have durable proof that D1 pruning has
      // started even if `pruned_at` stays NULL after a partial prune and `CLICK_HOT_DAYS` increases.
      const [, res] = await env.DB.batch([
        env.DB.prepare(
          `UPDATE d1_click_days SET last_attempt = -1
           WHERE program_id = ? AND day = ? AND last_attempt != -1
             AND EXISTS (
               SELECT 1 FROM click_archive_days WHERE program_id = ? AND day = ?
                 AND rollup_key = ? AND needs_refresh = 0 AND pruned_at IS NULL
             )`,
        ).bind(row.program_id, row.day, row.program_id, row.day, row.rollup_key),
        env.DB.prepare(
          `DELETE FROM clicks WHERE id IN (
             SELECT c.id FROM clicks c
             WHERE c.program_id = ?
               AND c.created_at >= ? AND c.created_at < ?
               AND substr(c.id, 1, 9) != 'clk_test_'
               AND substr(c.id, 1, 6) != 'clk_w_'
               AND COALESCE(c.user_agent, '') != 'Capve Funnel Test'
               AND NOT EXISTS (SELECT 1 FROM conversions cv WHERE cv.click_id = c.id)
             LIMIT ?
           ) AND EXISTS (
             SELECT 1 FROM click_archive_days WHERE program_id = ? AND day = ?
               AND rollup_key = ? AND needs_refresh = 0 AND pruned_at IS NULL
           )`,
        ).bind(row.program_id, startMs, endMs, batchSize, row.program_id, row.day, row.rollup_key),
      ]);
      const deleted = res!.meta?.changes ?? 0;
      prunedClicks += deleted;
      if (deleted < batchSize) {
        dayDone = true;
        break;
      }
    }

    if (dayDone) {
      const finalized = await env.DB.prepare(
        `UPDATE click_archive_days SET pruned_at = ? WHERE program_id = ? AND day = ?
          AND rollup_key = ? AND needs_refresh = 0 AND pruned_at IS NULL`,
      )
        .bind(now, row.program_id, row.day, row.rollup_key)
        .run();
      finalizedDays += finalized.meta.changes;
    }
  }

  return { prunedClicks, finalizedDays };
}

/**
 * Maps one D1 `clicks` row into an `ArchivedRawClick`.
 */
function d1RowToArchivedClick(r: Record<string, unknown>): ArchivedRawClick {
  return {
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
    is_unique: Number(r.is_unique ?? 1) !== 0,
    is_bot: Number(r.is_bot ?? 0) !== 0,
    lp_clicked_at: r.lp_clicked_at != null ? Number(r.lp_clicked_at) : null,
    created_at: Number(r.created_at),
  };
}

/**
 * Streams D1-owned clicks for `(programId, [startMs, endExclusiveMs))` into the
 * provided rollup and NDJSON writer callbacks, used when WAE cutover happens mid-day.
 */
async function collectD1ClicksForSlice(
  db: D1Database,
  programId: string,
  startMs: number,
  endExclusiveMs: number,
  onClick: (click: ArchivedRawClick) => Promise<void>,
): Promise<number> {
  if (endExclusiveMs <= startMs) return 0;
  let count = 0;
  let cursorCreatedAt = -1;
  let cursorId = "";
  const PAGE = 2_000;

  while (true) {
    const rows = await db
      .prepare(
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
      .bind(programId, startMs, endExclusiveMs, cursorCreatedAt, cursorCreatedAt, cursorId, PAGE)
      .all<Record<string, unknown>>();

    if (rows.results.length === 0) break;
    for (const r of rows.results) {
      const click = d1RowToArchivedClick(r);
      await onClick(click);
      count++;
      cursorCreatedAt = click.created_at;
      cursorId = click.id;
    }
    if (rows.results.length < PAGE) break;
  }
  return count;
}

/**
 * Snapshots completed UTC days from Workers Analytics Engine into R2 (both daily rollups AND
 * compressed raw NDJSON click logs) before WAE's 90-day retention expires, draining any backlog
 * oldest-day-first across the full retained WAE window and merging pre-cutover D1 clicks on the
 * cutover day so historical reports and raw logs stay 100% lossless forever.
 */
export async function archiveWaeDaysToR2(
  env: Env,
  opts: {
    now?: number;
    lookbackDays?: number;
    maxPairsPerRun?: number;
    maxProgramsPerRun?: number;
    rawPageSize?: number;
    maxRawPages?: number;
    maxKeysPerDim?: number;
  } = {},
): Promise<{ archivedDays: number; failedDays: number }> {
  if (!env.CLICKS_ARCHIVE || !isWaeReadReady(env)) return { archivedDays: 0, failedDays: 0 };
  const mode = resolveClickStorageMode(env);
  if (mode !== "wae") return { archivedDays: 0, failedDays: 0 };

  const now = opts.now ?? Date.now();
  // Up to 25 snapshots can be replaced per run. Drain twice that many
  // generations in small pages so a backlog shrinks without loading all manifests.
  let expiry = -1;
  let cursor = "";
  for (let page = 0; page < 10; page++) {
    const expired = await env.DB.prepare(
      `SELECT rollup_key, raw_keys_json, expires_at FROM wae_generation_cleanup g
       WHERE (expires_at, rollup_key) > (?, ?) AND expires_at <= ?
         AND NOT EXISTS (SELECT 1 FROM click_archive_days a WHERE a.rollup_key = g.rollup_key)
       ORDER BY expires_at, rollup_key LIMIT 5`,
    ).bind(expiry, cursor, now).all<{ rollup_key: string; raw_keys_json: string; expires_at: number }>();
    if (!expired.results.length) break;
    const removed: string[] = [];
    const failed: string[] = [];
    for (const old of expired.results) {
      expiry = old.expires_at;
      cursor = old.rollup_key;
      try {
        const keys = [old.rollup_key, ...JSON.parse(old.raw_keys_json) as string[]];
        for (let i = 0; i < keys.length; i += 1000) await env.CLICKS_ARCHIVE.delete(keys.slice(i, i + 1000));
        removed.push(old.rollup_key);
      } catch {
        failed.push(old.rollup_key);
        console.warn("[archive] Retaining failed generation cleanup for retry", old.rollup_key);
      }
    }
    if (removed.length) {
      const ids = JSON.stringify(removed);
      try {
        await env.DB.batch([
          env.DB.prepare("DELETE FROM wae_staged_locators WHERE generation IN (SELECT value FROM json_each(?))").bind(ids),
          env.DB.prepare("DELETE FROM wae_generation_cleanup WHERE rollup_key IN (SELECT value FROM json_each(?))").bind(ids),
        ]);
      } catch {
        failed.push(...removed);
        console.warn("[archive] Retaining generation cleanup records for retry");
      }
    }
    if (failed.length) {
      // Move persistent failures behind other expired generations.
      await env.DB.prepare("UPDATE wae_generation_cleanup SET expires_at = ? WHERE rollup_key IN (SELECT value FROM json_each(?))")
        .bind(now + 3_600_000, JSON.stringify(failed)).run()
        .catch(() => console.warn("[archive] Unable to defer failed cleanup"));
    }
    if (expired.results.length < 5) break;
  }
  const state = await getClickStorageState(env.DB);
  // Never archive hybrid history from WAE before cutover_at is persisted.
  if (state.cutover_at == null) return { archivedDays: 0, failedDays: 0 };
  const hotDays = opts.lookbackDays ?? DEFAULT_HOT_DAYS;
  // Let the last hour of writes become SQL-visible before sealing a UTC day.
  const endDay = utcDayString(now - WAE_INDEXING_GRACE_MS);
  const endMs = utcDayStartMs(endDay);
  // Scan the entire retained completed-day WAE window (oldest first) so no backlog is ever dropped.
  const retentionFloorMs = utcDayStartMs(earliestSnapshotDay(now, hotDays));
  const windowStartMs = Math.max(state.cutover_at, retentionFloorMs);
  if (windowStartMs >= endMs) return { archivedDays: 0, failedDays: 0 };

  const maxPairs = opts.maxPairsPerRun ?? opts.maxProgramsPerRun ?? 25;

  // 1. Ask WAE directly which (program_id, UTC day) partitions actually have traffic.
  // A tokenless LP can be the only visible event in the cutover second.
  // Discover that whole second, then enforce exact click bounds in the export.
  const activePairs = await listActiveWaeProgramDays(env, Math.floor(windowStartMs / 1000) * 1000, endMs);
  // A later spend refresh may still see a sampled-out LP event. Retain
  // confirmed visits through the entire window in which a day can be rebuilt.
  await env.DB.prepare(`DELETE FROM pending_lp_repairs WHERE snapshot_day < ?
    AND EXISTS (SELECT 1 FROM click_archive_days a WHERE a.program_id = pending_lp_repairs.program_id
      AND a.day = pending_lp_repairs.snapshot_day AND a.source = 'wae' AND a.needs_refresh = 0)`)
    .bind(utcDayString(now - DEFAULT_HOT_DAYS * DAY_MS)).run();
  // An outage can leave an entire day in D1 without any visible WAE event.
  const fallback = await env.DB.prepare(
    `SELECT program_id, day FROM d1_click_days WHERE day >= ?1 AND day < ?2
     UNION SELECT program_id, snapshot_day FROM pending_lp_repairs WHERE snapshot_day >= ?1 AND snapshot_day < ?2
     UNION SELECT program_id, day FROM click_archive_days WHERE source = 'wae'
       AND needs_refresh = 1 AND day >= ?1 AND day < ?2`,
  ).bind(utcDayString(windowStartMs), endDay).all<{ program_id: string; day: string }>();
  const seen = new Set(activePairs.map(p => p.program_id + "|" + p.day));
  for (const pair of fallback.results) {
    const key = pair.program_id + "|" + pair.day;
    if (!seen.has(key)) activePairs.push(pair);
    seen.add(key);
  }
  activePairs.sort((a, b) => a.day.localeCompare(b.day));
  if (activePairs.length === 0) return { archivedDays: 0, failedDays: 0 };

  // 2. Exclude partitions already durably archived as 'wae' unless flagged `needs_refresh = 1`.
  //    A cutover split day pre-archived as 'd1' still needs its unified 'wae' snapshot once complete.
  const windowStartDay = utcDayString(windowStartMs);
  const existingRes = await env.DB.prepare(
    `SELECT program_id, day, source, COALESCE(needs_refresh, 0) AS needs_refresh
     FROM click_archive_days WHERE day >= ? AND day < ?`,
  )
    .bind(windowStartDay, endDay)
    .all<{ program_id: string; day: string; source: string; needs_refresh: number }>();
  const existingSet = new Set(
    existingRes.results
      .filter((r) => r.source === "wae" && Number(r.needs_refresh ?? 0) === 0)
      .map((r) => `${r.program_id}|${r.day}`),
  );

  // Rotate incomplete snapshots behind untouched days, even after a full batch of failures.
  const attempts = await env.DB.prepare(
    "SELECT program_id, day, last_attempt FROM wae_snapshot_versions WHERE day >= ? AND day < ?",
  ).bind(windowStartDay, endDay).all<{ program_id: string; day: string; last_attempt: number }>();
  const last = new Map(attempts.results.map(r => [r.program_id + "|" + r.day, r.last_attempt]));
  const pending = activePairs
    .filter((p) => !existingSet.has(`${p.program_id}|${p.day}`))
    .sort((a, b) => (last.get(a.program_id + "|" + a.day) ?? 0) - (last.get(b.program_id + "|" + b.day) ?? 0))
    .slice(0, maxPairs);

  let archivedDays = 0;
  const bucket = env.CLICKS_ARCHIVE;
  const archivePair = async (programId: string, day: string) => {
    const dayStart = utcDayStartMs(day);
    const dayEndExclusive = dayStart + DAY_MS;
    // On a mid-day cutover, WAE covers [cutover_at, dayEnd] while D1 holds [dayStart, cutover_at).
    const isCutoverSplitDay =
      state.cutover_at != null && state.cutover_at > dayStart && state.cutover_at < dayEndExclusive;
    const waeStartMs = isCutoverSplitDay ? state.cutover_at! : dayStart;

    const snapshot = await env.DB.prepare(
      `INSERT INTO wae_snapshot_versions (program_id, day, last_attempt) VALUES (?, ?, ?)
       ON CONFLICT(program_id, day) DO UPDATE SET last_attempt = excluded.last_attempt RETURNING version`,
    ).bind(programId, day, Date.now()).first<{ version: number }>();
    if (!snapshot) return;
    // Recheck after capturing the version so a visit between discovery and
    // export is either merged here or invalidates the publication below.
    const hasLateVisits = !!await env.DB.prepare(
      "SELECT 1 FROM pending_lp_repairs WHERE snapshot_day = ? AND program_id = ? LIMIT 1",
    ).bind(day, programId).first();
    const generation = crypto.randomUUID();
    const rKey = `rollups/v1/${programId}/${day}/${generation}.json.gz`;
    // Register before uploading so interrupted generations are recoverable by the sweeper.
    await env.DB.prepare("INSERT INTO wae_generation_cleanup VALUES (?, '[]', ?)")
      .bind(rKey, now + DAY_MS).run();
    const rollup = createEmptyRollup(programId, day, "wae");
    const rawKeys: string[] = [];
    let partLines: string[] = [];
    let partIndex = 0;

    const flushPart = async () => {
      if (partLines.length === 0) return;
      const key = `raw/v1/${programId}/${day}/${generation}/part-${partIndex++}.ndjson.gz`;
      rawKeys.push(key);
      await env.DB.prepare("UPDATE wae_generation_cleanup SET raw_keys_json = ? WHERE rollup_key = ?")
        .bind(JSON.stringify(rawKeys), rKey).run();
      await putGzipNdjson(bucket, key, partLines);
      await indexArchiveRefs(env.DB, programId, partLines);
      const ids = partLines.map(line => (JSON.parse(line) as ArchivedRawClick).id)
        .filter(id => !id.startsWith("clk_w_"));
      if (ids.length) {
        await env.DB.prepare(`INSERT INTO wae_staged_locators (generation, click_id, part_key)
          SELECT ?, value, ? FROM json_each(?)`).bind(rKey, key, JSON.stringify(ids)).run();
      }
      partLines = [];
    };

    const appendRawClick = async (click: ArchivedRawClick) => {
      partLines.push(JSON.stringify(click));
      if (partLines.length >= RAW_PART_MAX_ROWS) {
        await flushPart();
      }
    };

    // Ordinary IDs belong to D1 before cutover and during fallback. Their mirrors
    // use a separate WAE index, so this slice is disjoint from the export below.
    // Each generation starts with D1 rows in (created_at, id) order. Merge
    // the previous prefix with the live cursor, including partially pruned days.
    const previous = await env.DB.prepare(
      `SELECT source, raw_keys_json, pruned_at FROM click_archive_days
       WHERE program_id = ? AND day = ? AND (source = 'wae' OR (source = 'd1' AND ? = 1))`,
    ).bind(programId, day, isCutoverSplitDay ? 1 : 0).first<{ source: string; raw_keys_json: string; pruned_at: number | null }>();
    async function* previousD1() {
      for (const key of JSON.parse(previous?.raw_keys_json ?? "[]") as string[]) {
        const part = await readGzipNdjsonWithEtag<ArchivedRawClick>(bucket, key);
        if (!part) throw new Error("Missing previous snapshot part " + key);
        for (const row of part.items) {
          if (row.id.startsWith("clk_w_") || row.lp_only) return;
          yield row;
        }
      }
    }
    const prior = previousD1();
    let old = (await prior.next()).value;
    let d1Count = 0;
    let newLiveD1Count = 0;
    const emit = async (row: ArchivedRawClick) => {
      addClickToRollup(rollup, row, opts.maxKeysPerDim ?? MAX_ROLLUP_KEYS_PER_DIM);
      await appendRawClick(row);
      d1Count++;
    };
    await collectD1ClicksForSlice(env.DB, programId, dayStart, dayEndExclusive, async click => {
      while (old && (old.created_at < click.created_at ||
        (old.created_at === click.created_at && old.id < click.id))) {
        await emit(old);
        old = (await prior.next()).value;
      }
      if (old && old.id === click.id) {
        click.lp_clicked_at ??= old.lp_clicked_at;
        old = (await prior.next()).value;
      } else {
        newLiveD1Count++;
      }
      await emit(click);
    });
    while (old) {
      await emit(old);
      old = (await prior.next()).value;
    }

    // B. Stream post-cutover WAE raw clicks for this day into compressed NDJSON parts.
    //    If this day received retroactive `cost_adj` datapoints, reconcile each raw human click's
    //    `cost_cents` to its group's adjusted per-click cost so raw-fallback reports match rollups.
    //    If pagination stops early (truncated), DO NOT finalize the archive watermark.
    let totalExported = 0;
    const exportSlice = async (
      from: number, to: number, reconciledCosts: Awaited<ReturnType<typeof queryWaeReconciledCostPerClick>>,
    ) => forEachWaeRawClicksPageForDay(
      env, programId, from, to + 1,
      async (pageClicks) => {
        for (const c of pageClicks) {
          if (c.lp_only) {
            addClickToRollup(rollup, c, opts.maxKeysPerDim);
            await appendRawClick(c);
            continue;
          }
          let effectiveCostCents = c.cost_cents ?? null;
          let unknownWeight = 0;
          if (reconciledCosts && !c.is_bot) {
            const groupKey = clickCostGroupKey({
              created_at: c.created_at,
              affiliate_id: c.affiliate_id,
              offer_id: c.offer_id,
              lander_id: c.lander_id,
              path_id: c.path_id,
              traffic_source_id: c.traffic_source_id,
              creative_id: c.creative_id,
              country: c.country,
              device_type: c.device_type,
              os: c.os,
              browser: c.browser,
              sub1: c.sub1,
              sub2: c.sub2,
              sub3: c.sub3,
              sub4: c.sub4,
              sub5: c.sub5,
              packed_subs: packSubs6To10(c),
              packed_geo: packGeoNet(c),
              asn: c.asn,
              is_unique: c.is_unique,
            });
            const key = clickCostMetadataKey(groupKey, c);
            const rate = reconciledCosts.byGroup.get(key);
            if (rate != null && effectiveCostCents != null) {
              effectiveCostCents = rate;
            } else if (rate != null) {
              // Only consume the number of unknown
              // clicks actually resolved by the adjustment, leaving later ones null.
              const weight = c.sample_weight ?? 1;
              const remaining = reconciledCosts.resolvedUnknown.get(key) ?? 0;
              const covered = Math.min(weight, remaining);
              if (covered > 0) {
                effectiveCostCents = rate * covered / weight;
                unknownWeight = weight - covered;
                reconciledCosts.resolvedUnknown.set(key, remaining - covered);
              }
            }
          }
          const archivedClick: ArchivedRawClick = {
            id: c.id,
            program_id: c.program_id,
            affiliate_id: c.affiliate_id,
            ip: c.ip ?? null,
            user_agent: c.user_agent ?? null,
            path_id: c.path_id ?? null,
            lander_id: c.lander_id ?? null,
            offer_id: c.offer_id ?? null,
            creative_id: c.creative_id ?? null,
            traffic_source_id: c.traffic_source_id ?? null,
            country: c.country ?? null,
            continent: c.continent ?? null,
            region: c.region ?? null,
            city: c.city ?? null,
            device_type: c.device_type ?? null,
            os: c.os ?? null,
            browser: c.browser ?? null,
            isp: c.isp ?? null,
            asn: c.asn ?? null,
            language: c.language ?? null,
            connection: c.connection ?? null,
            referrer_domain: c.referrer_domain ?? null,
            external_id: c.external_id ?? null,
            sub1: c.sub1 ?? null,
            sub2: c.sub2 ?? null,
            sub3: c.sub3 ?? null,
            sub4: c.sub4 ?? null,
            sub5: c.sub5 ?? null,
            sub6: c.sub6 ?? null,
            sub7: c.sub7 ?? null,
            sub8: c.sub8 ?? null,
            sub9: c.sub9 ?? null,
            sub10: c.sub10 ?? null,
            cost_cents: effectiveCostCents,
            ...(unknownWeight > 0 ? { unknown_cost_weight: unknownWeight } : {}),
            cpa_cost_cents: c.cpa_cost_cents ?? null,
            is_unique: c.is_unique,
            is_bot: c.is_bot,
            lp_clicked_at: c.lp_clicked_at ?? null,
            lp_weight: c.lp_weight,
            created_at: c.created_at,
            ...(c.sample_weight != null && c.sample_weight > 1
              ? { sample_weight: c.sample_weight }
              : {}),
          };
          // Build the daily rollup from the exact same reconciled click stream as raw NDJSON
          // so raw parts and rollups can never publish mixed spend from an intervening cost update.
          addClickToRollup(rollup, archivedClick, opts.maxKeysPerDim ?? MAX_ROLLUP_KEYS_PER_DIM);
          await appendRawClick(archivedClick);
        }
      },
      { pageSize: opts.rawPageSize, maxPages: opts.maxRawPages, lateVisitDay: hasLateVisits ? day : undefined },
    );
    for await (const slice of costSlices(waeStartMs, dayEndExclusive - 1,
      (from, to) => queryWaeReconciledCostPerClick(env, programId, from, to + 1))) {
      const raw = await exportSlice(slice.from, slice.to, slice.value);
      if (raw.truncated) return;
      totalExported += raw.totalExported;
    }
    await flushPart();

    if (d1Count === 0 && totalExported === 0 && !rollup.total.lp_clicks) {
      return;
    }

    await putGzipJson(bucket, rKey, rollup);

    // Verify rollup AND every raw NDJSON part persisted in R2 before recording the watermark.
    for (const key of [rKey, ...rawKeys]) {
      if (!(await bucket.head(key))) throw new Error("Missing snapshot object " + key);
    }

    // Switch the manifest and its legacy locators in one transaction. Retire the
    // previous generation after a grace period for readers holding its manifest.
    const upgradeD1Cutover = isCutoverSplitDay ? 1 : 0;
    const nextPrunedAt =
      d1Count === 0
        ? now
        : previous?.pruned_at != null && newLiveD1Count === 0
          ? previous.pruned_at
          : null;
    const [, published] = await env.DB.batch([
      env.DB.prepare(`INSERT OR IGNORE INTO wae_generation_cleanup
        SELECT rollup_key, raw_keys_json, ? FROM click_archive_days
        WHERE program_id = ? AND day = ?
          AND ((source = 'wae' AND needs_refresh = 1) OR (source = 'd1' AND ? = 1))
          AND (SELECT version FROM wae_snapshot_versions WHERE program_id = ? AND day = ?) = ?`)
        .bind(now + DAY_MS, programId, day, upgradeD1Cutover, programId, day, snapshot.version),
      env.DB.prepare(`INSERT INTO click_archive_days
        (program_id, day, source, clicks_count, real_clicks_count, rollup_key, raw_keys_json, archived_at, pruned_at, needs_refresh, overflow_dims_json)
        SELECT ?, ?, 'wae', ?, ?, ?, ?, ?, ?, 0, ? FROM wae_snapshot_versions
        WHERE program_id = ? AND day = ? AND version = ?
        ON CONFLICT (program_id, day) DO UPDATE SET
          source = 'wae',
          clicks_count = excluded.clicks_count, real_clicks_count = excluded.real_clicks_count,
          rollup_key = excluded.rollup_key, raw_keys_json = excluded.raw_keys_json,
          archived_at = excluded.archived_at, pruned_at = excluded.pruned_at, needs_refresh = 0,
          overflow_dims_json = excluded.overflow_dims_json
        WHERE (click_archive_days.source = 'wae' AND click_archive_days.needs_refresh = 1)
           OR (click_archive_days.source = 'd1' AND ? = 1)`)
        .bind(programId, day, rollup.total.clicks, Math.max(0, rollup.total.clicks - rollup.total.bots),
          rKey, JSON.stringify(rawKeys), now, nextPrunedAt, serializeOverflowDims(rollup),
          programId, day, snapshot.version, upgradeD1Cutover),
      env.DB.prepare(`INSERT OR REPLACE INTO legacy_click_parts (click_id, program_id, part_key)
        SELECT click_id, ?, part_key FROM wae_staged_locators WHERE generation = ?
          AND EXISTS (SELECT 1 FROM click_archive_days WHERE program_id = ? AND day = ? AND rollup_key = ?)`)
        .bind(programId, rKey, programId, day, rKey),
      env.DB.prepare("DELETE FROM wae_staged_locators WHERE generation = ?").bind(rKey),
      env.DB.prepare(`DELETE FROM wae_generation_cleanup WHERE rollup_key = ?
        AND EXISTS (SELECT 1 FROM click_archive_days WHERE program_id = ? AND day = ? AND rollup_key = ?)`)
        .bind(rKey, programId, day, rKey),
    ]);
    if (published!.meta.changes) archivedDays++;
  };
  let failedDays = 0;
  for (const { program_id, day } of pending) {
    try {
      await archivePair(program_id, day);
    } catch (error) {
      failedDays++;
      console.error("[archive] WAE snapshot failed", program_id, day, error);
    }
  }
  return { archivedDays, failedDays };
}

/**
 * Syncs UTC month billable real-click counts from WAE into D1 `billing_usage`.
 * Runs periodically (1 write per active account per 15 min instead of 1 D1 trigger write per click).
 * Reconciles the prior UTC month after month rollover if `wae_billing_synced_at` predates the
 * current month start, and bounds D1 queries via `opts.maxQueries` so cron budgets stay safe.
 */
export async function syncWaeBillingUsage(
  env: Env,
  now = Date.now(),
  opts: { maxQueries?: number } = {},
): Promise<{ accountsUpdated: number; queriesUsed: number }> {
  if (resolveClickStorageMode(env) !== "wae") return { accountsUpdated: 0, queriesUsed: 0 };
  const maxQueries = opts.maxQueries ?? Number.POSITIVE_INFINITY;
  if (maxQueries < 2) return { accountsUpdated: 0, queriesUsed: 0 };

  let queriesUsed = 1;
  const state = await getClickStorageState(env.DB);
  const currentPeriod = new Date(now).toISOString().slice(0, 7);
  const currentMonthStartMs = Date.parse(`${currentPeriod}-01T00:00:00.000Z`);

  const periodsToSync: Array<{ period: string; monthStartMs: number; nextMonthStartMs: number }> = [];
  // Keep reconciling the previous month until a full pass starts after the
  // indexing grace period, including accounts processed before 01:00 UTC.
  const closeAfter = currentMonthStartMs + WAE_INDEXING_GRACE_MS;
  if (state.wae_billing_synced_at == null || state.wae_billing_synced_at < closeAfter) {
    const prevDate = new Date(currentMonthStartMs);
    prevDate.setUTCMonth(prevDate.getUTCMonth() - 1);
    const prevStartMs = prevDate.getTime();
    const prevPeriod = prevDate.toISOString().slice(0, 7);
    if (state.cutover_at == null || state.cutover_at < currentMonthStartMs) {
      periodsToSync.push({
        period: prevPeriod,
        monthStartMs: prevStartMs,
        nextMonthStartMs: currentMonthStartMs,
      });
    }
  }
  const nextMonth = new Date(currentMonthStartMs);
  nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1);
  periodsToSync.push({
    period: currentPeriod,
    monthStartMs: currentMonthStartMs,
    nextMonthStartMs: nextMonth.getTime(),
  });

  let accountsUpdated = 0;
  let allCompleted = true;
  // Reserve 1 query for persisting either the continuation cursor or the completion watermark.
  const workQueryLimit = Number.isFinite(maxQueries) ? maxQueries - 1 : Number.POSITIVE_INFINITY;
  let cursorPeriod = state.wae_billing_cursor_period ?? null;
  let cursorAccountId = state.wae_billing_cursor_account_id ?? null;
  let nextCursorPeriod: string | null = null;
  let nextCursorAccountId: string | null = null;

  // A provisional pass can span the cutoff while working within the D1 budget.
  if (cursorPeriod?.startsWith("early:")) {
    if (now >= closeAfter) {
      cursorPeriod = null;
      cursorAccountId = null;
    } else {
      cursorPeriod = cursorPeriod.slice(6);
    }
  }
  // Closing a month is a new pass, independent of any unfinished live-month scan.
  if (cursorPeriod?.startsWith("closed:")) {
    cursorPeriod = cursorPeriod.slice(7);
  } else if (cursorPeriod && cursorPeriod < currentPeriod) {
    cursorPeriod = null;
    cursorAccountId = null;
  }

  for (let pIdx = 0; pIdx < periodsToSync.length; pIdx++) {
    const { period, monthStartMs, nextMonthStartMs } = periodsToSync[pIdx]!;
    if (cursorPeriod && period < cursorPeriod) continue;

    const queryFrom =
      state.cutover_at && state.cutover_at > monthStartMs ? state.cutover_at : monthStartMs;
    if (queryFrom >= nextMonthStartMs) continue;

    const waeByProgram = await queryWaeMonthlyBillingClicks(env, queryFrom, nextMonthStartMs);
    if (waeByProgram.size === 0) {
      if (cursorPeriod === period) {
        cursorPeriod = null;
        cursorAccountId = null;
      }
      continue;
    }

    // A single JSON bind avoids spending the entire cron budget mapping large campaigns.
    if (queriesUsed >= workQueryLimit) {
      nextCursorPeriod = period;
      nextCursorAccountId = cursorPeriod === period ? (cursorAccountId ?? "") : "";
      allCompleted = false;
      break;
    }
    queriesUsed++;
    const mapped = await env.DB.prepare(
      `SELECT p.user_id, SUM(j.value) AS clicks
       FROM json_each(?) j JOIN programs p ON p.id = j.key GROUP BY p.user_id`,
    ).bind(JSON.stringify(Object.fromEntries(waeByProgram))).all<{ user_id: string; clicks: number }>();
    const accountWaeTotals = new Map(mapped.results.map(row => [row.user_id, Number(row.clicks)]));

    const sortedAccountIds = [...accountWaeTotals.keys()].sort();
    let lastSyncedAccountId = cursorPeriod === period ? (cursorAccountId ?? "") : "";

    for (const accountId of sortedAccountIds) {
      if (cursorPeriod === period && cursorAccountId && accountId <= cursorAccountId) continue;
      if (queriesUsed + 1 > workQueryLimit) {
        nextCursorPeriod = period;
        nextCursorAccountId = lastSyncedAccountId;
        allCompleted = false;
        break;
      }
      const waeClicks = accountWaeTotals.get(accountId) ?? 0;
      // The D1 trigger preserves both pre-cutover and fallback usage across pruning.
      queriesUsed++;
      await env.DB.prepare(
        `INSERT INTO billing_usage (account_id, period, clicks)
         VALUES (?, ?, ? + COALESCE((SELECT clicks FROM d1_billing_subtotals
           WHERE account_id = ? AND period = ?), 0))
         ON CONFLICT (account_id, period) DO UPDATE SET clicks = excluded.clicks`,
      ).bind(accountId, period, waeClicks, accountId, period).run();
      accountsUpdated++;
      lastSyncedAccountId = accountId;
    }
    if (!allCompleted) break;

    // Finished this period cleanly; advance cursor past it if another period remains.
    cursorPeriod = null;
    cursorAccountId = null;
    if (pIdx + 1 < periodsToSync.length) {
      nextCursorPeriod = periodsToSync[pIdx + 1]!.period;
      nextCursorAccountId = "";
    }
  }

  if (allCompleted && queriesUsed < maxQueries) {
    queriesUsed++;
    await env.DB.prepare(
      `UPDATE click_storage_state
       SET wae_billing_synced_at = ?, wae_billing_cursor_period = NULL, wae_billing_cursor_account_id = NULL
       WHERE id = 1`,
    )
      .bind(now)
      .run();
  } else if (!allCompleted && nextCursorPeriod !== null && queriesUsed < maxQueries) {
    queriesUsed++;
    const resume = nextCursorPeriod < currentPeriod ? "closed:" + nextCursorPeriod : nextCursorPeriod;
    await env.DB.prepare(
      `UPDATE click_storage_state
       SET wae_billing_cursor_period = ?, wae_billing_cursor_account_id = ?
       WHERE id = 1`,
    )
      .bind(now < closeAfter ? "early:" + resume : resume, nextCursorAccountId)
      .run();
  }

  return { accountsUpdated, queriesUsed };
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
  rawLimiter?: ConcurrencyLimiter,
): Promise<Map<string | null, ClickAggregateBucket>> {
  const out = new Map<string | null, ClickAggregateBucket>();
  if (!env.CLICKS_ARCHIVE || archivedDays.length === 0) return out;
  const limiter = rawLimiter ?? createConcurrencyLimiter(R2_RAW_READ_CONCURRENCY);

  const extraDims = thenBy?.length ? thenBy : [];
  const allDims = [dimension, ...extraDims];
  const isMultiDim = extraDims.length > 0;
  const isTimeDim = !isMultiDim && ["date", "hour", "weekday", "week", "month"].includes(dimension);
  const fractionalTzOffset = isTimeDim && Math.trunc(tzOffsetMinutes) % 60 !== 0;
  const rawOnlyDim = isMultiDim || ["ip", "ip_range", "user_agent", "external_id"].includes(dimension);
  const rollupDim = dimension === "network" ? "offer" : dimension;
  const canUseRollup =
    !rawOnlyDim &&
    !fractionalTzOffset &&
    (dimension === "campaign" || isTimeDim || ROLLUP_DIM_SET.has(rollupDim));

  await mapConcurrent(
    archivedDays,
    canUseRollup ? R2_READ_CONCURRENCY : R2_RAW_READ_CONCURRENCY,
    async (row) => {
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

      // If this high-cardinality dimension hit MAX_ROLLUP_KEYS_PER_DIM, fall through to raw NDJSON.
      if (!(rollup.overflowDims?.includes(rollupDim) && rawKeys.length > 0)) {
        const dimMap = rollup.byDim[rollupDim] ?? {};
        for (const [rawKey, bucket] of Object.entries(dimMap)) {
          const key = rawKey === "" ? null : rawKey;
          const b = out.get(key) ?? emptyBucket();
          addBucket(b, bucket);
          out.set(key, b);
        }
        return;
      }
    }

    // Raw fallback path: stream compressed NDJSON parts line-by-line (O(1) memory) for raw-only dims or exact sub-day boundaries.
    for (const partKey of rawKeys) {
      await forEachGzipNdjson<ArchivedRawClick>(
        env.CLICKS_ARCHIVE!,
        partKey,
        (click) => {
          if (fromMs != null && click.created_at < fromMs) return;
          if (toMs != null && click.created_at > toMs) return;
          const key = isMultiDim
            ? JSON.stringify(allDims.map((d) => rawClickDimKey(click, d, tzOffsetMinutes)))
            : rawClickDimKey(click, dimension, tzOffsetMinutes);
          const w = clickSampleWeight(click);
          const isBot = click.is_bot ? 1 : 0;
          const hasKnownCost =
            typeof click.cost_cents === "number" && Number.isFinite(click.cost_cents) && click.cost_cents >= 0;
          const unknownWeight = isBot ? 0 : click.unknown_cost_weight ?? (hasKnownCost ? 0 : w);
          const b = out.get(key) ?? emptyBucket();
          addBucket(b, {
            clicks: w,
            unique_clicks: (click.is_unique === false ? 0 : 1) * w,
            bots: isBot * w,
            lp_clicks: (isBot === 0 && click.lp_clicked_at != null ? 1 : 0) * (click.lp_weight ?? w),
            click_cost_cents: (isBot === 0 && hasKnownCost ? click.cost_cents! : 0) * w,
            ...(unknownWeight > 0 ? { unknown_costs: unknownWeight } : {}),
          });
          out.set(key, b);
        },
        true,
        limiter,
      );
    }
  });

  return out;
}

/** Queries archived R2 daily rollups for per-affiliate all-time totals (used by getProgramStats). */
export async function queryR2ArchivedAffiliateTotals(
  env: Env,
  archivedDays: ArchiveDayRow[],
  rawLimiter?: ConcurrencyLimiter,
): Promise<Map<string, { clicks: number; bots: number }>> {
  const out = new Map<string, { clicks: number; bots: number }>();
  if (!env.CLICKS_ARCHIVE || archivedDays.length === 0) return out;
  const limiter = rawLimiter ?? createConcurrencyLimiter(R2_RAW_READ_CONCURRENCY);
  await mapConcurrent(archivedDays, R2_READ_CONCURRENCY, async (row) => {
    const rollup = await getGzipJson<DailyClickRollup>(env.CLICKS_ARCHIVE!, row.rollup_key);
    if (rollup && !rollup.overflowDims?.includes("affiliate")) {
      for (const [affId, bucket] of Object.entries(rollup.byDim.affiliate ?? {})) {
        if (!affId) continue;
        const prev = out.get(affId) ?? { clicks: 0, bots: 0 };
        prev.clicks += bucket.clicks;
        prev.bots += bucket.bots;
        out.set(affId, prev);
      }
      return;
    }
    let rawKeys: string[] = [];
    try {
      const parsed = JSON.parse(row.raw_keys_json);
      if (Array.isArray(parsed)) rawKeys = parsed.filter((x): x is string => typeof x === "string");
    } catch {
      rawKeys = [];
    }
    for (const pk of rawKeys) {
      await forEachGzipNdjson<ArchivedRawClick>(env.CLICKS_ARCHIVE!, pk, (c) => {
        if (!c.affiliate_id) return;
        const w = clickSampleWeight(c);
        const prev = out.get(c.affiliate_id) ?? { clicks: 0, bots: 0 };
        prev.clicks += w;
        prev.bots += c.is_bot ? w : 0;
        out.set(c.affiliate_id, prev);
      }, false, limiter);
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
  rawLimiter?: ConcurrencyLimiter,
): Promise<Map<string, number>> {
  const grouped = await queryR2ArchivedGroupedClicks(env, archivedDays, "date", fromMs, toMs, tzOffsetMinutes, undefined, rawLimiter);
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
  rawLimiter?: ConcurrencyLimiter,
): Promise<Map<string, { clicks: number; bots: number; cost_cents: number }>> {
  const out = new Map<string, { clicks: number; bots: number; cost_cents: number }>();
  if (!env.CLICKS_ARCHIVE || archivedDays.length === 0) return out;
  const limiter = rawLimiter ?? createConcurrencyLimiter(R2_RAW_READ_CONCURRENCY);
  await mapConcurrent(
    archivedDays,
    creativeSubSlot ? R2_RAW_READ_CONCURRENCY : R2_READ_CONCURRENCY,
    async (row) => {
      const dayStart = utcDayStartMs(row.day);
      const dayEnd = dayStart + DAY_MS - 1;
      if (dayEnd < fromMs || dayStart > toMs) return;
      const isPartialDay = fromMs > dayStart || toMs < dayEnd;
      const rawKeys: string[] = (() => {
        try {
          const parsed = JSON.parse(row.raw_keys_json);
          return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
        } catch {
          return [];
        }
      })();

      const rollup =
        !creativeSubSlot && !isPartialDay
          ? await getGzipJson<DailyClickRollup>(env.CLICKS_ARCHIVE!, row.rollup_key)
          : null;
      const rollupOverflowed = Boolean(rollup?.overflowDims?.includes("creative_id"));

      if (rollup && !rollupOverflowed) {
        for (const [cid, bucket] of Object.entries(rollup.byDim.creative_id ?? {})) {
          const prev = out.get(cid) ?? { clicks: 0, bots: 0, cost_cents: 0 };
          prev.clicks += bucket.clicks;
          prev.bots += bucket.bots;
          prev.cost_cents += bucket.click_cost_cents;
          out.set(cid, prev);
        }
        return;
      }

      if (rawKeys.length > 0) {
        for (const pk of rawKeys) {
          await forEachGzipNdjson<ArchivedRawClick>(env.CLICKS_ARCHIVE!, pk, (c) => {
            if (c.created_at < fromMs || c.created_at > toMs) return;
            const explicit = (c.creative_id ?? "").trim();
            const fallback = creativeSubSlot
              ? String((c as Record<string, unknown>)[creativeSubSlot] ?? "").trim()
              : "";
            const key = explicit || fallback;
            const w = clickSampleWeight(c);
            const prev = out.get(key) ?? { clicks: 0, bots: 0, cost_cents: 0 };
            prev.clicks += w;
            prev.bots += c.is_bot ? w : 0;
            prev.cost_cents += (!c.is_bot && typeof c.cost_cents === "number" ? c.cost_cents : 0) * w;
            out.set(key, prev);
          }, false, limiter);
        }
        return;
      }

      const fallbackRollup = rollup ?? (await getGzipJson<DailyClickRollup>(env.CLICKS_ARCHIVE!, row.rollup_key));
      if (!fallbackRollup) return;
      for (const [cid, bucket] of Object.entries(fallbackRollup.byDim.creative_id ?? {})) {
        const prev = out.get(cid) ?? { clicks: 0, bots: 0, cost_cents: 0 };
        prev.clicks += bucket.clicks;
        prev.bots += bucket.bots;
        prev.cost_cents += bucket.click_cost_cents;
        out.set(cid, prev);
      }
    },
  );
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
    let found: ArchivedRawClick | null = null;
    await forEachGzipNdjson<ArchivedRawClick>(env.CLICKS_ARCHIVE, pk, (c) => {
      if (c.id === clickId) {
        found = c;
        return false;
      }
    });
    if (found) return found;
  }
  return null;
}

/**
 * Restores a legacy (non-signed `clk_...`) click from verified R2 raw NDJSON archives when a
 * delayed conversion postback or legacy `/lp/:clickId` request arrives after its D1 row was
 * pruned (including while D1 pruning of that day is still in progress and `pruned_at` is NULL).
 * Bounded by `maxDays` and `maxParts` so mistyped/bogus legacy IDs cannot scan an unbounded
 * archive, and resilient to individual R2 part read errors so a transient failure on one part
 * does not discard a match found in another part.
 */
export async function lookupArchivedLegacyClickById(
  env: Env,
  clickId: string,
  programId?: string,
  opts: { pageSize?: number; maxParts?: number; maxDays?: number } = {},
): Promise<ArchivedRawClick | null> {
  if (!env.CLICKS_ARCHIVE) return null;
  const locator = await env.DB.prepare(
    "SELECT program_id, part_key FROM legacy_click_parts WHERE click_id = ?",
  ).bind(clickId).first<{ program_id: string; part_key: string }>();
  if (locator) {
    if (programId && locator.program_id !== programId) return null;
    let found: ArchivedRawClick | null = null;
    await forEachGzipNdjson<ArchivedRawClick>(env.CLICKS_ARCHIVE, locator.part_key, (row) => {
      if (row.id === clickId && row.program_id === locator.program_id) {
        found = row;
        return false;
      }
    });
    return found;
  }
  // Compatibility scan for partitions written before the locator was introduced.
  const maxDays = Math.max(1, opts.maxDays ?? 60);
  const maxParts = Math.max(1, opts.maxParts ?? 48);
  const pageSize = Math.max(1, Math.min(opts.pageSize ?? 60, maxDays));
  let cursorDay: string | null = null;
  let cursorProgramId: string | null = null;
  let scannedDays = 0;
  let scannedParts = 0;

  while (scannedDays < maxDays && scannedParts < maxParts) {
    let rows: Array<{ program_id: string; day: string; raw_keys_json: string }>;
    try {
      const conds = ["raw_keys_json != '[]'"];
      const binds: unknown[] = [];
      if (programId) {
        conds.push("program_id = ?");
        binds.push(programId);
      }
      if (cursorDay !== null && cursorProgramId !== null) {
        conds.push("(day < ? OR (day = ? AND program_id > ?))");
        binds.push(cursorDay, cursorDay, cursorProgramId);
      }
      const limit = Math.min(pageSize, maxDays - scannedDays);
      binds.push(limit);
      const res = await env.DB.prepare(
        `SELECT program_id, day, raw_keys_json FROM click_archive_days
         WHERE ${conds.join(" AND ")}
         ORDER BY day DESC, program_id ASC
         LIMIT ?`,
      )
        .bind(...binds)
        .all<{ program_id: string; day: string; raw_keys_json: string }>();
      rows = res.results ?? [];
    } catch {
      return null;
    }
    if (rows.length === 0) return null;
    scannedDays += rows.length;

    const partKeys: string[] = [];
    for (const row of rows) {
      if (scannedParts + partKeys.length >= maxParts) break;
      try {
        const parsed = JSON.parse(row.raw_keys_json);
        if (Array.isArray(parsed)) {
          for (const k of parsed) {
            if (typeof k === "string" && k) {
              partKeys.push(k);
              if (scannedParts + partKeys.length >= maxParts) break;
            }
          }
        }
      } catch {
        // skip malformed metadata
      }
    }

    if (partKeys.length > 0) {
      scannedParts += partKeys.length;
      let match: ArchivedRawClick | null = null;
      let cursor = 0;
      const workerCount = Math.min(R2_RAW_READ_CONCURRENCY, partKeys.length);
      await Promise.all(
        Array.from({ length: workerCount }, async () => {
          while (!match && cursor < partKeys.length) {
            const key = partKeys[cursor++]!;
            try {
              await forEachGzipNdjson<ArchivedRawClick>(env.CLICKS_ARCHIVE!, key, (c) => {
                if (match) return false;
                if (c.id === clickId) {
                  match = c;
                  return false;
                }
              });
            } catch {
              // Ignore single-part read failure so other parts can still resolve the click.
            }
          }
        }),
      );
      if (match) return match;
    }

    if (rows.length < pageSize) return null;
    const last = rows[rows.length - 1]!;
    cursorDay = last.day;
    cursorProgramId = last.program_id;
  }
  return null;
}

/** Include these statements in the same D1 batch as the fallback spend edits. */
export function fallbackSpendInvalidations(
  db: D1Database,
  slices: { pid: string; from: number; to: number }[],
  now: number,
): D1PreparedStatement[] {
  // A snapshot can publish after planning but before this batch. Cover the
  // same days whether publication is still in flight or has just finished.
  const oldest = earliestSnapshotDay(now);
  const ranges = slices.filter(s => utcDayString(s.to) >= oldest)
    .map(s => [s.pid, utcDayString(s.from), utcDayString(s.to)]);
  const statements: D1PreparedStatement[] = [];
  for (let i = 0; i < ranges.length; i += 80) {
    const chunk = JSON.stringify(ranges.slice(i, i + 80));
    const affected = `SELECT json_extract(value, '$[0]') AS pid,
      json_extract(value, '$[1]') AS start_day, json_extract(value, '$[2]') AS end_day FROM json_each(?)`;
    statements.push(
      db.prepare(`UPDATE wae_snapshot_versions SET version = version + 1
        FROM (${affected}) WHERE program_id = pid AND day BETWEEN start_day AND end_day AND day >= ?`)
        .bind(chunk, oldest),
      db.prepare(`UPDATE click_archive_days SET needs_refresh = 1
        FROM (${affected}) WHERE program_id = pid AND day BETWEEN start_day AND end_day AND day >= ? AND source = 'wae'`)
        .bind(chunk, oldest),
    );
  }
  return statements;
}

/**
 * Rebuilds a campaign-day's rollup from the latest committed R2 raw parts and publishes it
 * using optimistic concurrency control (rollup ETag CAS + post-publish raw part ETag validation).
 * Prevents concurrent mutations targeting different raw parts of the same campaign-day from
 * publishing a rollup built from stale copies of untouched parts or clobbering a newer rollup.
 */
async function rebuildAndPublishRollupCas(
  bucket: R2Bucket,
  row: ArchiveDayRow,
  partKeys: string[],
  maxKeysPerDim = MAX_ROLLUP_KEYS_PER_DIM,
): Promise<void> {
  const MAX_ROLLUP_RETRIES = 6;
  for (let attempt = 0; attempt < MAX_ROLLUP_RETRIES; attempt++) {
    const existingRollup = await bucket.head(row.rollup_key);
    const rollupEtag = existingRollup?.etag ?? null;

    const rollup = createEmptyRollup(row.program_id, row.day, row.source);
    const observedPartEtags: Array<{ key: string; etag: string }> = [];
    for (const key of partKeys) {
      const partObj = await readGzipNdjsonWithEtag<ArchivedRawClick>(bucket, key);
      if (!partObj) {
        throw new Error(`Archived raw part missing during rollup rebuild: ${key}`);
      }
      observedPartEtags.push({ key, etag: partObj.etag });
      for (const click of partObj.items) {
        addClickToRollup(rollup, click, maxKeysPerDim);
      }
    }

    const published = await putGzipJsonIfMatch(bucket, row.rollup_key, rollup, rollupEtag);
    if (!published) continue;

    let rawChanged = false;
    for (const { key, etag } of observedPartEtags) {
      const head = await bucket.head(key);
      if (!head || head.etag !== etag) {
        rawChanged = true;
        break;
      }
    }
    if (!rawChanged) return;
  }
  throw new Error(
    `Failed to publish consistent rollup ${row.rollup_key} after ${MAX_ROLLUP_RETRIES} retries`,
  );
}

/** Keep failed LP publication retryable independently of browser deduplication. */
export async function repairLateLp(
  env: Env, programId: string, at: number, now: number, id: string, repeat: boolean,
  attribution?: Omit<WaeClickRecord, "id" | "program_id" | "created_at"> & { packed_geo?: string | null },
  defer?: Defer,
) {
  if (!env.CLICKS_ARCHIVE || at <= 0 || utcDayString(at) >= utcDayString(now)) return;
  let visitedAt = now;
  if (repeat) {
    const pending = await env.DB.prepare("SELECT visited_at FROM pending_lp_repairs WHERE click_id = ? AND snapshot_day IS NULL")
      .bind(id).first<number>("visited_at");
    if (pending == null) return;
    visitedAt = pending;
  } else {
    await env.DB.prepare(`INSERT OR IGNORE INTO pending_lp_repairs
      (click_id, program_id, created_at, visited_at, retry_at, attribution) VALUES (?, ?, ?, ?, ?, ?)`)
      .bind(id, programId, at, now, now + 60_000, attribution && id.startsWith("clk_w_")
        ? JSON.stringify({
            ...attribution,
            ...(attribution.packed_geo ? unpackGeoNet(attribution.packed_geo) : {}),
            is_unique: attribution.is_unique !== false,
            is_bot: !!attribution.is_bot,
          })
        : null).run();
  }
  const repair = finishLateLpRepair(env, programId, at, now, id, visitedAt);
  if (defer) defer(repair);
  else await repair;
}

async function finishLateLpRepair(env: Env, programId: string, at: number, now: number, id: string, visitedAt: number) {
  // The final 23:55 UTC run can be discovering or publishing a day on
  // either side of midnight. Anchor both bounds to that day's expiry.
  const day = utcDayString(at);
  const expiresAt = utcDayStartMs(day) + DEFAULT_HOT_DAYS * DAY_MS;
  const retryAt = expiresAt + WAE_INDEXING_GRACE_MS;
  if (now >= expiresAt - WAE_INDEXING_GRACE_MS && now < retryAt) {
    const deferred = await env.DB.prepare(`UPDATE pending_lp_repairs SET retry_at = ?
      WHERE click_id = ? AND NOT EXISTS (
        SELECT 1 FROM click_archive_days WHERE program_id = ? AND day = ?
          AND (source = 'd1' OR needs_refresh = 0)
      )`).bind(retryAt, id, programId, day).run();
    if (deferred.meta.changes) return;
  }
  const handled = await invalidateArchivedDayForLateLp(env.DB, programId, at, env, now, id, visitedAt);
  if (!handled) {
    await env.DB.prepare("DELETE FROM pending_lp_repairs WHERE click_id = ? AND snapshot_day IS NULL").bind(id).run();
  }
}

function earliestSnapshotDay(now: number, days = DEFAULT_HOT_DAYS) {
  return utcDayString(now - Math.max(1, days - 1) * DAY_MS);
}

// A final snapshot may still publish during the grace period after midnight.
export function firstRefreshableWaeDay(now: number) {
  return earliestSnapshotDay(now - WAE_INDEXING_GRACE_MS);
}

// Only live WAE intervals need this guard. Published days are edited directly in R2.
export function overlapsFinalSnapshot(from: number, to: number, now: number) {
  const first = firstRefreshableWaeDay(now);
  return first !== earliestSnapshotDay(now + WAE_INDEXING_GRACE_MS)
    && from < utcDayStartMs(first) + DAY_MS && to >= utcDayStartMs(first);
}

// After WAE retention expires, rebuilding from SQL would drop signed rows.
// Repair one published day per run using its existing parts and live D1 edits.
export async function recoverExpiredFallbackDay(env: Env, now: number) {
  if (!env.CLICKS_ARCHIVE || resolveClickStorageMode(env) !== "wae") return;
  const candidate = await env.DB.prepare(`SELECT a.program_id, a.day, p.user_id FROM click_archive_days a
    JOIN programs p ON p.id = a.program_id
    LEFT JOIN wae_snapshot_versions v ON v.program_id = a.program_id AND v.day = a.day
    WHERE a.source = 'wae' AND a.needs_refresh = 1 AND a.pruned_at IS NULL AND a.day < ?
      AND NOT EXISTS (SELECT 1 FROM pending_lp_repairs r WHERE r.program_id = a.program_id AND r.snapshot_day = a.day)
      AND NOT EXISTS (SELECT 1 FROM wae_cost_leases l WHERE l.account_id = p.user_id AND l.expires_at > ?)
    ORDER BY COALESCE(v.last_attempt, 0), a.day LIMIT 1`)
    .bind(firstRefreshableWaeDay(now), now).first<{ program_id: string; day: string; user_id: string }>();
  if (!candidate) return;
  await withCostLease(env.DB, candidate.user_id, async () => {
    // Recheck after acquiring the lease in case another run finished first.
    const row = await env.DB.prepare(`SELECT * FROM click_archive_days WHERE program_id = ? AND day = ?
      AND source = 'wae' AND needs_refresh = 1 AND pruned_at IS NULL`)
      .bind(candidate.program_id, candidate.day).first<ArchiveDayRow>();
    if (row) await repairExpiredParts(env.DB, env.CLICKS_ARCHIVE!, row, now);
  }, true);
}

async function repairExpiredParts(db: D1Database, bucket: R2Bucket, row: ArchiveDayRow, now: number) {
  const { program_id: program, day } = row;
  const version = await db.prepare(`INSERT INTO wae_snapshot_versions(program_id, day, last_attempt)
    VALUES (?, ?, ?) ON CONFLICT(program_id, day) DO UPDATE SET version = version + 1,
    last_attempt = excluded.last_attempt RETURNING version`).bind(program, day, now).first<number>("version");
  const keys: string[] = JSON.parse(row.raw_keys_json);
  if (!Array.isArray(keys) || !keys.length) throw new Error("Missing fallback archive parts");
  let matched = 0;
  for (const key of keys) {
    const { items, etag } = await costPart(bucket, key);
    const legacy = new Map(items.filter(c => !c.lp_only && !c.id.startsWith("clk_w_")).map(c => [c.id, c]));
    const ids = [...legacy.keys()];
    let changed = false;
    for (let i = 0; i < ids.length; i += 5000) {
      const live = await db.prepare(`SELECT id, cost_cents, lp_clicked_at FROM clicks
        WHERE id IN (SELECT value FROM json_each(?)) AND +program_id = ?`)
        .bind(JSON.stringify(ids.slice(i, i + 5000)), program)
        .all<Pick<ArchivedRawClick, "id" | "cost_cents" | "lp_clicked_at">>();
      for (const click of live.results) {
        matched++;
        const raw = legacy.get(click.id)!;
        // Sampled allocations retain fractional cents in R2. D1 mirrors whole cents.
        const mirroredPrice = raw.cost_cents == null ? null : Math.round(raw.cost_cents);
        if (mirroredPrice !== click.cost_cents) {
          raw.cost_cents = click.cost_cents;
          changed = true;
        }
        if (!raw.lp_clicked_at && click.lp_clicked_at) {
          raw.lp_clicked_at = click.lp_clicked_at;
          changed = true;
        }
      }
    }
    if (changed && !await putGzipNdjsonIfMatch(bucket, key, items.map(c => JSON.stringify(c)), etag)) {
      throw new Error("Concurrent fallback archive edit");
    }
  }
  const start = utcDayStartMs(day);
  const expected = await db.prepare(`SELECT COUNT(*) AS n FROM clicks WHERE program_id = ?
    AND created_at >= ? AND created_at < ? AND substr(id, 1, 6) != 'clk_w_'
    AND substr(id, 1, 9) != 'clk_test_' AND COALESCE(user_agent, '') != 'Capve Funnel Test'`)
    .bind(program, start, start + DAY_MS).first<number>("n");
  if (matched !== expected) throw new Error("Unarchived fallback clicks remain on " + day);
  await rebuildAndPublishRollupCas(bucket, row, keys);
  await db.prepare(`UPDATE click_archive_days SET needs_refresh = 0, archived_at = ?
    WHERE program_id = ? AND day = ? AND rollup_key = ? AND needs_refresh = 1
      AND (SELECT version FROM wae_snapshot_versions WHERE program_id = ? AND day = ?) = ?`)
    .bind(now, program, day, row.rollup_key, program, day, version).run();
}

export async function retryLateLpRepairs(env: Env, now: number) {
  // Keep attribution if an old archive is missing, but don't spend one of
  // three repair slots until a manifest is restored for that campaign-day.
  const firstDay = firstRefreshableWaeDay(now);
  const floor = utcDayStartMs(firstDay);
  // Allow the final run to finish before retrying markers from failed snapshots.
  const expired = `FROM pending_lp_repairs r
    WHERE r.snapshot_day < ? AND NOT EXISTS (
      SELECT 1 FROM click_archive_days a WHERE a.program_id = r.program_id
        AND a.day = r.snapshot_day AND a.source = 'wae' AND a.needs_refresh = 0
    ) ORDER BY r.snapshot_day, r.program_id, r.click_id LIMIT 3`;
  await env.DB.batch([
    env.DB.prepare(`UPDATE wae_snapshot_versions SET version = version + 1
      WHERE (program_id, day) IN (SELECT r.program_id, r.snapshot_day ${expired})`).bind(firstDay),
    env.DB.prepare(`UPDATE pending_lp_repairs SET snapshot_day = NULL
      WHERE click_id IN (SELECT r.click_id ${expired})`).bind(firstDay),
  ]);
  const jobs = await env.DB.prepare(`UPDATE pending_lp_repairs SET retry_at = ?
    WHERE click_id IN (
      SELECT r.click_id FROM pending_lp_repairs r
      WHERE r.snapshot_day IS NULL AND r.retry_at <= ?
        AND (r.created_at >= ? OR substr(r.click_id, 1, 6) != 'clk_w_' OR EXISTS (
          SELECT 1 FROM click_archive_days a
          WHERE a.program_id = r.program_id AND a.day = date(r.created_at / 1000, 'unixepoch')
        ))
      ORDER BY r.retry_at LIMIT 3
    )
    RETURNING click_id, program_id, created_at`).bind(now + 900_000, now, floor)
    .all<{ click_id: string; program_id: string; created_at: number }>();
  for (const job of jobs.results) {
    try {
      await repairLateLp(env, job.program_id, job.created_at, now, job.click_id, true);
    } catch {
      console.warn("[archive] LP repair deferred");
    }
  }
}

/**
 * Refreshes an archived partition when a late LP click arrives after the click's UTC day
 * has already been archived (e.g., Monday's click followed on Tuesday after the 03:17 cron):
 * - For still-hot WAE partitions (`source = 'wae' AND day >= minRefreshableDay`), sets
 *   `needs_refresh = 1` (preserving the last verified manifest until re-archived).
 * - For `source = 'd1'` partitions (which may already be partially or fully pruned!) and
 *   aged-out `source = 'wae'` partitions, patches `lp_clicked_at` in place inside R2 raw NDJSON
 *   using ETag compare-and-swap (preventing concurrent cost updates from being clobbered) and
 *   rebuilds the day's rollup via CAS snapshot validation.
 */
export async function invalidateArchivedDayForLateLp(
  db: D1Database,
  programId: string,
  clickCreatedAtMs: number,
  env?: Partial<Env>,
  now = Date.now(),
  clickId?: string,
  visitedAt = now,
): Promise<boolean> {
  if (!Number.isFinite(clickCreatedAtMs) || clickCreatedAtMs <= 0) return false;
  const clickDay = utcDayString(clickCreatedAtMs);
  const todayDay = utcDayString(now);
  if (clickDay >= todayDay) return false;

  const hotDays = hotRetentionDays((env ?? {}) as Env);
  const minRefreshableDay = utcDayString(now - Math.max(1, hotDays - 2) * DAY_MS);

  // Once the grace period has passed, invalidate stale work before reading
  // the manifest to patch.
  if (clickDay < earliestSnapshotDay(now)) {
    await db.prepare(`UPDATE wae_snapshot_versions SET version = version + 1
      WHERE program_id = ?1 AND day = ?2 AND EXISTS (
        SELECT 1 FROM click_archive_days WHERE program_id = ?1 AND day = ?2
          AND source = 'wae' AND needs_refresh = 1
      )`).bind(programId, clickDay).run();
  }
  const existing = await db
    .prepare("SELECT * FROM click_archive_days WHERE program_id = ? AND day = ?")
    .bind(programId, clickDay)
    .first<ArchiveDayRow>();
  // The report cutoff precedes the final snapshot by one day. A pending
  // rebuild can still replace the raw parts, even on a shorter hot tier.
  const signed = clickId?.startsWith("clk_w_");
  const awaitingSnapshot = (!existing || existing.needs_refresh === 1)
    && clickDay >= earliestSnapshotDay(now);
  if ((!existing || existing.source === "wae") && (clickDay >= minRefreshableDay || awaitingSnapshot)) {
    await db.batch([
      // Move signed visits out of the retry queue atomically with invalidation.
      // A successful invalidation alone does not prove that WAE indexed the LP.
      db.prepare(`UPDATE pending_lp_repairs SET snapshot_day = ?
        WHERE click_id = ? AND program_id = ? AND substr(click_id, 1, 6) = 'clk_w_'`)
        .bind(clickDay, clickId ?? null, programId),
      db.prepare("UPDATE wae_snapshot_versions SET version = version + 1 WHERE program_id = ? AND day = ?")
        .bind(programId, clickDay),
      db.prepare("UPDATE click_archive_days SET needs_refresh = 1 WHERE program_id = ? AND day = ? AND source = 'wae'")
        .bind(programId, clickDay),
    ]);
    return false;
  }

  if (!existing) {
    if (signed) throw new Error("Signed LP visit awaiting an archive manifest");
    return false;
  }
  if (!clickId || !env?.CLICKS_ARCHIVE) return false;
  const partKeys: string[] = JSON.parse(existing.raw_keys_json);
  if (!Array.isArray(partKeys) || !partKeys.length || partKeys.some(k => typeof k !== "string" || !k)) {
    throw new Error("Invalid LP archive manifest");
  }

  // Only trust a locator belonging to the manifest we just read. Older days and
  // signed clicks may have no locator, so scan one part at a time as a fallback.
  let candidates = partKeys;
  if (!signed) {
    const located = await db.prepare("SELECT part_key FROM legacy_click_parts WHERE click_id = ? AND program_id = ?")
      .bind(clickId, programId).first<string>("part_key");
    const index = located ? partKeys.indexOf(located) : -1;
    if (index > 0) candidates = [partKeys[index]!, ...partKeys.filter((_, i) => i !== index)];
  }
  const publishLp = async () => {
    await rebuildAndPublishRollupCas(env.CLICKS_ARCHIVE!, existing, partKeys);
    const bumpAt = Date.now();
    const keepForRefresh = signed && existing.source === "wae" && clickDay >= firstRefreshableWaeDay(now);
    // Atomically bump archived_at (to fence any concurrent archived-cost generation
    // switch that read pre-LP parts) and finalize pending_lp_repairs only if this
    // manifest is still active. If a cost generation already switched rollup_key,
    // retain pending_lp_repairs and throw so the repair retries against the new generation.
    const [bumped, settled] = await db.batch([
      db.prepare(`UPDATE click_archive_days
        SET archived_at = CASE WHEN archived_at >= ? THEN archived_at + 1 ELSE ? END
        WHERE program_id = ? AND day = ? AND rollup_key = ?`)
        .bind(bumpAt, bumpAt, programId, clickDay, existing.rollup_key),
      keepForRefresh
        ? db.prepare(`UPDATE pending_lp_repairs SET snapshot_day = ?
            WHERE click_id = ? AND program_id = ? AND EXISTS (
              SELECT 1 FROM click_archive_days WHERE program_id = ? AND day = ? AND rollup_key = ? AND needs_refresh = 0
            )`).bind(clickDay, clickId, programId, programId, clickDay, existing.rollup_key)
        : db.prepare(`DELETE FROM pending_lp_repairs
            WHERE click_id = ? AND snapshot_day IS NULL AND EXISTS (
              SELECT 1 FROM click_archive_days WHERE program_id = ? AND day = ? AND rollup_key = ?
            )`).bind(clickId, programId, clickDay, existing.rollup_key),
      ...(keepForRefresh ? [
        db.prepare(`UPDATE wae_snapshot_versions SET version = version + 1
          WHERE program_id = ? AND day = ? AND EXISTS (
            SELECT 1 FROM pending_lp_repairs WHERE click_id = ? AND snapshot_day = ?
          )`).bind(programId, clickDay, clickId, clickDay),
      ] : []),
    ]);
    if (!bumped!.meta.changes || (keepForRefresh && !settled!.meta.changes && await db.prepare(
      "SELECT 1 FROM pending_lp_repairs WHERE click_id = ?",
    ).bind(clickId).first())) {
      throw new Error("LP archive changed during repair");
    }
  };
  for (const key of candidates) {
    if (!await patchLpPart(env.CLICKS_ARCHIVE, key, clickId, visitedAt)) continue;
    // Rebuild even on a retry after the raw write succeeded but publication failed.
    await publishLp();
    return true;
  }
  if (!signed) return false;

  // A signed click can be missing from a sampled archive. Re-read the same
  // part on every CAS attempt so concurrent visits cannot append twice.
  const pending = await db.prepare(`SELECT attribution, visited_at FROM pending_lp_repairs
    WHERE click_id = ? AND program_id = ?`).bind(clickId, programId)
    .first<{ attribution: string | null; visited_at: number }>();
  if (!pending?.attribution) throw new Error("Missing attribution for archived LP visit");
  const visit: ArchivedRawClick = {
    ...JSON.parse(pending.attribution), id: clickId, program_id: programId, created_at: clickCreatedAtMs,
    lp_clicked_at: pending.visited_at, lp_only: true, lp_weight: 1,
  };
  await indexArchiveRefs(db, programId, [JSON.stringify(visit)]);
  await patchLpPart(env.CLICKS_ARCHIVE, partKeys[partKeys.length - 1]!, clickId, pending.visited_at, visit);
  await publishLp();
  return true;
}

async function patchLpPart(
  bucket: R2Bucket, key: string, clickId: string, now: number, supplemental?: ArchivedRawClick,
): Promise<boolean> {
  const maxAttempts = 3;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const part = await readGzipNdjsonWithEtag<ArchivedRawClick>(bucket, key);
    if (!part) throw new Error(`Archived raw part missing: ${key}`);
    const click = part.items.find(c => c.id === clickId);
    if (!click) {
      if (!supplemental) return false;
      part.items.push(supplemental);
    } else {
      if (click.lp_clicked_at != null) return true;
      click.lp_clicked_at = now;
      click.lp_weight = 1;
    }
    if (await putGzipNdjsonIfMatch(bucket, key, part.items.map(c => JSON.stringify(c)), part.etag)) return true;
  }
  throw new Error(`Failed to patch late LP click ${clickId} in R2 after ${maxAttempts} CAS retries`);
}

type CostPart = { key: string; count: number; weight: number; first: string; last: string };
export type LoadedR2CostDay = {
  row: ArchiveDayRow;
  parts: CostPart[];
  fromMs: number;
  toMs: number;
  filters: Array<{ dim: string; value: string }>;
  signedOnly?: boolean;
};

function matchesCost(click: ArchivedRawClick, day: LoadedR2CostDay): boolean {
  return (!day.signedOnly || click.id.startsWith("clk_w_"))
    && !click.lp_only && !click.is_bot && click.created_at >= day.fromMs && click.created_at <= day.toMs
    && day.filters.every(f => (click as Record<string, unknown>)[f.dim] === f.value);
}

// UTC timestamps are nonnegative integers. Fixed width preserves D1's (created_at, id) order.
function costOrder(click: ArchivedRawClick): string {
  return String(click.created_at).padStart(16, "0") + click.id;
}

async function costPart(bucket: R2Bucket, key: string) {
  const part = await readGzipNdjsonWithEtag<ArchivedRawClick>(bucket, key);
  if (!part) throw new Error(`Archived raw part missing in R2: ${key}`);
  return part;
}

// Keep decoded objects inside this function. Only counts and ordering bounds survive the read.
async function countCostPart(bucket: R2Bucket, key: string, day: LoadedR2CostDay): Promise<CostPart> {
  const part = { key, count: 0, weight: 0, first: "", last: "" };
  for (const click of (await costPart(bucket, key)).items) {
    if (!matchesCost(click, day)) continue;
    const order = costOrder(click);
    if (!part.count || order < part.first) part.first = order;
    if (!part.count || order > part.last) part.last = order;
    part.count++;
    part.weight += clickSampleWeight(click);
  }
  return part;
}

/** Validate every part before changing any tier, retaining only one summary per part. */
export async function loadArchivedR2CostMatches(
  env: Env,
  r2Days: ArchiveDayRow[],
  fromMs: number,
  toMs: number,
  filters: Array<{ dim: string; value: string }>,
  signedOnly = false,
): Promise<{ days: LoadedR2CostDay[]; totalMatched: number }> {
  const days: LoadedR2CostDay[] = [];
  if (!env.CLICKS_ARCHIVE) return { days, totalMatched: 0 };
  let totalMatched = 0;
  for (const row of r2Days) {
    const keys: unknown = JSON.parse(row.raw_keys_json);
    if (!Array.isArray(keys) || (!keys.length && row.clicks_count > 0)
      || keys.some(k => typeof k !== "string" || !k)) {
      throw new Error(`Invalid archive manifest for ${row.program_id} on ${row.day}`);
    }
    const day: LoadedR2CostDay = { row, parts: [], fromMs, toMs, filters, signedOnly };
    for (const key of keys) {
      const part = await countCostPart(env.CLICKS_ARCHIVE, key, day);
      day.parts.push(part);
      totalMatched += part.weight;
    }
    if (day.parts.some(part => part.count)) days.push(day);
  }
  return { days, totalMatched: Math.round(totalMatched) };
}

/** Find the last click receiving an extra cent without sorting all clicks in memory.
 * The kth smallest part minima/maxima (weighted by count) bracket the kth click.
 * Normally only one part overlaps. For interleaved campaigns, narrow by one character
 * at a time with a bounded histogram until the exact cutoff is known.
 */
async function remainderCutoff(bucket: R2Bucket, days: LoadedR2CostDay[], rank: number): Promise<string> {
  const entries = days.flatMap(day => day.parts.filter(p => p.count).map(part => ({ day, part })));
  const bound = (field: "first" | "last") => {
    let left = rank;
    entries.sort((a, b) => a.part[field] < b.part[field] ? -1 : a.part[field] > b.part[field] ? 1 : 0);
    for (const { part } of entries) {
      left -= part.count;
      if (left <= 0) return part[field];
    }
    throw new Error("Invalid archived cost rank");
  };
  const low = bound("first");
  const high = bound("last");
  if (low === high) return low;
  let prefix = "";
  while (prefix.length < low.length && low[prefix.length] === high[prefix.length]) prefix += low[prefix.length];
  const overlapping = entries.filter(({ part }) => part.first <= high && part.last >= low);
  for (const { part } of entries) if (part.last < low) rank -= part.count;
  let firstPass = true;
  for (;;) {
    const counts = new Map<number, number>();
    // Keep at most one part's worth of sort keys even if many campaigns overlap.
    let keys: string[] | null = [];
    for (const { day, part } of overlapping) {
      if (part.last < prefix || part.first.slice(0, prefix.length) > prefix) continue;
      for (const click of (await costPart(bucket, part.key)).items) {
        if (!matchesCost(click, day)) continue;
        const key = costOrder(click);
        if (firstPass && key < low) rank--;
        if (key < low || key > high || !key.startsWith(prefix)) continue;
        if (keys && keys.length < RAW_PART_MAX_ROWS) keys.push(key);
        else keys = null;
        const code = key.length === prefix.length ? -1 : key.charCodeAt(prefix.length);
        counts.set(code, (counts.get(code) ?? 0) + 1);
      }
    }
    if (keys) {
      const cutoff = keys.sort()[rank - 1];
      if (!cutoff) throw new Error("Archived cost matches changed during allocation");
      return cutoff;
    }
    firstPass = false;
    const next = [...counts.keys()].sort((a, b) => a - b).find(code => {
      if (rank <= counts.get(code)!) return true;
      rank -= counts.get(code)!;
      return false;
    });
    if (next == null) throw new Error("Archived cost matches changed during allocation");
    if (next === -1) return prefix;
    prefix += String.fromCharCode(next);
  }
}

async function rewriteCostPart(
  bucket: R2Bucket, db: D1Database, day: LoadedR2CostDay, part: CostPart,
  base: number, cutoff: string | null, beforeWrite: () => Promise<void>,
) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const { items, etag } = await costPart(bucket, part.key);
    let count = 0;
    let weight = 0;
    for (const click of items) {
      if (!matchesCost(click, day)) continue;
      count++;
      weight += clickSampleWeight(click);
      delete click.unknown_cost_weight;
      click.cost_cents = base + (cutoff != null && costOrder(click) <= cutoff ? 1 : 0);
    }
    if (count !== part.count || weight !== part.weight) {
      throw new Error(`Archived cost matches changed in ${part.key}`);
    }
    await beforeWrite();
    if (!(await putGzipNdjsonIfMatch(bucket, part.key, items.map(c => JSON.stringify(c)), etag))) continue;
    // Each allocation has at most two prices (base and the extra cent).
    // Synchronize any ordinary D1 rows still present (including converted clicks retained after pruning).
    const byPrice = new Map<number, string[]>();
    for (const click of items) {
      // WAE snapshots also contain D1 fallback rows. A pending refresh
      // reads those prices from D1, while signed WAE events live separately.
      if (click.id.startsWith("clk_w_") || !matchesCost(click, day)) continue;
      const price = Math.round(click.cost_cents!);
      const ids = byPrice.get(price) ?? [];
      ids.push(click.id);
      byPrice.set(price, ids);
    }
    const updates: D1PreparedStatement[] = [];
    for (const [price, ids] of byPrice) {
      for (let i = 0; i < ids.length; i += 5000) {
        // Unary + keeps the ownership check but disqualifies the campaign
        // index, so SQLite seeks the primary key for each supplied ID.
        updates.push(db.prepare(`UPDATE clicks SET cost_cents = ?
          WHERE id IN (SELECT value FROM json_each(?)) AND +program_id = ?`)
          .bind(price, JSON.stringify(ids.slice(i, i + 5000)), day.row.program_id));
      }
    }
    if (updates.length) await db.batch(updates);
    return;
  }
  throw new Error(`Concurrent update conflict on archived part ${part.key} after 3 retries`);
}

async function applyFencedArchivedCostDay(
  env: Env,
  day: LoadedR2CostDay,
  base: number,
  cutoff: string | null,
  maxKeysPerDim: number,
  fenceStmt: () => D1PreparedStatement,
): Promise<void> {
  const bucket = env.CLICKS_ARCHIVE!;
  const maxAttempts = 3;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const current = await env.DB.prepare(
      "SELECT * FROM click_archive_days WHERE program_id = ? AND day = ?",
    ).bind(day.row.program_id, day.row.day).first<ArchiveDayRow>();
    if (!current || current.rollup_key !== day.row.rollup_key) {
      throw new Error(`Archived manifest changed for ${day.row.program_id}/${day.row.day}`);
    }
    const gen = crypto.randomUUID().slice(0, 12);
    const newRollupKey = `rollups/v1/${day.row.program_id}/${day.row.day}/cost-${gen}.json.gz`;
    const stagedPartKeys: string[] = [];
    const replacedOldPartKeys: string[] = [];
    const newRawKeys: string[] = [];
    const partPlan = day.parts.map((part, idx) => {
      if (!part.count) {
        newRawKeys.push(part.key);
        return { part, newKey: null as string | null };
      }
      const newKey = `raw/v1/${day.row.program_id}/${day.row.day}/cost-${gen}-p${idx}.ndjson.gz`;
      stagedPartKeys.push(newKey);
      replacedOldPartKeys.push(part.key);
      newRawKeys.push(newKey);
      return { part, newKey };
    });
    if (!stagedPartKeys.length) return;

    const cleanupStaged = async () => {
      try {
        const staged = [newRollupKey, ...stagedPartKeys];
        for (let i = 0; i < staged.length; i += 1000) await bucket.delete(staged.slice(i, i + 1000));
        await env.DB.prepare("DELETE FROM wae_generation_cleanup WHERE rollup_key = ?").bind(newRollupKey).run();
      } catch {
        console.warn("[cost] Staged archive cleanup deferred", newRollupKey);
      }
    };

    const now = Date.now();
    // Register staged objects for GC before writing so a crash or fence abort never leaks R2 keys.
    await env.DB.prepare(
      "INSERT OR IGNORE INTO wae_generation_cleanup (rollup_key, raw_keys_json, expires_at) VALUES (?, ?, ?)",
    ).bind(newRollupKey, JSON.stringify(stagedPartKeys), now + DAY_MS).run();

    let batchSent = false;
    try {
      const rollup = createEmptyRollup(current.program_id, current.day, current.source);
      const legacyMoves: Array<{ newKey: string; ids: string[] }> = [];
      const d1ByPrice = new Map<number, string[]>();

      for (const { part, newKey } of partPlan) {
        const { items } = await costPart(bucket, part.key);
        if (newKey) {
          let count = 0;
          let weight = 0;
          const legacyIds: string[] = [];
          for (const click of items) {
            if (!click.id.startsWith("clk_w_")) legacyIds.push(click.id);
            if (matchesCost(click, day)) {
              count++;
              weight += clickSampleWeight(click);
              delete click.unknown_cost_weight;
              click.cost_cents = base + (cutoff != null && costOrder(click) <= cutoff ? 1 : 0);
              if (!click.id.startsWith("clk_w_")) {
                const price = Math.round(click.cost_cents);
                const ids = d1ByPrice.get(price) ?? [];
                ids.push(click.id);
                d1ByPrice.set(price, ids);
              }
            }
            addClickToRollup(rollup, click, maxKeysPerDim);
          }
          if (count !== part.count || weight !== part.weight) {
            throw new Error(`Archived cost matches changed in ${part.key}`);
          }
          await putGzipNdjson(bucket, newKey, items.map(c => JSON.stringify(c)));
          if (legacyIds.length) legacyMoves.push({ newKey, ids: legacyIds });
        } else {
          for (const click of items) addClickToRollup(rollup, click, maxKeysPerDim);
        }
      }

      await putGzipJson(bucket, newRollupKey, rollup);
      for (const key of [newRollupKey, ...stagedPartKeys]) {
        if (!(await bucket.head(key))) throw new Error("Missing staged cost object " + key);
      }

      // Fence ownership + manifest version (rollup_key AND archived_at) in one D1 transaction.
      // A superseded job aborts at fenceStmt(), and a concurrent late LP repair bumps archived_at
      // so we detect the conflict, reload the updated parts, and preserve both mutations.
      const commitAt = Date.now();
      const batch: D1PreparedStatement[] = [
        fenceStmt(),
        env.DB.prepare(
          `INSERT OR IGNORE INTO wae_generation_cleanup (rollup_key, raw_keys_json, expires_at)
           SELECT rollup_key, ?, ? FROM click_archive_days
           WHERE program_id = ? AND day = ? AND rollup_key = ? AND archived_at = ?`,
        ).bind(JSON.stringify(replacedOldPartKeys), commitAt + DAY_MS, current.program_id, current.day,
          current.rollup_key, current.archived_at),
        env.DB.prepare(
          `UPDATE click_archive_days
           SET rollup_key = ?, raw_keys_json = ?, overflow_dims_json = ?,
               archived_at = CASE WHEN archived_at >= ? THEN archived_at + 1 ELSE ? END
           WHERE program_id = ? AND day = ? AND rollup_key = ? AND archived_at = ?`,
        ).bind(newRollupKey, JSON.stringify(newRawKeys), serializeOverflowDims(rollup), commitAt, commitAt,
          current.program_id, current.day, current.rollup_key, current.archived_at),
      ];
      for (const move of legacyMoves) {
        for (let i = 0; i < move.ids.length; i += 5000) {
          batch.push(
            env.DB.prepare(
              `UPDATE legacy_click_parts SET part_key = ?
               WHERE click_id IN (SELECT value FROM json_each(?)) AND program_id = ?
                 AND EXISTS (SELECT 1 FROM click_archive_days WHERE program_id = ? AND day = ? AND rollup_key = ?)`,
            ).bind(move.newKey, JSON.stringify(move.ids.slice(i, i + 5000)), current.program_id,
              current.program_id, current.day, newRollupKey),
          );
        }
      }
      for (const [price, ids] of d1ByPrice) {
        for (let i = 0; i < ids.length; i += 5000) {
          batch.push(
            env.DB.prepare(
              `UPDATE clicks SET cost_cents = ?
               WHERE id IN (SELECT value FROM json_each(?)) AND +program_id = ?
                 AND EXISTS (SELECT 1 FROM click_archive_days WHERE program_id = ? AND day = ? AND rollup_key = ?)`,
            ).bind(price, JSON.stringify(ids.slice(i, i + 5000)), current.program_id,
              current.program_id, current.day, newRollupKey),
          );
        }
      }
      batch.push(
        env.DB.prepare(
          `DELETE FROM wae_generation_cleanup WHERE rollup_key = ?
           AND EXISTS (SELECT 1 FROM click_archive_days WHERE program_id = ? AND day = ? AND rollup_key = ?)`,
        ).bind(newRollupKey, current.program_id, current.day, newRollupKey),
      );
      // Once D1 receives the batch, never delete staged objects on a transport error:
      // the commit may have succeeded while the response was lost. Uncommitted orphans
      // stay registered in wae_generation_cleanup and are swept after the grace period.
      batchSent = true;
      const results = await env.DB.batch(batch);
      const switched = results[2];
      if (switched?.meta?.changes) return;
      // D1 responded definitively with 0 changes (e.g., concurrent late LP bumped archived_at).
      // Safe to delete unused staged objects and retry from the updated archive parts.
      await cleanupStaged();
    } catch (error) {
      if (!batchSent) await cleanupStaged();
      throw error;
    }
  }
  throw new Error(`Concurrent archive manifest update for ${day.row.program_id}/${day.row.day} after ${maxAttempts} retries`);
}

/** Re-read one part per CAS attempt so unrelated concurrent edits are preserved. */
export async function applyArchivedR2CostUpdate(
  env: Env,
  days: LoadedR2CostDay[],
  targetCents: number,
  maxKeysPerDim = MAX_ROLLUP_KEYS_PER_DIM,
  checkOwner?: () => Promise<unknown>,
  fenceStmt?: () => D1PreparedStatement,
): Promise<void> {
  if (!env.CLICKS_ARCHIVE || !days.length) return;
  const parts = days.flatMap(day => day.parts);
  const weight = parts.reduce((sum, part) => sum + part.weight, 0);
  if (!weight) return;
  // Recovered WAE shares retain fractional cents even on unsampled days.
  const sampled = days.some(day => day.signedOnly) || parts.some(part => part.weight !== part.count);
  const base = sampled ? targetCents / weight : Math.floor(targetCents / weight);
  const remainder = sampled ? 0 : targetCents - base * weight;
  const cutoff = remainder ? await remainderCutoff(env.CLICKS_ARCHIVE, days, remainder) : null;
  for (const day of days) {
    if (fenceStmt) {
      await applyFencedArchivedCostDay(env, day, base, cutoff, maxKeysPerDim, fenceStmt);
      continue;
    }
    // A superseded job has no retry. Stop changing prices immediately on
    // ownership loss, but publish the actual committed parts before returning.
    let repairToken: string | undefined;
    const beforeWrite = async () => {
      await checkOwner?.();
      if (repairToken) return;
      // A terminated Worker cannot run finally. Give each writer its own repair
      // and let cron take over after the 16-minute spend lease expires.
      const token = crypto.randomUUID();
      await env.DB.prepare("INSERT INTO click_rollup_repairs (rollup_key, token, retry_at) VALUES (?, ?, ?)")
        .bind(day.row.rollup_key, token, Date.now() + 17 * 60_000).run();
      repairToken = token;
    };
    try {
      for (const part of day.parts) {
        if (part.count) await rewriteCostPart(env.CLICKS_ARCHIVE, env.DB, day, part, base, cutoff, beforeWrite);
      }
    } finally {
      if (repairToken) {
        try {
          await rebuildAndPublishRollupCas(env.CLICKS_ARCHIVE, day.row, day.parts.map(p => p.key), maxKeysPerDim);
        } catch (error) {
          await env.DB.prepare("UPDATE click_rollup_repairs SET retry_at = ? WHERE token = ?")
            .bind(Date.now(), repairToken).run();
          throw error;
        }
        await env.DB.prepare("DELETE FROM click_rollup_repairs WHERE token = ?").bind(repairToken).run();
      }
    }
  }
}

/** Rebuild one failed publication from raw data, without replaying the original spend edit. */
export async function retryCostRollup(env: Env, now: number) {
  if (!env.CLICKS_ARCHIVE) return;
  const repair = await env.DB.prepare(`UPDATE click_rollup_repairs SET retry_at = ?
    WHERE token = (SELECT token FROM click_rollup_repairs WHERE retry_at <= ? ORDER BY retry_at LIMIT 1)
    RETURNING rollup_key, token`).bind(now + 3_600_000, now).first<{ rollup_key: string; token: string }>();
  if (!repair) return;
  // A new snapshot can retire this generation. Never reconstruct a retired key.
  const row = await env.DB.prepare("SELECT * FROM click_archive_days WHERE rollup_key = ?")
    .bind(repair.rollup_key).first<ArchiveDayRow>();
  if (row) await rebuildAndPublishRollupCas(env.CLICKS_ARCHIVE, row, JSON.parse(row.raw_keys_json));
  // A concurrent failed publication has its own token and must stay queued.
  await env.DB.prepare("DELETE FROM click_rollup_repairs WHERE rollup_key = ? AND token = ?")
    .bind(repair.rollup_key, repair.token).run();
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
