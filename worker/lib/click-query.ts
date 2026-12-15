/**
 * Tiered click query orchestrator: seamlessly combines Workers Analytics Engine (fast last-90-day
 * hot window), R2 (lossless archived daily rollups & compressed raw NDJSON logs), and synthetic
 * funnel-test samples in `converted_clicks` with strict disjoint partitioning (zero double-counting,
 * zero data loss).
 */

import type { ClickLogRow, Env } from "../types";
import {
  createConcurrencyLimiter,
  firstRefreshableWaeDay,
  mapConcurrent,
  R2_RAW_READ_CONCURRENCY,
  R2_READ_CONCURRENCY,
  queryR2ArchivedAffiliateTotals,
  queryR2ArchivedCreativeClicks,
  queryR2ArchivedDayClickCosts,
  queryR2ArchivedGroupedClicks,
  readGzipNdjson,
  type RollupCache,
  utcDayEndMs,
  utcDayStartMs,
  utcDayString,
  type ArchiveDayRow,
  type ArchivedRawClick,
  type StorageState,
} from "./click-archive";
import {
  DEFAULT_HOT_DAYS,
  addBucket,
  emptyBucket,
  hotRetentionDays,
  isWaeReadReady,
  useLocalWaeEmulator,
  waeDatasetName,
  queryWaeAffiliateTotals,
  queryWaeClickCount,
  queryWaeClickLog,
  queryWaeCreativeClicks,
  queryWaeDayClickCostsBatch,
  queryWaeGroupedClicks,
  queryWaeGroupedClicksBatch,
  type ClickAggregateBucket,
} from "./wae-clicks";
import { localWaeProgramBounds } from "./wae-local";

const DAY_MS = 86_400_000;

export type TimeInterval = { from: number; to: number; samplesOnly?: boolean };

export type ProgramClickPartition = {
  programId: string;
  d1Ranges: TimeInterval[];
  waeRanges: TimeInterval[];
  r2Days: ArchiveDayRow[];
  /** Effective [from, to] across all tiers for this program. */
  effectiveRange: TimeInterval | null;
};

export type TieredClickPlan = {
  active: boolean;
  mode: "wae";
  state: StorageState;
  waeHotStartMs: number | null;
  byProgram: Map<string, ProgramClickPartition>;
  /** True whenever WAE/R2 click storage is active (always true when env is provided). */
  hasNonD1Data: boolean;
  excludeMaterializedWae: boolean;
};

export type GroupedClickRow = {
  k: string | null;
  label: string | null;
  clicks: number;
  unique_clicks: number;
  bot_clicks: number;
  lp_clicks: number;
  cost: number;
};

/** Returns true whenever WAE or R2 click storage is configured (always true in WAE+R2 mode). */
export function hasTieredClickStorage(env?: Env): boolean {
  if (!env) return false;
  return Boolean(env.CLICKS_ARCHIVE || isWaeReadReady(env));
}

/** Subtracts sorted or unsorted excluded intervals from `[from, to]`, returning disjoint sub-intervals. */
export function subtractIntervals(range: TimeInterval, excluded: TimeInterval[]): TimeInterval[] {
  if (range.to < range.from) return [];
  if (excluded.length === 0) return [range];
  const sorted = excluded
    .filter((ex) => ex.to >= range.from && ex.from <= range.to)
    .sort((a, b) => a.from - b.from);
  if (sorted.length === 0) return [range];

  const out: TimeInterval[] = [];
  let cursor = range.from;
  for (const ex of sorted) {
    if (ex.from > cursor) {
      out.push({ from: cursor, to: Math.min(range.to, ex.from - 1) });
    }
    cursor = Math.max(cursor, ex.to + 1);
    if (cursor > range.to) break;
  }
  if (cursor <= range.to) {
    out.push({ from: cursor, to: range.to });
  }
  return out;
}

function intersectInterval(a: TimeInterval, b: TimeInterval): TimeInterval | null {
  const from = Math.max(a.from, b.from);
  const to = Math.min(a.to, b.to);
  return to >= from ? { from, to } : null;
}

/**
 * Loads `click_storage_state` + `click_archive_days` for `programIds` and partitions
 * each program's click range into strictly disjoint WAE, R2, and sample-click slices.
 */
export async function loadTieredClickPlan(
  env: Env | undefined,
  programIds: string[],
  programBounds: Map<string, TimeInterval | null>,
  opts: {
    from?: number;
    to?: number;
    now?: number;
    preferD1ForUnprunedRaw?: boolean;
    allowUnprunedD1PartialRead?: boolean;
    rollupDim?: string;
  } = {},
): Promise<TieredClickPlan> {
  const now = opts.now ?? Date.now();
  const emptyState: StorageState = { cutover_at: null, wae_billing_synced_at: null };
  const byProgram = new Map<string, ProgramClickPartition>();

  if (!env || !hasTieredClickStorage(env) || programIds.length === 0) {
    for (const programId of programIds) {
      const b = programBounds.get(programId) ?? null;
      byProgram.set(programId, {
        programId,
        d1Ranges: [],
        waeRanges: [],
        r2Days: [],
        effectiveRange: b,
      });
    }
    return {
      active: false,
      mode: "wae",
      state: emptyState,
      waeHotStartMs: null,
      byProgram,
      hasNonD1Data: false,
      excludeMaterializedWae: true,
    };
  }

  let state: StorageState = emptyState;
  const samples = new Map<string, TimeInterval>();
  const archivedByProgram = new Map<string, ArchiveDayRow[]>();
  try {
    const chunks: string[][] = [];
    for (let i = 0; i < programIds.length; i += 80) chunks.push(programIds.slice(i, i + 80));
    const stmts: D1PreparedStatement[] = [
      env.DB.prepare("SELECT cutover_at, wae_billing_synced_at FROM click_storage_state WHERE id = 1"),
    ];
    for (const chunk of chunks) {
      const conds = [`a.program_id IN (${chunk.map(() => "?").join(",")})`];
      const binds: unknown[] = [...chunk];
      if (opts.from != null) {
        conds.push("a.day >= ?");
        binds.push(new Date(opts.from - DAY_MS).toISOString().slice(0, 10));
      }
      if (opts.to != null) {
        conds.push("a.day <= ?");
        binds.push(new Date(opts.to + DAY_MS).toISOString().slice(0, 10));
      }
      stmts.push(
        env.DB.prepare(
          `SELECT a.*
           FROM click_archive_days a
           WHERE ${conds.join(" AND ")} ORDER BY a.day ASC`,
        ).bind(...binds),
      );
    }
    // Seek the two endpoints for local-only clicks (funnel samples + unarchived legacy rows) in converted_clicks.
    const fromBound = opts.from ?? 0;
    const toBound = opts.to ?? now;
    stmts.push(
      env.DB.prepare(
        `SELECT ids.value AS program_id,
          (SELECT created_at FROM converted_clicks WHERE program_id = ids.value
            AND created_at BETWEEN ? AND ? AND local_only = 1 ORDER BY created_at ASC LIMIT 1) AS lo,
          (SELECT created_at FROM converted_clicks WHERE program_id = ids.value
            AND created_at BETWEEN ? AND ? AND local_only = 1 ORDER BY created_at DESC LIMIT 1) AS hi
         FROM json_each(?) ids`,
      ).bind(fromBound, toBound, fromBound, toBound, JSON.stringify(programIds)),
    );
    const responses = await env.DB.batch(stmts);
    for (const r of responses.pop()!.results as { program_id: string; lo: number | null; hi: number | null }[]) {
      if (r.lo == null || r.hi == null) continue;
      samples.set(r.program_id, { from: r.lo, to: r.hi });
    }
    const stateRow = (responses[0]?.results?.[0] as StorageState | undefined) ?? null;
    if (stateRow) state = stateRow;
    for (let i = 1; i < responses.length; i++) {
      for (const row of (responses[i]?.results ?? []) as ArchiveDayRow[]) {
        const list = archivedByProgram.get(row.program_id);
        if (list) list.push(row);
        else archivedByProgram.set(row.program_id, [row]);
      }
    }
  } catch (err) {
    if (!/no such table/i.test(String(err))) {
      throw err;
    }
  }

  const waeReadActive = isWaeReadReady(env);
  const localEmulator = useLocalWaeEmulator(env);
  const localDataset = localEmulator ? waeDatasetName(env) : "";
  const hotDays = hotRetentionDays(env);
  const firstRefreshableDay = firstRefreshableWaeDay(now);
  const cutoverDay = state.cutover_at != null ? utcDayString(state.cutover_at) : null;
  // Prefer verified R2 archives for completed days older than `hotDays - 2` (default 88d),
  // while keeping unarchived or stale (`needs_refresh = 1`) days readable from WAE up to
  // WAE's fixed retention boundary. In the local in-memory WAE emulator (tests/dev, never prod),
  // points do not expire after 90 days unless CLICK_HOT_DAYS is explicitly set.
  const waeArchivePreferBoundary = utcDayStartMs(
    new Date(now - Math.max(1, hotDays - 2) * DAY_MS).toISOString().slice(0, 10),
  );
  const waeRetentionBoundary =
    localEmulator && !env.CLICK_HOT_DAYS
      ? 0
      : utcDayStartMs(new Date(now - DEFAULT_HOT_DAYS * DAY_MS).toISOString().slice(0, 10));
  const waeHotStartMs = waeReadActive
    ? Math.max(state.cutover_at ?? 0, waeArchivePreferBoundary)
    : null;
  const waeRetentionFloorMs = waeReadActive
    ? Math.max(state.cutover_at ?? 0, waeRetentionBoundary)
    : null;

  for (const programId of programIds) {
    const archived = archivedByProgram.get(programId) ?? [];
    const sample = samples.get(programId) ?? null;
    const bound = programBounds.get(programId) ?? null;

    // Expand open-ended bounds across R2 archived days, WAE hot window, and funnel test samples.
    let effFrom: number | null = opts.from ?? bound?.from ?? null;
    let effTo: number | null = opts.to ?? bound?.to ?? null;

    if (archived.length > 0) {
      const firstDayStart = utcDayStartMs(archived[0]!.day);
      const lastDayEnd = utcDayEndMs(archived[archived.length - 1]!.day);
      if (opts.from == null) effFrom = effFrom == null ? firstDayStart : Math.min(effFrom, firstDayStart);
      if (opts.to == null) effTo = effTo == null ? lastDayEnd : Math.max(effTo, lastDayEnd);
    }
    if (sample) {
      if (opts.from == null) effFrom = effFrom == null ? sample.from : Math.min(effFrom, sample.from);
      if (opts.to == null) effTo = effTo == null ? sample.to : Math.max(effTo, sample.to);
    }
    if (waeReadActive && waeRetentionFloorMs != null) {
      const localBounds = localEmulator ? localWaeProgramBounds(localDataset, programId) : null;
      const openFrom =
        localEmulator && !env.CLICK_HOT_DAYS
          ? (localBounds ? Math.max(state.cutover_at ?? 0, localBounds.from) : waeArchivePreferBoundary)
          : waeRetentionFloorMs;
      const openTo = localBounds ? Math.max(now, localBounds.to) : now;
      if (opts.from == null) {
        effFrom = effFrom == null ? openFrom : Math.min(effFrom, openFrom);
      }
      if (opts.to == null) {
        effTo = effTo == null ? openTo : Math.max(effTo, openTo);
      }
    }

    const effectiveRange: TimeInterval | null =
      effFrom != null && effTo != null && effTo >= effFrom ? { from: effFrom, to: effTo } : null;

    if (!effectiveRange) {
      byProgram.set(programId, {
        programId,
        d1Ranges: [],
        waeRanges: [],
        r2Days: [],
        effectiveRange: null,
      });
      continue;
    }

    // 1. Archived R2 days:
    //    - Every archived `source = 'd1'` day (historical pre-cutover days).
    //    - Any archived `source = 'wae'` day on or before `cutoverDay` (its pre-cutover clicks
    //      live only in R2 now that D1 `clicks` has been removed).
    //    - Every archived `source = 'wae'` day strictly older than `waeHotStartMs` (unless marked
    //      `needs_refresh` while a snapshot can still publish, in which case live WAE is fresher).
    const r2Days: ArchiveDayRow[] = [];
    const r2ExcludedIntervals: TimeInterval[] = [];

    for (const dayRow of archived) {
      const ds = utcDayStartMs(dayRow.day);
      const de = utcDayEndMs(dayRow.day);
      if (de < effectiveRange.from || ds > effectiveRange.to) continue;
      if (!env.CLICKS_ARCHIVE) continue;
      if (dayRow.source === "d1") {
        r2Days.push(dayRow);
        r2ExcludedIntervals.push({ from: ds, to: de });
      } else if (dayRow.source === "wae") {
        const staleButInWae =
          waeRetentionFloorMs != null && dayRow.needs_refresh === 1 && de >= waeRetentionFloorMs
          && dayRow.day >= firstRefreshableDay;
        const outsideWaeRead =
          waeHotStartMs == null || waeRetentionFloorMs == null || de < waeRetentionFloorMs;
        if (outsideWaeRead || (de < waeHotStartMs && !staleButInWae)) {
          r2Days.push(dayRow);
          r2ExcludedIntervals.push({ from: ds, to: de });
        } else if (dayRow.has_legacy_clicks === 1 || (cutoverDay != null && dayRow.day <= cutoverDay)) {
          // Inside the WAE hot window (or while refreshing), read archived ordinary non-`clk_w_`
          // clicks (pre-cutover and historical post-cutover D1 fallback clicks) from R2 while
          // live WAE serves signed `clk_w_` clicks. This avoids both hiding fallback clicks and
          // double-counting signed clicks, and keeps signed cost updates flowing through WAE.
          r2Days.push({ ...dayRow, legacyOnly: true });
        }
      }
    }

    // 2. WAE ranges: within WAE retention, minus R2-covered days.
    let waeRanges: TimeInterval[] = [];
    if (waeReadActive && waeRetentionFloorMs != null) {
      const baseWaeRange = intersectInterval(effectiveRange, { from: waeRetentionFloorMs, to: now });
      if (baseWaeRange) {
        waeRanges = subtractIntervals(baseWaeRange, r2ExcludedIntervals);
      }
    }

    // 3. Synthetic Capve Funnel Test samples (stored only in converted_clicks, never in WAE/R2).
    const d1Ranges: TimeInterval[] = [];
    if (sample) {
      const overlap = intersectInterval(effectiveRange, sample);
      if (overlap) d1Ranges.push({ ...overlap, samplesOnly: true });
    }

    byProgram.set(programId, {
      programId,
      d1Ranges,
      waeRanges,
      r2Days,
      effectiveRange,
    });
  }

  return {
    active: true,
    mode: "wae",
    state,
    waeHotStartMs,
    byProgram,
    hasNonD1Data: true,
    excludeMaterializedWae: true,
  };
}

/** Entity-name lookup maps used to attach human-readable labels to WAE/R2 grouped rows. */
export type LabelLookup = {
  campaign?: Map<string, string>;
  affiliate?: Map<string, string>;
  offer?: Map<string, string>;
  lander?: Map<string, string>;
  path?: Map<string, string>;
  traffic_source?: Map<string, string>;
  network?: Map<string, { networkId: string | null; networkName: string | null }>;
};

export type PreloadedLabels = Partial<LabelLookup>;

export function labelQueryCount(
  programCount: number,
  dimensions: string[],
  preloaded?: PreloadedLabels,
): number {
  const needed = new Set(dimensions);
  const chunks = Math.ceil(programCount / 80);
  const perProgramDims = (["campaign", "affiliate", "path"] as const).filter(
    (d) => needed.has(d) && !preloaded?.[d],
  ).length;
  const needOfferOrNetwork =
    (needed.has("offer") && !preloaded?.offer) ||
    (needed.has("network") && !preloaded?.network);
  const needLander = needed.has("lander") && !preloaded?.lander;
  const needSource = needed.has("traffic_source") && !preloaded?.traffic_source;
  return perProgramDims * chunks + Number(needOfferOrNetwork) + Number(needLander) + Number(needSource);
}

async function loadLabelLookups(
  db: D1Database,
  userId: string,
  programIds: string[],
  dimensions: string[],
  preloaded?: PreloadedLabels,
): Promise<LabelLookup> {
  const needed = new Set(dimensions);
  const lookup: LabelLookup = { ...preloaded };
  const tasks: Promise<void>[] = [];

  if (needed.has("campaign") && !lookup.campaign && programIds.length > 0) {
    tasks.push(
      (async () => {
        const map = new Map<string, string>();
        for (let i = 0; i < programIds.length; i += 80) {
          const chunk = programIds.slice(i, i + 80);
          const res = await db
            .prepare(`SELECT id, name FROM programs WHERE id IN (${chunk.map(() => "?").join(",")})`)
            .bind(...chunk)
            .all<{ id: string; name: string }>();
          for (const r of res.results) map.set(r.id, r.name);
        }
        lookup.campaign = map;
      })(),
    );
  }
  if (needed.has("affiliate") && !lookup.affiliate && programIds.length > 0) {
    tasks.push(
      (async () => {
        const map = new Map<string, string>();
        for (let i = 0; i < programIds.length; i += 80) {
          const chunk = programIds.slice(i, i + 80);
          const res = await db
            .prepare(
              `SELECT id, name FROM affiliates WHERE program_id IN (${chunk.map(() => "?").join(",")})`,
            )
            .bind(...chunk)
            .all<{ id: string; name: string }>();
          for (const r of res.results) map.set(r.id, r.name);
        }
        lookup.affiliate = map;
      })(),
    );
  }
  if ((needed.has("offer") && !lookup.offer) || (needed.has("network") && !lookup.network)) {
    tasks.push(
      (async () => {
        const offerMap = new Map<string, string>();
        const netMap = new Map<string, { networkId: string | null; networkName: string | null }>();
        const res = await db
          .prepare(
            `SELECT o.id, o.name, o.network_id, nw.name AS network_name
             FROM offers o
             LEFT JOIN affiliate_networks nw ON nw.id = o.network_id
             WHERE o.user_id = ?`,
          )
          .bind(userId)
          .all<{ id: string; name: string; network_id: string | null; network_name: string | null }>();
        for (const r of res.results) {
          offerMap.set(r.id, r.name);
          netMap.set(r.id, { networkId: r.network_id, networkName: r.network_name });
        }
        if (needed.has("offer") && !lookup.offer) lookup.offer = offerMap;
        if (needed.has("network") && !lookup.network) lookup.network = netMap;
      })(),
    );
  }
  if (needed.has("lander") && !lookup.lander) {
    tasks.push(
      (async () => {
        const map = new Map<string, string>();
        const res = await db
          .prepare("SELECT id, name FROM landers WHERE user_id = ?")
          .bind(userId)
          .all<{ id: string; name: string }>();
        for (const r of res.results) map.set(r.id, r.name);
        lookup.lander = map;
      })(),
    );
  }
  if (needed.has("path") && !lookup.path && programIds.length > 0) {
    tasks.push(
      (async () => {
        const map = new Map<string, string>();
        for (let i = 0; i < programIds.length; i += 80) {
          const chunk = programIds.slice(i, i + 80);
          const res = await db
            .prepare(
              `SELECT pa.id, pa.name
               FROM paths pa
               JOIN rotations rot ON rot.id = pa.rotation_id
               WHERE rot.program_id IN (${chunk.map(() => "?").join(",")})`,
            )
            .bind(...chunk)
            .all<{ id: string; name: string }>();
          for (const r of res.results) map.set(r.id, r.name);
        }
        lookup.path = map;
      })(),
    );
  }
  if (needed.has("traffic_source") && !lookup.traffic_source) {
    tasks.push(
      (async () => {
        const map = new Map<string, string>();
        const res = await db
          .prepare("SELECT id, name FROM traffic_sources WHERE user_id = ?")
          .bind(userId)
          .all<{ id: string; name: string }>();
        for (const r of res.results) map.set(r.id, r.name);
        lookup.traffic_source = map;
      })(),
    );
  }

  await Promise.all(tasks);
  return lookup;
}

function mapSingleDimKeyAndLabel(
  dim: string,
  rawKey: string | null,
  lookup: LabelLookup,
): { key: string | null; label: string | null } {
  const key = rawKey === "" ? null : rawKey;
  if (dim === "network") {
    if (!key) return { key: null, label: null };
    const hit = lookup.network?.get(key);
    return { key: hit?.networkId ?? null, label: hit?.networkName ?? null };
  }
  if (dim === "asn") {
    return { key, label: key ? `AS${key}` : null };
  }
  if (dim === "campaign") return { key, label: key ? (lookup.campaign?.get(key) ?? null) : null };
  if (dim === "affiliate") return { key, label: key ? (lookup.affiliate?.get(key) ?? null) : null };
  if (dim === "offer") return { key, label: key ? (lookup.offer?.get(key) ?? null) : null };
  if (dim === "lander") return { key, label: key ? (lookup.lander?.get(key) ?? null) : null };
  if (dim === "path") return { key, label: key ? (lookup.path?.get(key) ?? null) : null };
  if (dim === "traffic_source") {
    return { key, label: key ? (lookup.traffic_source?.get(key) ?? null) : null };
  }
  return { key, label: null };
}

function mapKeyAndLabel(
  dims: string[],
  rawKey: string | null,
  lookup: LabelLookup,
): { key: string | null; label: string | null } {
  if (dims.length === 1) {
    return mapSingleDimKeyAndLabel(dims[0]!, rawKey, lookup);
  }
  let parts: Array<string | null>;
  try {
    const parsed = JSON.parse(rawKey ?? "[]") as unknown[];
    parts = dims.map((_, i) => (parsed[i] == null || parsed[i] === "" ? null : String(parsed[i])));
  } catch {
    parts = dims.map(() => null);
  }
  const mappedKeys: Array<string | null> = [];
  const mappedLabels: Array<string | null> = [];
  for (let i = 0; i < dims.length; i++) {
    const mapped = mapSingleDimKeyAndLabel(dims[i]!, parts[i] ?? null, lookup);
    mappedKeys.push(mapped.key);
    mappedLabels.push(mapped.label);
  }
  return {
    key: JSON.stringify(mappedKeys),
    label: JSON.stringify(mappedLabels),
  };
}

/** Waits for all promises to settle before rethrowing the first rejection so parallel reads never dangle. */
export async function settleAll<T extends readonly Promise<unknown>[]>(
  promises: T,
): Promise<{ -readonly [K in keyof T]: Awaited<T[K]> }> {
  const results = await Promise.allSettled(promises);
  const firstRejected = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
  if (firstRejected) throw firstRejected.reason;
  return results.map((r) => (r as PromiseFulfilledResult<unknown>).value) as {
    -readonly [K in keyof T]: Awaited<T[K]>;
  };
}

const BATCHABLE_SINGLE_WAE_DIMS = new Set([
  "campaign",
  "date",
  "week",
  "month",
  "hour",
  "weekday",
  "device_type",
  "uniqueness",
  "bot",
]);

/**
 * Executes WAE + R2 grouped click queries for all programs in `plan` and returns
 * per-program `GroupedClickRow[]` ready to merge directly into `getGroupedReport`.
 */
export async function queryTieredExtraGroupedClicks(
  env: Env,
  userId: string,
  plan: TieredClickPlan,
  by: string,
  options: {
    then_by?: string[];
    tz_offset_minutes?: number;
    preloaded_labels?: PreloadedLabels;
    rollup_cache?: RollupCache;
  },
): Promise<Array<{ programId: string; rows: GroupedClickRow[] }>> {
  if (!plan.hasNonD1Data) return [];

  const allDims = [by, ...(options.then_by ?? [])];
  // WAE and R2 store offer_id; query 'offer' and remap to network_id afterwards.
  const storageDims = allDims.map((d) => (d === "network" ? "offer" : d));
  const storageBy = storageDims[0]!;
  const storageThenBy = storageDims.length > 1 ? storageDims.slice(1) : undefined;
  const tzOffset = options.tz_offset_minutes ?? 0;

  const programIds = [...plan.byProgram.keys()];
  const lookupPromise = loadLabelLookups(
    env.DB,
    userId,
    programIds,
    allDims,
    options.preloaded_labels,
  );

  // Per program: raw key -> merged bucket. Merge each completed read immediately so large reports
  // do not retain one full map per archived day or WAE chunk until all reads complete.
  const rawByProgram = new Map<string, Map<string | null, ClickAggregateBucket>>();
  const mergeRaw = (programId: string, map: Map<string | null, ClickAggregateBucket>) => {
    let acc = rawByProgram.get(programId);
    if (!acc) {
      acc = new Map();
      rawByProgram.set(programId, acc);
    }
    for (const [rawKey, delta] of map) {
      let bucket = acc.get(rawKey);
      if (!bucket) {
        bucket = emptyBucket();
        acc.set(rawKey, bucket);
      }
      addBucket(bucket, delta);
    }
  };
  const waeTasks: Promise<void>[] = [];
  const canBatchWae = !storageThenBy?.length && BATCHABLE_SINGLE_WAE_DIMS.has(storageBy);

  if (canBatchWae) {
    const groups = new Map<string, { from: number; to: number; programIds: string[] }>();
    for (const part of plan.byProgram.values()) {
      for (const wr of part.waeRanges) {
        const key = `${wr.from}:${wr.to}`;
        let group = groups.get(key);
        if (!group) {
          group = { from: wr.from, to: wr.to, programIds: [] };
          groups.set(key, group);
        }
        group.programIds.push(part.programId);
      }
    }
    for (const group of groups.values()) {
      waeTasks.push(
        queryWaeGroupedClicksBatch(
          env,
          group.programIds,
          storageBy,
          group.from,
          group.to,
          tzOffset,
        ).then((byProgram) => {
          for (const [programId, map] of byProgram) mergeRaw(programId, map);
        }),
      );
    }
  } else {
    for (const part of plan.byProgram.values()) {
      for (const wr of part.waeRanges) {
        waeTasks.push(
          queryWaeGroupedClicks(
            env,
            part.programId,
            storageBy,
            wr.from,
            wr.to,
            tzOffset,
            storageThenBy,
          ).then((map) => {
            mergeRaw(part.programId, map);
          }),
        );
      }
    }
  }

  // Give each worker one campaign-day so the rollup and raw archive read limits apply across
  // the entire report, while keeping the raw limiter scoped to this call (never module-global).
  const days = [...plan.byProgram.values()].flatMap((part) => part.r2Days);
  const rawLimiter = createConcurrencyLimiter(R2_RAW_READ_CONCURRENCY);
  const archived = mapConcurrent(days, R2_READ_CONCURRENCY, async (day) => {
    const range = plan.byProgram.get(day.program_id)?.effectiveRange;
    if (!range) return;
    const map = await queryR2ArchivedGroupedClicks(
      env,
      [day],
      storageBy,
      range.from,
      range.to,
      tzOffset,
      storageThenBy,
      rawLimiter,
      options.rollup_cache,
    );
    mergeRaw(day.program_id, map);
  });
  const [lookup] = await settleAll([lookupPromise, ...waeTasks, archived] as const);

  const perProgramBuckets = new Map<
    string,
    Map<string, { key: string | null; label: string | null; bucket: ClickAggregateBucket }>
  >();
  for (const [programId, raw] of rawByProgram) {
    for (const [rawKey, delta] of raw) {
      const mapped = mapKeyAndLabel(allDims, rawKey, lookup);
      const mapKey = mapped.key ?? "\u0000";
      let pMap = perProgramBuckets.get(programId);
      if (!pMap) {
        pMap = new Map();
        perProgramBuckets.set(programId, pMap);
      }
      let entry = pMap.get(mapKey);
      if (!entry) {
        entry = { key: mapped.key, label: mapped.label, bucket: emptyBucket() };
        pMap.set(mapKey, entry);
      }
      entry.label ??= mapped.label;
      addBucket(entry.bucket, delta);
    }
  }

  const out: Array<{ programId: string; rows: GroupedClickRow[] }> = [];
  for (const [programId, pMap] of perProgramBuckets) {
    const rows: GroupedClickRow[] = [];
    for (const entry of pMap.values()) {
      rows.push({
        k: entry.key,
        label: entry.label,
        clicks: entry.bucket.clicks,
        unique_clicks: entry.bucket.unique_clicks,
        bot_clicks: entry.bucket.bots,
        lp_clicks: entry.bucket.lp_clicks,
        cost: entry.bucket.click_cost_cents,
      });
    }
    if (rows.length > 0) out.push({ programId, rows });
  }
  return out;
}

/**
 * Queries WAE + R2 click cost grouped by local day for imported-spend replacement (`listCampaignReports`).
 * Returns per-program replaced click cost cents across `dates` (the days with imported spend).
 */
export async function queryTieredImportedDayClickCosts(
  env: Env,
  plan: TieredClickPlan,
  datesByProgram: Map<string, Set<string>>,
  tzOffsetMinutes?: number,
  rollupCache?: RollupCache,
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (!plan.hasNonD1Data) return out;
  const tz = tzOffsetMinutes ?? 0;

  const days: ArchiveDayRow[] = [];
  const waeGroups = new Map<string, { from: number; to: number; programIds: string[] }>();
  for (const [programId, dates] of datesByProgram) {
    if (dates.size === 0) continue;
    const part = plan.byProgram.get(programId);
    if (!part || !part.effectiveRange) continue;

    for (const wr of part.waeRanges) {
      const key = `${wr.from}:${wr.to}`;
      let group = waeGroups.get(key);
      if (!group) {
        group = { from: wr.from, to: wr.to, programIds: [] };
        waeGroups.set(key, group);
      }
      group.programIds.push(programId);
    }

    for (const day of part.r2Days) {
      // A UTC partition can cover two local dates, including fractional offsets.
      const from = Math.max(part.effectiveRange.from, utcDayStartMs(day.day));
      const to = Math.min(part.effectiveRange.to, utcDayEndMs(day.day));
      if (
        from <= to &&
        (dates.has(utcDayString(from + tz * 60_000)) || dates.has(utcDayString(to + tz * 60_000)))
      ) {
        days.push(day);
      }
    }
  }

  const tasks = [...waeGroups.values()].map((group) =>
    queryWaeDayClickCostsBatch(env, group.programIds, group.from, group.to, tz).then(
      (costByProgram) => {
        for (const [programId, byDay] of costByProgram) {
          const dates = datesByProgram.get(programId);
          if (!dates) continue;
          let sum = 0;
          for (const [day, cents] of byDay) {
            if (dates.has(day)) sum += cents;
          }
          if (sum !== 0) out.set(programId, (out.get(programId) ?? 0) + sum);
        }
      },
    ),
  );

  const rawLimiter = createConcurrencyLimiter(R2_RAW_READ_CONCURRENCY);
  const archived = mapConcurrent(days, R2_READ_CONCURRENCY, async (row) => {
    const programId = row.program_id;
    const range = plan.byProgram.get(programId)!.effectiveRange!;
    const dates = datesByProgram.get(programId)!;
    const byDay = await queryR2ArchivedDayClickCosts(
      env,
      [row],
      range.from,
      range.to,
      tz,
      rawLimiter,
      rollupCache,
    );
    for (const [day, cents] of byDay) {
      if (cents && dates.has(day)) out.set(programId, (out.get(programId) ?? 0) + cents);
    }
  });
  await settleAll([...tasks, archived] as const);
  return out;
}

/**
 * Returns per-affiliate all-time clicks & bots from WAE + R2 and the exact D1 ranges still needed
 * for `getProgramStats`.
 */
export async function queryTieredAffiliateTotals(
  env: Env,
  programId: string,
): Promise<{
  d1Ranges: TimeInterval[];
  excludeMaterializedWae: boolean;
  extraByAffiliate: Map<string, { clicks: number; bots: number }>;
}> {
  if (!hasTieredClickStorage(env)) {
    return { d1Ranges: [], excludeMaterializedWae: true, extraByAffiliate: new Map() };
  }

  const plan = await loadTieredClickPlan(env, [programId], new Map([[programId, null]]), {
    rollupDim: "affiliate",
  });
  const part = plan.byProgram.get(programId);
  if (!part) {
    return {
      d1Ranges: [],
      excludeMaterializedWae: true,
      extraByAffiliate: new Map(),
    };
  }

  const extra = new Map<string, { clicks: number; bots: number }>();
  const merge = (m: Map<string, { clicks: number; bots: number }>) => {
    for (const [affId, v] of m) {
      const cur = extra.get(affId) ?? { clicks: 0, bots: 0 };
      cur.clicks += v.clicks;
      cur.bots += v.bots;
      extra.set(affId, cur);
    }
  };

  const [waeMaps, r2Map] = await Promise.all([
    Promise.all(part.waeRanges.map((wr) => queryWaeAffiliateTotals(env, programId, wr.from, wr.to))),
    part.r2Days.length > 0
      ? queryR2ArchivedAffiliateTotals(env, part.r2Days)
      : Promise.resolve(new Map<string, { clicks: number; bots: number }>()),
  ]);

  for (const waeMap of waeMaps) merge(waeMap);
  merge(r2Map);

  return {
    d1Ranges: part.d1Ranges,
    excludeMaterializedWae: true,
    extraByAffiliate: extra,
  };
}

/**
 * Returns WAE + R2 creative click stats and the exact unpruned D1 ranges for `creativeClickStats`.
 */
export async function queryTieredCreativeClicks(
  env: Env,
  programId: string,
  slot: string | null,
  d1Bound: TimeInterval | null,
  range: { from?: number; to?: number },
): Promise<{
  d1Ranges: TimeInterval[];
  excludeMaterializedWae: boolean;
  effectiveRange: TimeInterval | null;
  extraRows: Array<{ k: string | null; clicks: number; bot_clicks: number; cost: number }>;
}> {
  if (!hasTieredClickStorage(env)) {
    return {
      d1Ranges: d1Bound ? [d1Bound] : [],
      excludeMaterializedWae: false,
      effectiveRange: d1Bound,
      extraRows: [],
    };
  }

  const plan = await loadTieredClickPlan(env, [programId], new Map([[programId, d1Bound]]), {
    from: range.from,
    to: range.to,
    preferD1ForUnprunedRaw: slot != null,
    allowUnprunedD1PartialRead: true,
    rollupDim: slot == null ? "creative_id" : undefined,
  });
  const part = plan.byProgram.get(programId);
  if (!part) {
    return {
      d1Ranges: [],
      excludeMaterializedWae: plan.excludeMaterializedWae,
      effectiveRange: null,
      extraRows: [],
    };
  }
  if (!plan.hasNonD1Data) {
    return {
      d1Ranges: part.d1Ranges,
      excludeMaterializedWae: plan.excludeMaterializedWae,
      effectiveRange: part.effectiveRange,
      extraRows: [],
    };
  }

  const merged = new Map<string, { k: string | null; clicks: number; bot_clicks: number; cost: number }>();
  const addMap = (m: Map<string, { clicks: number; bots: number; cost_cents: number }>) => {
    for (const [rawKey, v] of m) {
      const k = rawKey === "" ? null : rawKey;
      const mk = k ?? "\u0000";
      const cur = merged.get(mk) ?? { k, clicks: 0, bot_clicks: 0, cost: 0 };
      cur.clicks += v.clicks;
      cur.bot_clicks += v.bots;
      cur.cost += v.cost_cents;
      merged.set(mk, cur);
    }
  };

  const [waeMaps, r2Map] = await Promise.all([
    Promise.all(
      part.waeRanges.map((wr) => queryWaeCreativeClicks(env, programId, slot, wr.from, wr.to)),
    ),
    part.r2Days.length > 0 && part.effectiveRange
      ? queryR2ArchivedCreativeClicks(
          env,
          part.r2Days,
          slot,
          part.effectiveRange.from,
          part.effectiveRange.to,
        )
      : Promise.resolve(new Map<string, { clicks: number; bots: number; cost_cents: number }>()),
  ]);

  for (const waeMap of waeMaps) addMap(waeMap);
  addMap(r2Map);

  return {
    d1Ranges: part.d1Ranges,
    excludeMaterializedWae: plan.excludeMaterializedWae,
    effectiveRange: part.effectiveRange,
    extraRows: [...merged.values()],
  };
}

/** Looks up converted click IDs in D1 `conversions` for a batch of click IDs. */
async function findConvertedClickIds(db: D1Database, clickIds: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  if (clickIds.length === 0) return out;
  for (let i = 0; i < clickIds.length; i += 80) {
    const chunk = clickIds.slice(i, i + 80);
    const res = await db
      .prepare(
        `SELECT DISTINCT click_id FROM conversions WHERE click_id IN (${chunk.map(() => "?").join(",")})`,
      )
      .bind(...chunk)
      .all<{ click_id: string }>();
    for (const r of res.results) out.add(r.click_id);
  }
  return out;
}

/** Loads affiliate code/name map for a program. */
async function programAffiliateInfo(
  db: D1Database,
  programId: string,
): Promise<Map<string, { code: string; name: string }>> {
  const res = await db
    .prepare("SELECT id, code, name FROM affiliates WHERE program_id = ?")
    .bind(programId)
    .all<{ id: string; code: string; name: string }>();
  return new Map(res.results.map((a) => [a.id, { code: a.code, name: a.name }]));
}

/**
 * Queries the click log across WAE + unpruned D1 + R2 raw archives in descending timestamp order,
 * preserving exact pagination (`limit` / `offset`) and `converted` flags.
 */
type ClickLogSegment =
  | { kind: "wae"; from: number; to: number; legacyR2Day?: ArchiveDayRow }
  | { kind: "d1"; from: number; to: number }
  | { kind: "r2"; from: number; to: number; dayRow: ArchiveDayRow; isFullDay: boolean };

function buildOrderedClickLogSegments(part: ProgramClickPartition): ClickLogSegment[] {
  const segments: ClickLogSegment[] = [];
  const fullR2Days = part.r2Days.filter((d) => !d.legacyOnly);
  const legacyR2Days = part.r2Days.filter((d) => d.legacyOnly);

  // Split WAE ranges at any overlapping legacyOnly R2 day boundaries so each overlapping day
  // is a single disjoint segment that merges WAE signed clicks and R2 ordinary clicks in order.
  for (const wr of part.waeRanges) {
    let remaining: TimeInterval[] = [{ from: wr.from, to: wr.to }];
    for (const dayRow of legacyR2Days) {
      const ds = utcDayStartMs(dayRow.day);
      const de = utcDayEndMs(dayRow.day);
      const nextRemaining: TimeInterval[] = [];
      for (const piece of remaining) {
        const overlap = intersectInterval(piece, { from: ds, to: de });
        if (!overlap) {
          nextRemaining.push(piece);
          continue;
        }
        segments.push({ kind: "wae", from: overlap.from, to: overlap.to, legacyR2Day: dayRow });
        nextRemaining.push(...subtractIntervals(piece, [overlap]));
      }
      remaining = nextRemaining;
    }
    for (const piece of remaining) segments.push({ kind: "wae", from: piece.from, to: piece.to });
  }

  const coveredByRemote: TimeInterval[] = [
    ...part.waeRanges,
    ...part.r2Days.map((d) => ({ from: utcDayStartMs(d.day), to: utcDayEndMs(d.day) })),
  ];
  for (const r of part.d1Ranges) {
    for (const range of subtractIntervals(r, coveredByRemote)) segments.push({ kind: "d1", ...range });
  }
  if (part.effectiveRange) {
    for (const dayRow of fullR2Days) {
      const ds = utcDayStartMs(dayRow.day);
      const de = utcDayEndMs(dayRow.day);
      const from = Math.max(part.effectiveRange.from, ds);
      const to = Math.min(part.effectiveRange.to, de);
      if (to >= from) {
        segments.push({
          kind: "r2",
          from,
          to,
          dayRow,
          isFullDay: from === ds && to === de,
        });
      }
    }
    // Any portion of a legacyOnly R2 day not covered by WAE (e.g., pre-cutover hours before
    // cutover_at or a pre-cutover-only query) is emitted as a standalone R2 segment.
    for (const dayRow of legacyR2Days) {
      const ds = utcDayStartMs(dayRow.day);
      const de = utcDayEndMs(dayRow.day);
      const from = Math.max(part.effectiveRange.from, ds);
      const to = Math.min(part.effectiveRange.to, de);
      if (to < from) continue;
      for (const piece of subtractIntervals({ from, to }, part.waeRanges)) {
        segments.push({
          kind: "r2",
          from: piece.from,
          to: piece.to,
          dayRow,
          isFullDay: false,
        });
      }
    }
  }
  // Supplemental D1 rows are merged inside the corresponding WAE or R2 segment. Sorting by `to DESC`
  // guarantees exact chronological order across WAE, unpruned D1, and archived R2 days
  // even around the 88d WAE vs 90d D1 retention boundary.
  segments.sort((a, b) => b.to - a.to || b.from - a.from);
  return segments;
}

type LogKey = Pick<ArchivedRawClick, "created_at" | "id">;

function newestFirst(a: LogKey, b: LogKey) {
  return b.created_at - a.created_at || b.id.localeCompare(a.id);
}

// Archive parts may overlap, including at the same millisecond. Keep only the next
// window across parts and use its final key to continue without retaining skipped rows.
async function* readR2DayClicksDesc(
  env: Env,
  dayRow: ArchiveDayRow,
  from: number,
  to: number,
  requested: number,
): AsyncGenerator<ArchivedRawClick[]> {
  if (!env.CLICKS_ARCHIVE) return;
  let rawKeys: string[];
  try {
    rawKeys = JSON.parse(dayRow.raw_keys_json) as string[];
  } catch {
    return;
  }
  type Part = { key: string; newest?: LogKey; oldest?: LogKey };
  // Writers normally append parts oldest first. Bounds learned on the first pass
  // let later windows skip exhausted parts and parts entirely below the cutoff.
  let parts: Part[] = rawKeys.reverse().map(key => ({ key }));
  let cursor: LogKey | undefined;
  while (requested > 0 && parts.length) {
    const take = Math.min(requested, 4096);
    let window: ArchivedRawClick[] = [];
    for (const part of parts) {
      if (part.newest && window.length === take && newestFirst(part.newest, window[take - 1]!) >= 0) break;
      const rows = await readGzipNdjson<ArchivedRawClick>(
        env.CLICKS_ARCHIVE,
        part.key,
        false,
        Boolean(dayRow.legacyOnly),
      );
      const matches = rows.filter(c =>
        !c.lp_only &&
        (!dayRow.legacyOnly || !c.id.startsWith("clk_w_")) &&
        c.created_at >= from &&
        c.created_at <= to &&
        (!cursor || newestFirst(c, cursor) > 0),
      );
      if (!matches.length) continue;
      matches.sort(newestFirst);
      const first = matches[0]!;
      const last = matches[matches.length - 1]!;
      part.newest = { created_at: first.created_at, id: first.id };
      part.oldest = { created_at: last.created_at, id: last.id };
      // Once bounds are known, a non-overlapping leading part can be drained
      // directly. This avoids re-reading it for each CSV page or deep offset.
      if (part === parts[0] && (!parts[1] || (parts[1].newest && newestFirst(last, parts[1].newest) < 0))) {
        window = matches.slice(0, requested);
        break;
      }
      window = window.concat(matches.slice(0, take)).sort(newestFirst).slice(0, take);
    }
    if (!window.length) return;
    yield window;
    requested -= window.length;
    const last = window[window.length - 1]!;
    cursor = { created_at: last.created_at, id: last.id };
    parts = parts.filter(p => p.oldest && newestFirst(p.oldest, last) > 0)
      .sort((a, b) => newestFirst(a.newest!, b.newest!));
  }
}

type RemoteSegment = Exclude<ClickLogSegment, { kind: "d1" }>;

function hasD1Overlap(part: ProgramClickPartition, seg: RemoteSegment) {
  return part.d1Ranges.some(range => range.from <= seg.to && range.to >= seg.from);
}

async function* waeLogPages(env: Env, programId: string, from: number, to: number, requested: number, start = 0) {
  for (let offset = start; offset < start + requested;) {
    const limit = Math.min(2000, start + requested - offset);
    const rows = await queryWaeClickLog(env, programId, { from, to, limit, offset });
    if (!rows.length) return;
    yield rows;
    offset += rows.length;
    if (rows.length < limit) return;
  }
}

async function* mergeLogStreams(
  aGen: AsyncGenerator<ArchivedRawClick[]>,
  bGen: AsyncGenerator<ArchivedRawClick[]>,
  requested: number,
): AsyncGenerator<ArchivedRawClick[]> {
  let aBuf: ArchivedRawClick[] = [];
  let bBuf: ArchivedRawClick[] = [];
  let ai = 0;
  let bi = 0;
  let aDone = false;
  let bDone = false;
  const nextA = async () => {
    while (ai >= aBuf.length && !aDone) {
      const r = await aGen.next();
      if (r.done) aDone = true;
      else { aBuf = r.value; ai = 0; }
    }
    return ai < aBuf.length ? aBuf[ai] : undefined;
  };
  const nextB = async () => {
    while (bi >= bBuf.length && !bDone) {
      const r = await bGen.next();
      if (r.done) bDone = true;
      else { bBuf = r.value; bi = 0; }
    }
    return bi < bBuf.length ? bBuf[bi] : undefined;
  };
  let out: ArchivedRawClick[] = [];
  while (requested > 0) {
    const a = await nextA();
    const b = await nextB();
    if (!a && !b) break;
    if (a && (!b || newestFirst(a, b) <= 0)) {
      out.push(a);
      ai++;
    } else {
      out.push(b!);
      bi++;
    }
    requested--;
    if (out.length === 1000) {
      yield out;
      out = [];
    }
  }
  if (out.length) yield out;
}

async function* remoteLogPages(env: Env, programId: string, seg: RemoteSegment, requested: number, start = 0) {
  if (seg.kind === "r2") {
    yield* readR2DayClicksDesc(env, seg.dayRow, seg.from, seg.to, requested);
    return;
  }
  if (seg.legacyR2Day) {
    yield* mergeLogStreams(
      waeLogPages(env, programId, seg.from, seg.to, requested, start),
      readR2DayClicksDesc(env, seg.legacyR2Day, seg.from, seg.to, requested),
      requested,
    );
    return;
  }
  yield* waeLogPages(env, programId, seg.from, seg.to, requested, start);
}

// Merge the sparse D1 side before applying either a log offset or an export cap.
async function* mergedLogPages(
  env: Env, programId: string, seg: RemoteSegment, requested: number, overlap: boolean, start = 0,
  localMaxRowId?: number,
): AsyncGenerator<ArchivedRawClick[]> {
  const remote = remoteLogPages(env, programId, seg, requested, start);
  if (!overlap) {
    yield* remote;
    return;
  }
  const predicate = "local_only = 1";
  let pending: ArchivedRawClick[] = [];
  let next = 0;
  let exhausted = false;
  let buffer: ArchivedRawClick[] = [];
  async function peek() {
    if (next === pending.length && !exhausted) {
      const last = pending.at(-1);
      const limit = Math.min(1000, requested);
      pending = (await env.DB.prepare(
        `SELECT id, program_id, affiliate_id, ip, user_agent, created_at, lander_id, offer_id, path_id
         FROM converted_clicks WHERE program_id = ? AND created_at BETWEEN ? AND ? AND ${predicate}
           ${localMaxRowId == null ? "" : "AND rowid <= ?"}
           ${last ? "AND (created_at, id) < (?, ?)" : ""}
         ORDER BY created_at DESC, id DESC LIMIT ?`,
      ).bind(programId, seg.from, seg.to, ...(localMaxRowId == null ? [] : [localMaxRowId]), ...(last ? [last.created_at, last.id] : []), limit)
        .all<ArchivedRawClick>()).results;
      next = 0;
      exhausted = pending.length < limit;
    }
    return pending[next];
  }
  for await (const rows of remote) {
    for (const row of rows) {
      let local = await peek();
      while (local && newestFirst(local, row) < 0) {
        buffer.push(local);
        next++;
        if (--requested === 0) { yield buffer; return; }
        if (buffer.length === 1000) { yield buffer; buffer = []; }
        local = await peek();
      }
      buffer.push(row);
      if (--requested === 0) { yield buffer; return; }
      if (buffer.length === 1000) { yield buffer; buffer = []; }
    }
  }
  while (requested > 0 && await peek()) {
    buffer.push(pending[next++]!);
    requested--;
    if (buffer.length === 1000) { yield buffer; buffer = []; }
  }
  if (buffer.length) yield buffer;
}

export async function queryTieredClickLog(
  env: Env,
  programId: string,
  page: { limit?: number; offset?: number; from?: number; to?: number },
): Promise<ClickLogRow[] | null> {
  if (!hasTieredClickStorage(env)) return null;

  const limit = page.limit ?? 50;
  const offset = page.offset ?? 0;

  const plan = await loadTieredClickPlan(env, [programId], new Map([[programId, null]]), {
    from: page.from,
    to: page.to,
  });
  const part = plan.byProgram.get(programId);
  if (!part) return [];

  const affMap = await programAffiliateInfo(env.DB, programId);
  const pageRows: ClickLogRow[] = [];

  // Translate global (offset, limit) across chronologically ordered disjoint segments
  // (WAE, D1, and R2 sorted newest -> oldest by timestamp) so deep pagination never truncates
  // and retention-boundary transitions stay strictly chronological.
  const segments = buildOrderedClickLogSegments(part);
  let remainingOffset = offset;
  let remainingLimit = limit;

  for (const seg of segments) {
    if (remainingLimit <= 0) break;

    const overlap = seg.kind !== "d1" && hasD1Overlap(part, seg);
    if (seg.kind === "wae" && !overlap && !seg.legacyR2Day) {
      if (remainingOffset + remainingLimit <= 2_000) {
        const waeRows = await queryWaeClickLog(env, programId, {
          from: seg.from,
          to: seg.to,
          limit: remainingOffset + remainingLimit,
          offset: 0,
        });
        if (waeRows.length > remainingOffset) {
          const taken = waeRows.slice(remainingOffset, remainingOffset + remainingLimit);
          for (const r of taken) {
            const aff = affMap.get(r.affiliate_id);
            pageRows.push({
              id: r.id,
              program_id: r.program_id,
              affiliate_id: r.affiliate_id,
              ip: r.ip,
              user_agent: r.user_agent,
              created_at: r.created_at,
              affiliate_name: aff?.name ?? r.affiliate_id,
              affiliate_code: aff?.code ?? "",
              converted: false,
            });
          }
          remainingLimit -= taken.length;
          remainingOffset = 0;
        } else {
          remainingOffset -= waeRows.length;
        }
      } else {
        const waeTotal = await queryWaeClickCount(env, programId, seg.from, seg.to);
        if (remainingOffset >= waeTotal) {
          remainingOffset -= waeTotal;
        } else {
          let waeCursor = remainingOffset;
          while (remainingLimit > 0 && waeCursor < waeTotal) {
            const take = Math.min(2_000, remainingLimit);
            const batch = await queryWaeClickLog(env, programId, {
              from: seg.from,
              to: seg.to,
              limit: take,
              offset: waeCursor,
            });
            if (batch.length === 0) break;
            for (const r of batch) {
              const aff = affMap.get(r.affiliate_id);
              pageRows.push({
                id: r.id,
                program_id: r.program_id,
                affiliate_id: r.affiliate_id,
                ip: r.ip,
                user_agent: r.user_agent,
                created_at: r.created_at,
                affiliate_name: aff?.name ?? r.affiliate_id,
                affiliate_code: aff?.code ?? "",
                converted: false,
              });
            }
            waeCursor += batch.length;
            remainingLimit -= batch.length;
            if (batch.length < take) break;
          }
          remainingOffset = 0;
        }
      }
      continue;
    }

    if (seg.kind === "d1") {
      let rangeOffset = remainingOffset;
      if (remainingOffset > 0) {
        const cntRow = await env.DB.prepare(
          `SELECT COUNT(*) AS n FROM converted_clicks c
           WHERE c.program_id = ? AND c.created_at >= ? AND c.created_at <= ? AND c.local_only = 1`,
        )
          .bind(programId, seg.from, seg.to)
          .first<{ n: number }>();
        const rangeCount = cntRow?.n ?? 0;
        if (remainingOffset >= rangeCount) {
          remainingOffset -= rangeCount;
          continue;
        }
        remainingOffset = 0;
      }
      const { results } = await env.DB.prepare(
        `SELECT
          c.id, c.program_id, c.affiliate_id, c.ip, c.user_agent, c.created_at,
          a.name AS affiliate_name, a.code AS affiliate_code,
          EXISTS(SELECT 1 FROM conversions cv WHERE cv.click_id = c.id) AS converted
        FROM converted_clicks c
        JOIN affiliates a ON a.id = c.affiliate_id
        WHERE c.program_id = ? AND c.created_at >= ? AND c.created_at <= ? AND c.local_only = 1
        ORDER BY c.created_at DESC, c.id DESC
        LIMIT ? OFFSET ?`,
      )
        .bind(programId, seg.from, seg.to, remainingLimit, rangeOffset)
        .all<{
          id: string;
          program_id: string;
          affiliate_id: string;
          ip: string | null;
          user_agent: string | null;
          created_at: number;
          affiliate_name: string;
          affiliate_code: string;
          converted: number;
        }>();
      const rows = results ?? [];
      for (const row of rows) {
        pageRows.push({
          id: row.id,
          program_id: row.program_id,
          affiliate_id: row.affiliate_id,
          ip: row.ip,
          user_agent: row.user_agent,
          created_at: row.created_at,
          affiliate_name: row.affiliate_name,
          affiliate_code: row.affiliate_code,
          converted: Boolean(row.converted),
        });
      }
      remainingLimit -= rows.length;
      continue;
    }

    // Archived or overlapping segments
    if (
      seg.kind === "r2" && !overlap && remainingOffset > 0 &&
      seg.isFullDay &&
      seg.dayRow.source === "d1" &&
      remainingOffset >= seg.dayRow.clicks_count
    ) {
      remainingOffset -= seg.dayRow.clicks_count;
      continue;
    }
    let start = 0;
    let localMaxRowId: number | undefined;
    if (seg.kind === "wae" && overlap && !seg.legacyR2Day && remainingOffset >= 2000) {
      // Even if every local row precedes the requested page, these remote
      // rows must be skipped. Merge the remaining window with all local rows.
      // Freeze the local insertion boundary with the count. A later funnel
      // sample must not displace a remote row already skipped by the seek.
      const snapshot = await env.DB.prepare(`SELECT COUNT(*) AS n, MAX(rowid) AS last_id FROM converted_clicks
        WHERE program_id = ? AND created_at BETWEEN ? AND ? AND local_only = 1`)
        .bind(programId, seg.from, seg.to).first<{ n: number; last_id: number | null }>();
      const local = snapshot?.n ?? 0;
      localMaxRowId = snapshot?.last_id ?? 0;
      const remote = await queryWaeClickCount(env, programId, seg.from, seg.to);
      if (remainingOffset >= remote + local) {
        remainingOffset -= remote + local;
        continue;
      }
      start = Math.max(0, remainingOffset - local);
      remainingOffset -= start;
    }
    for await (const rows of mergedLogPages(env, programId, seg, remainingOffset + remainingLimit, overlap, start, localMaxRowId)) {
      const skip = Math.min(remainingOffset, rows.length);
      remainingOffset -= skip;
      const taken = rows.slice(skip);
      for (const r of taken) {
        const aff = affMap.get(r.affiliate_id);
        pageRows.push({
          id: r.id,
          program_id: r.program_id,
          affiliate_id: r.affiliate_id,
          ip: r.ip ?? null,
          user_agent: r.user_agent ?? null,
          created_at: r.created_at,
          affiliate_name: aff?.name ?? r.affiliate_id,
          affiliate_code: aff?.code ?? "",
          converted: false,
        });
      }
      remainingLimit -= taken.length;
    }
  }

  // Deduplicate defensively and preserve strict descending order.
  const seen = new Set<string>();
  const slice: ClickLogRow[] = [];
  for (const row of pageRows) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    slice.push(row);
  }
  slice.sort(newestFirst);

  // Enrich `converted` flag for WAE / R2 rows in 1 D1 query.
  const toCheck = slice.filter((r) => !r.converted).map((r) => r.id);
  if (toCheck.length > 0) {
    const convertedSet = await findConvertedClickIds(env.DB, toCheck);
    for (const row of slice) {
      if (convertedSet.has(row.id)) row.converted = true;
    }
  }

  return slice;
}

/**
 * Streams click log CSV rows across WAE + unpruned D1 + R2 raw archives in strict descending
 * timestamp order across all disjoint tier segments.
 * Returns `null` when plain D1 export should be used directly.
 */
export async function exportTieredClickLogCsvPages(
  env: Env,
  programId: string,
  filters: { from?: number; to?: number },
  options: { pageSize?: number; maxRows?: number },
): Promise<AsyncGenerator<Array<Array<string | number>>> | null> {
  if (!hasTieredClickStorage(env)) return null;

  const plan = await loadTieredClickPlan(env, [programId], new Map([[programId, null]]), {
    from: filters.from,
    to: filters.to,
  });
  const part = plan.byProgram.get(programId);
  if (!part) return null;

  const pageSize = options.pageSize ?? 2_000;
  const maxRows = options.maxRows ?? 100_000;
  const segments = buildOrderedClickLogSegments(part);

  async function* generate(): AsyncGenerator<Array<Array<string | number>>> {
    const affMap = await programAffiliateInfo(env.DB, programId);
    // Preload converted click IDs for this program in a single D1 query when the program
    // has <= 50k distinct converted clicks in range, avoiding 5-7 chunked D1 queries per 500-row
    // WAE/R2 CSV page (keeps exports well within Cloudflare's 50-query invocation budget).
    let preloadedConverted: Set<string> | null = null;
    if (segments.some((s) => s.kind === "wae" || s.kind === "r2")) {
      const minTs = part?.effectiveRange?.from ?? 0;
      const convRes = await env.DB.prepare(
        "SELECT DISTINCT click_id FROM conversions WHERE program_id = ? AND click_id IS NOT NULL AND created_at >= ? LIMIT 50001",
      )
        .bind(programId, minTs)
        .all<{ click_id: string }>();
      const convRows = convRes.results ?? [];
      if (convRows.length <= 50_000) {
        preloadedConverted = new Set(convRows.map((r) => r.click_id));
      }
    }
    const getConvertedSet = async (ids: string[]): Promise<Set<string>> => {
      if (preloadedConverted) return preloadedConverted;
      return findConvertedClickIds(env.DB, ids);
    };
    let emitted = 0;

    for (const seg of segments) {
      if (emitted >= maxRows) break;

      if (seg.kind === "d1") {
        let after: { created_at: number; row_key: string } | null = null;
        while (emitted < maxRows) {
          const take = Math.min(pageSize, maxRows - emitted);
          const cursorSql: string = after
            ? " AND (c.created_at < ? OR (c.created_at = ? AND c.id < ?))"
            : "";
          const cursorBinds: Array<string | number> = after
            ? [after.created_at, after.created_at, after.row_key]
            : [];
          const res = await env.DB.prepare(
            `SELECT
              c.id AS row_key, c.created_at, a.code AS affiliate_code, a.name AS affiliate_name,
              c.ip, c.lander_id, c.offer_id, c.path_id,
              EXISTS(SELECT 1 FROM conversions cv WHERE cv.click_id = c.id) AS converted
             FROM converted_clicks c
             JOIN affiliates a ON a.id = c.affiliate_id
             WHERE c.program_id = ? AND c.created_at >= ? AND c.created_at <= ? AND c.local_only = 1${cursorSql}
             ORDER BY c.created_at DESC, c.id DESC
             LIMIT ?`,
          )
            .bind(programId, seg.from, seg.to, ...cursorBinds, take)
            .all<{
              row_key: string;
              created_at: number;
              affiliate_code: string;
              affiliate_name: string;
              ip: string | null;
              lander_id: string | null;
              offer_id: string | null;
              path_id: string | null;
              converted: number;
            }>();
          const rows = res.results ?? [];
          if (rows.length === 0) break;
          yield rows.map((row) => [
            row.row_key,
            new Date(row.created_at).toISOString(),
            row.affiliate_code,
            row.affiliate_name,
            row.ip ?? "",
            row.lander_id ?? "",
            row.offer_id ?? "",
            row.path_id ?? "",
            row.converted ? "yes" : "no",
          ]);
          emitted += rows.length;
          if (rows.length < take) break;
          const last = rows[rows.length - 1]!;
          after = { created_at: last.created_at, row_key: last.row_key };
        }
        continue;
      }

      for await (const rows of mergedLogPages(env, programId, seg, maxRows - emitted, hasD1Overlap(part!, seg))) {
        for (let i = 0; i < rows.length; i += pageSize) {
          const slice = rows.slice(i, i + pageSize);
          const convertedSet = await getConvertedSet(slice.map((c) => c.id));
          yield slice.map((c) => {
            const aff = affMap.get(c.affiliate_id);
            return [
              c.id,
              new Date(c.created_at).toISOString(),
              aff?.code ?? "",
              aff?.name ?? c.affiliate_id,
              c.ip ?? "",
              c.lander_id ?? "",
              c.offer_id ?? "",
              c.path_id ?? "",
              convertedSet.has(c.id) ? "yes" : "no",
            ];
          });
          emitted += slice.length;
        }
      }
    }
  }

  return generate();
}
