/**
 * Tiered click query orchestrator: seamlessly combines D1 (unpruned pre-cutover / hot D1),
 * Workers Analytics Engine (fast last-90-day hot window), and R2 (lossless >90-day daily
 * rollups & compressed raw NDJSON logs) with strict disjoint partitioning (zero double-counting,
 * zero data loss).
 */

import type { ClickLogRow, Env } from "../types";
import {
  createConcurrencyLimiter,
  d1PruneAfterDays,
  firstRefreshableWaeDay,
  mapConcurrent,
  R2_RAW_READ_CONCURRENCY,
  R2_READ_CONCURRENCY,
  queryR2ArchivedAffiliateTotals,
  queryR2ArchivedCreativeClicks,
  queryR2ArchivedDayClickCosts,
  queryR2ArchivedGroupedClicks,
  readGzipNdjson,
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
  queryWaeAffiliateTotals,
  queryWaeClickCount,
  queryWaeClickLog,
  queryWaeCreativeClicks,
  queryWaeDayClickCosts,
  queryWaeGroupedClicks,
  resolveClickStorageMode,
  type ClickAggregateBucket,
} from "./wae-clicks";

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
  mode: "d1" | "hybrid" | "wae";
  state: StorageState;
  waeHotStartMs: number | null;
  byProgram: Map<string, ProgramClickPartition>;
  /** True if any program needs WAE or R2 reads (or D1 pruning exclusions). */
  hasNonD1Data: boolean;
  /** True if D1 scans should exclude materialized WAE converted clicks (`clk_w_...`). */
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

/** Fast check: returns false when neither R2 archive nor WAE reads are active (zero overhead in D1-only mode). */
export function hasTieredClickStorage(env?: Env): boolean {
  if (!env) return false;
  if (env.CLICKS_ARCHIVE) return true;
  return resolveClickStorageMode(env) === "wae" && isWaeReadReady(env);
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

function parseOverflowDims(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/**
 * Loads `click_storage_state` + `click_archive_days` for `programIds` and partitions
 * each program's click range into strictly disjoint D1, WAE, and R2 slices.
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
    /** Read-only callers may route partial-day bounds on unpruned pre-archived days to D1; write callers (cost updates) must NOT skip R2. */
    allowUnprunedD1PartialRead?: boolean;
    /** Single rollup dimension requested by a read-only caller; if a day overflowed this dimension, stay on intact unpruned D1 instead of scanning raw R2 parts. */
    rollupDim?: string;
  } = {},
): Promise<TieredClickPlan> {
  const mode = env ? resolveClickStorageMode(env) : "d1";
  const now = opts.now ?? Date.now();
  const emptyState: StorageState = { cutover_at: null, wae_billing_synced_at: null };
  const byProgram = new Map<string, ProgramClickPartition>();

  if (!env || !hasTieredClickStorage(env) || programIds.length === 0) {
    for (const programId of programIds) {
      const b = programBounds.get(programId) ?? null;
      byProgram.set(programId, {
        programId,
        d1Ranges: b ? [b] : [],
        waeRanges: [],
        r2Days: [],
        effectiveRange: b,
      });
    }
    return {
      active: false,
      mode,
      state: emptyState,
      waeHotStartMs: null,
      byProgram,
      hasNonD1Data: false,
      excludeMaterializedWae: false,
    };
  }

  let state: StorageState = emptyState;
  const samples = new Map<string, TimeInterval>();
  const fallback = new Map<string, TimeInterval>();
  const archivedByProgram = new Map<string, Array<ArchiveDayRow & { d1_intact?: number; d1_pruned?: number }>>();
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
          `SELECT a.*,
                  CASE WHEN d.last_attempt = -2 THEN 1 ELSE 0 END AS d1_intact,
                  CASE WHEN d.last_attempt = -1 THEN 1 ELSE 0 END AS d1_pruned
           FROM click_archive_days a
           LEFT JOIN d1_click_days d ON d.program_id = a.program_id AND d.day = a.day
           WHERE ${conds.join(" AND ")} ORDER BY a.day ASC`,
        ).bind(...binds),
      );
    }
    // Seek the two endpoints in each partial index instead of scanning click
    // history. Only metadata belongs in this batch, even for all-time reports.
    const bounds = (predicate: string) => {
      const endpoint = (order: "ASC" | "DESC") =>
        `(SELECT created_at FROM clicks WHERE program_id = ids.value
          AND created_at BETWEEN ? AND ? AND ${predicate} ORDER BY created_at ${order} LIMIT 1)`;
      const from = opts.from ?? 0;
      const to = opts.to ?? now;
      return env.DB.prepare(
        `SELECT ids.value AS program_id, ${endpoint("ASC")} AS lo, ${endpoint("DESC")} AS hi
         FROM json_each(?) ids`,
      ).bind(from, to, from, to, JSON.stringify(programIds));
    };
    stmts.push(bounds("user_agent = 'Capve Funnel Test'"));
    if (mode === "wae") {
      stmts.push(bounds(`substr(id, 1, 6) != 'clk_w_'
        AND created_at >= (SELECT cutover_at FROM click_storage_state WHERE id = 1)`));
    }
    const responses = await env.DB.batch(stmts);
    const readBounds = (target: Map<string, TimeInterval>) => {
      for (const r of responses.pop()!.results as { program_id: string; lo: number | null; hi: number | null }[]) {
        if (r.lo == null || r.hi == null) continue;
        target.set(r.program_id, { from: r.lo, to: r.hi });
      }
    };
    if (mode === "wae") readBounds(fallback);
    readBounds(samples);
    const stateRow = (responses[0]?.results?.[0] as StorageState | undefined) ?? null;
    if (stateRow) state = stateRow;
    for (let i = 1; i < responses.length; i++) {
      for (const row of (responses[i]?.results ?? []) as Array<ArchiveDayRow & { d1_intact?: number; d1_pruned?: number }>) {
        const list = archivedByProgram.get(row.program_id);
        if (list) list.push(row);
        else archivedByProgram.set(row.program_id, [row]);
      }
    }
  } catch (err) {
    // Only treat missing migration tables in older unit-test fixtures as D1-only;
    // propagate real D1 read failures so callers do not silently serve empty archives.
    if (!/no such table/i.test(String(err))) {
      throw err;
    }
  }

  const waeReadActive = mode === "wae" && isWaeReadReady(env) && state.cutover_at != null;
  const hotDays = hotRetentionDays(env);
  const d1PruneDays = d1PruneAfterDays(env);
  // Keep a 1-day safety margin before the D1 pruning boundary so a long-running read
  // started just before UTC midnight cannot race with `pruneArchivedD1Clicks`.
  const safeHotCutoffDay = utcDayString(now - Math.max(0, d1PruneDays - 1) * DAY_MS);
  const firstRefreshableDay = firstRefreshableWaeDay(now);
  // Prefer verified R2 archives for completed days older than `hotDays - 2` (default 88d),
  // while keeping unarchived or stale (`needs_refresh = 1`) days readable from WAE up to
  // WAE's fixed retention boundary, independent of the preferred reporting window.
  const waeArchivePreferBoundary = utcDayStartMs(
    new Date(now - Math.max(1, hotDays - 2) * DAY_MS).toISOString().slice(0, 10),
  );
  const waeRetentionBoundary = utcDayStartMs(
    new Date(now - DEFAULT_HOT_DAYS * DAY_MS).toISOString().slice(0, 10),
  );
  const waeHotStartMs = waeReadActive
    ? Math.max(state.cutover_at!, waeArchivePreferBoundary)
    : null;
  const waeRetentionFloorMs = waeReadActive
    ? Math.max(state.cutover_at!, waeRetentionBoundary)
    : null;

  let hasNonD1Data = false;

  for (const programId of programIds) {
    const archived = archivedByProgram.get(programId) ?? [];
    const d1Bound = programBounds.get(programId) ?? null;

    // Expand open-ended bounds across R2 archived days and WAE post-cutover span.
    let effFrom: number | null = opts.from ?? d1Bound?.from ?? null;
    let effTo: number | null = opts.to ?? d1Bound?.to ?? null;

    if (archived.length > 0) {
      const firstDayStart = utcDayStartMs(archived[0]!.day);
      const lastDayEnd = utcDayEndMs(archived[archived.length - 1]!.day);
      if (opts.from == null) effFrom = effFrom == null ? firstDayStart : Math.min(effFrom, firstDayStart);
      if (opts.to == null) effTo = effTo == null ? lastDayEnd : Math.max(effTo, lastDayEnd);
    }
    if (waeReadActive && state.cutover_at != null) {
      if (opts.from == null) {
        effFrom = effFrom == null ? state.cutover_at : Math.min(effFrom, state.cutover_at);
      }
      if (opts.to == null) {
        effTo = effTo == null ? now : Math.max(effTo, now);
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

    // 1. Determine which archived days should be read from R2:
    //    - Every archived 'd1' day overlapping effectiveRange (already verified in R2; avoids D1
    //      under/double-counting during or after pruning).
    //    - Every archived 'wae' day strictly older than waeHotStartMs (unless marked `needs_refresh`
    //      while a snapshot can still publish, in which case live WAE has the fresher data).
    const r2Days: ArchiveDayRow[] = [];
    const r2D1ExcludedIntervals: TimeInterval[] = [];
    const r2WaeExcludedIntervals: TimeInterval[] = [];
    const cutoverDay = state.cutover_at != null ? utcDayString(state.cutover_at) : null;

    for (const dayRow of archived) {
      const ds = utcDayStartMs(dayRow.day);
      const de = utcDayEndMs(dayRow.day);
      if (de < effectiveRange.from || ds > effectiveRange.to) continue;
      if (dayRow.source === "d1" && env.CLICKS_ARCHIVE) {
        // When a D1 day was pre-archived before `hotDays`, require durable proof that pruning has
        // never started (`d1_intact === 1` and `pruned_at == null`) plus a 1-day margin before the
        // pruning cutoff so even an export crossing UTC midnight cannot race with pruning.
        const partialDay = (opts.from != null && ds < opts.from) || (opts.to != null && de > opts.to);
        const dimOverflowed = Boolean(
          opts.rollupDim &&
            dayRow.overflow_dims_json &&
            parseOverflowDims(dayRow.overflow_dims_json).includes(opts.rollupDim),
        );
        if (
          d1PruneDays > 0 &&
          dayRow.pruned_at == null &&
          dayRow.d1_intact === 1 &&
          dayRow.day >= safeHotCutoffDay &&
          (opts.preferD1ForUnprunedRaw ||
            dimOverflowed ||
            (opts.allowUnprunedD1PartialRead && partialDay))
        ) {
          continue;
        }
        r2Days.push(dayRow);
        // A pre-cutover `source = 'd1'` archive on the cutover day covers strictly [ds, cutover_at - 1]:
        // exclude only that frozen pre-cutover interval from D1 so post-cutover WAE clicks and any
        // post-cutover D1 fallback clicks remain readable without double-counting.
        if (cutoverDay != null && state.cutover_at != null && dayRow.day === cutoverDay && state.cutover_at > ds) {
          r2D1ExcludedIntervals.push({ from: ds, to: state.cutover_at - 1 });
        } else {
          r2D1ExcludedIntervals.push({ from: ds, to: de });
          r2WaeExcludedIntervals.push({ from: ds, to: de });
        }
      } else if (dayRow.source === "wae" && env.CLICKS_ARCHIVE) {
        const staleButInWae =
          waeRetentionFloorMs != null && dayRow.needs_refresh === 1 && de >= waeRetentionFloorMs
          && dayRow.day >= firstRefreshableDay;
        // Once a cutover split day whose pre-cutover D1 rows were pruned (`d1_pruned === 1`, set
        // exclusively by `pruneArchivedD1Clicks`) is upgraded to a unified `source = 'wae'` R2 archive,
        // continue reading the whole day from R2 even inside the 88-day WAE hot window (excluding both
        // D1 and WAE) so pruned pre-cutover clicks remain readable.
        const cutoverD1Pruned =
          cutoverDay != null && dayRow.day === cutoverDay && dayRow.d1_pruned === 1;
        if (waeHotStartMs == null || cutoverD1Pruned || (de < waeHotStartMs && !staleButInWae)) {
          r2Days.push(dayRow);
          r2D1ExcludedIntervals.push({ from: ds, to: de });
          r2WaeExcludedIntervals.push({ from: ds, to: de });
        }
      }
    }

    // 2. WAE ranges: post-cutover within WAE retention, minus R2-covered days (preserving split
    //    intervals when an archived day sits between two WAE spans).
    let waeRanges: TimeInterval[] = [];
    if (waeReadActive && waeRetentionFloorMs != null) {
      const baseWaeRange = intersectInterval(effectiveRange, { from: waeRetentionFloorMs, to: now });
      if (baseWaeRange) {
        waeRanges = subtractIntervals(baseWaeRange, r2WaeExcludedIntervals);
      }
    }

    // 3. D1 range: pre-cutover (if WAE active) or full effectiveRange (if D1/hybrid), minus R2 days!
    let d1Ranges: TimeInterval[] = [];
    const baseD1Range =
      waeReadActive && state.cutover_at != null
        ? intersectInterval(effectiveRange, { from: 0, to: state.cutover_at - 1 })
        : d1Bound
          ? intersectInterval(effectiveRange, d1Bound)
          : null;

    if (baseD1Range) {
      d1Ranges = subtractIntervals(baseD1Range, r2D1ExcludedIntervals);
    }

    const owned = fallback.get(programId);
    if (waeReadActive && owned) {
      const overlap = intersectInterval(effectiveRange, owned);
      if (overlap) d1Ranges.push(...subtractIntervals(overlap, r2D1ExcludedIntervals));
    }
    // Samples never enter R2. Read only their identities across each contiguous
    // archived span. Non-archived samples are already in the normal D1 ranges.
    const sample = samples.get(programId);
    if (sample) {
      const spans: TimeInterval[] = [];
      for (const archived of r2D1ExcludedIntervals) {
        const overlap = intersectInterval(archived, sample);
        if (!overlap) continue;
        const prev = spans.at(-1);
        if (prev && prev.to + 1 === overlap.from) prev.to = overlap.to;
        else spans.push({ ...overlap, samplesOnly: true });
      }
      d1Ranges.push(...spans);
    }
    if (r2Days.length > 0 || waeRanges.length > 0) {
      hasNonD1Data = true;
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
    mode,
    state,
    waeHotStartMs,
    byProgram,
    hasNonD1Data,
    excludeMaterializedWae: waeReadActive,
  };
}

/** Entity-name lookup maps used to attach human-readable labels to WAE/R2 grouped rows. */
type LabelLookup = {
  campaign?: Map<string, string>;
  affiliate?: Map<string, string>;
  offer?: Map<string, string>;
  lander?: Map<string, string>;
  path?: Map<string, string>;
  traffic_source?: Map<string, string>;
  network?: Map<string, { networkId: string | null; networkName: string | null }>;
};

export function labelQueryCount(programCount: number, dimensions: string[]): number {
  const needed = new Set(dimensions);
  const chunks = Math.ceil(programCount / 80);
  return ["campaign", "affiliate", "path"].filter(d => needed.has(d)).length * chunks
    + Number(needed.has("offer") || needed.has("network"))
    + Number(needed.has("lander")) + Number(needed.has("traffic_source"));
}

async function loadLabelLookups(
  db: D1Database,
  userId: string,
  programIds: string[],
  dimensions: string[],
): Promise<LabelLookup> {
  const needed = new Set(dimensions);
  const lookup: LabelLookup = {};
  const tasks: Promise<void>[] = [];

  if (needed.has("campaign") && programIds.length > 0) {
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
  if (needed.has("affiliate") && programIds.length > 0) {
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
  if (needed.has("offer") || needed.has("network")) {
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
        if (needed.has("offer")) lookup.offer = offerMap;
        if (needed.has("network")) lookup.network = netMap;
      })(),
    );
  }
  if (needed.has("lander")) {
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
  if (needed.has("path") && programIds.length > 0) {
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
  if (needed.has("traffic_source")) {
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

/**
 * Executes WAE + R2 grouped click queries for all programs in `plan` and returns
 * per-program `GroupedClickRow[]` ready to merge directly into `getGroupedReport`.
 */
export async function queryTieredExtraGroupedClicks(
  env: Env,
  userId: string,
  plan: TieredClickPlan,
  by: string,
  options: { then_by?: string[]; tz_offset_minutes?: number },
): Promise<Array<{ programId: string; rows: GroupedClickRow[] }>> {
  if (!plan.hasNonD1Data) return [];

  const allDims = [by, ...(options.then_by ?? [])];
  // WAE and R2 store offer_id; query 'offer' and remap to network_id afterwards.
  const storageDims = allDims.map((d) => (d === "network" ? "offer" : d));
  const storageBy = storageDims[0]!;
  const storageThenBy = storageDims.length > 1 ? storageDims.slice(1) : undefined;
  const tzOffset = options.tz_offset_minutes ?? 0;

  const programIds = [...plan.byProgram.keys()];
  const lookup = await loadLabelLookups(env.DB, userId, programIds, allDims);

  const perProgramBuckets = new Map<string, Map<string, { key: string | null; label: string | null; bucket: ClickAggregateBucket }>>();
  const mergeProgramBucket = (
    programId: string,
    rawKey: string | null,
    delta: ClickAggregateBucket,
  ) => {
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
  };

  // 1. WAE hot queries (per-program & per-interval in parallel).
  const waeTasks: Promise<void>[] = [];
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
          for (const [rawKey, bucket] of map) {
            mergeProgramBucket(part.programId, rawKey, bucket);
          }
        }),
      );
    }
  }

  // Give each worker one campaign-day so the rollup and raw archive read limits apply across
  // the entire report, while keeping the raw limiter scoped to this call (never module-global).
  const days = [...plan.byProgram.values()].flatMap(part => part.r2Days);
  const rawLimiter = createConcurrencyLimiter(R2_RAW_READ_CONCURRENCY);
  const archived = mapConcurrent(days, R2_READ_CONCURRENCY, async day => {
    const range = plan.byProgram.get(day.program_id)?.effectiveRange;
    if (!range) return;
    const map = await queryR2ArchivedGroupedClicks(
      env, [day], storageBy, range.from, range.to, tzOffset, storageThenBy, rawLimiter,
    );
    for (const [rawKey, bucket] of map) mergeProgramBucket(day.program_id, rawKey, bucket);
  });
  await Promise.all([...waeTasks, archived]);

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
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (!plan.hasNonD1Data) return out;
  const tz = tzOffsetMinutes ?? 0;

  const days: ArchiveDayRow[] = [];
  const tasks: Promise<void>[] = [];
  for (const [programId, dates] of datesByProgram) {
    if (dates.size === 0) continue;
    const part = plan.byProgram.get(programId);
    if (!part || !part.effectiveRange) continue;

    for (const wr of part.waeRanges) {
      tasks.push(
        queryWaeDayClickCosts(env, programId, wr.from, wr.to, tz).then(
          (byDay) => {
            let sum = 0;
            for (const [day, cents] of byDay) {
              if (dates.has(day)) sum += cents;
            }
            if (sum !== 0) out.set(programId, (out.get(programId) ?? 0) + sum);
          },
        ),
      );
    }

    for (const day of part.r2Days) {
      // A UTC partition can cover two local dates, including fractional offsets.
      const from = Math.max(part.effectiveRange.from, utcDayStartMs(day.day));
      const to = Math.min(part.effectiveRange.to, utcDayEndMs(day.day));
      if (from <= to && (dates.has(utcDayString(from + tz * 60_000)) ||
        dates.has(utcDayString(to + tz * 60_000)))) days.push(day);
    }
  }

  const rawLimiter = createConcurrencyLimiter(R2_RAW_READ_CONCURRENCY);
  const archived = mapConcurrent(days, R2_READ_CONCURRENCY, async row => {
    const programId = row.program_id;
    const range = plan.byProgram.get(programId)!.effectiveRange!;
    const dates = datesByProgram.get(programId)!;
    const byDay = await queryR2ArchivedDayClickCosts(env, [row], range.from, range.to, tz, rawLimiter);
    for (const [day, cents] of byDay) {
      if (cents && dates.has(day)) out.set(programId, (out.get(programId) ?? 0) + cents);
    }
  });
  await Promise.all([...tasks, archived]);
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
  d1Ranges: TimeInterval[] | "all";
  excludeMaterializedWae: boolean;
  extraByAffiliate: Map<string, { clicks: number; bots: number }>;
}> {
  if (!hasTieredClickStorage(env)) {
    return { d1Ranges: "all", excludeMaterializedWae: false, extraByAffiliate: new Map() };
  }

  const boundsRow = await env.DB.prepare(
    "SELECT MIN(created_at) AS lo, MAX(created_at) AS hi FROM clicks WHERE program_id = ?",
  )
    .bind(programId)
    .first<{ lo: number | null; hi: number | null }>();
  const d1Bound =
    boundsRow?.lo != null && boundsRow.hi != null ? { from: boundsRow.lo, to: boundsRow.hi } : null;

  const plan = await loadTieredClickPlan(env, [programId], new Map([[programId, d1Bound]]), {
    rollupDim: "affiliate",
  });
  const part = plan.byProgram.get(programId);
  if (!part || !plan.hasNonD1Data) {
    return {
      d1Ranges: "all",
      excludeMaterializedWae: plan.excludeMaterializedWae,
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
    excludeMaterializedWae: plan.excludeMaterializedWae,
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
  | { kind: "wae"; from: number; to: number }
  | { kind: "d1"; from: number; to: number }
  | { kind: "r2"; from: number; to: number; dayRow: ArchiveDayRow; isFullDay: boolean };

function buildOrderedClickLogSegments(part: ProgramClickPartition, cutoverAt: number | null = null): ClickLogSegment[] {
  const segments: ClickLogSegment[] = [];
  for (const wr of part.waeRanges) segments.push({ kind: "wae", ...wr });
  for (const r of part.d1Ranges) {
    if (r.samplesOnly) continue;
    for (const range of subtractIntervals(r, part.waeRanges)) segments.push({ kind: "d1", ...range });
  }
  const cutoverDay = cutoverAt != null ? utcDayString(cutoverAt) : null;
  if (part.effectiveRange) {
    for (const dayRow of part.r2Days) {
      const ds = utcDayStartMs(dayRow.day);
      const de = utcDayEndMs(dayRow.day);
      const isCutoverPreSlice =
        cutoverAt != null && cutoverDay != null && dayRow.source === "d1" && dayRow.day === cutoverDay && cutoverAt > ds;
      const sliceEnd = isCutoverPreSlice ? Math.min(de, cutoverAt - 1) : de;
      const from = Math.max(part.effectiveRange.from, ds);
      const to = Math.min(part.effectiveRange.to, sliceEnd);
      if (to >= from) {
        segments.push({
          kind: "r2",
          from,
          to,
          dayRow,
          isFullDay: !isCutoverPreSlice && from === ds && to === de,
        });
      }
    }
  }
  // Supplemental D1 rows are merged inside the corresponding WAE or R2 segment. Sorting by `to DESC`
  // guarantees exact chronological order across WAE, unpruned D1, and archived R2 days
  // even around the 88d WAE vs 90d D1 retention boundary and pre-cutover split-day archives.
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
      const rows = await readGzipNdjson<ArchivedRawClick>(env.CLICKS_ARCHIVE, part.key);
      const matches = rows.filter(c => c.created_at >= from && c.created_at <= to &&
        (!cursor || newestFirst(c, cursor) > 0));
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

async function* remoteLogPages(env: Env, programId: string, seg: RemoteSegment, requested: number, start = 0) {
  if (seg.kind === "r2") {
    yield* readR2DayClicksDesc(env, seg.dayRow, seg.from, seg.to, requested);
    return;
  }
  for (let offset = start; offset < start + requested;) {
    const limit = Math.min(2000, start + requested - offset);
    const rows = await queryWaeClickLog(env, programId, { from: seg.from, to: seg.to, limit, offset });
    if (!rows.length) return;
    yield rows;
    offset += rows.length;
    if (rows.length < limit) return;
  }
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
  const predicate = seg.kind === "r2" ? "user_agent = 'Capve Funnel Test'" : "substr(id, 1, 6) != 'clk_w_'";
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
         FROM clicks WHERE program_id = ? AND created_at BETWEEN ? AND ? AND ${predicate}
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

  const boundsRow =
    page.from != null && page.to != null
      ? { lo: page.from, hi: page.to }
      : await env.DB.prepare(
          "SELECT MIN(created_at) AS lo, MAX(created_at) AS hi FROM clicks WHERE program_id = ?",
        )
          .bind(programId)
          .first<{ lo: number | null; hi: number | null }>();
  const d1Bound =
    boundsRow?.lo != null && boundsRow.hi != null ? { from: boundsRow.lo, to: boundsRow.hi } : null;

  const plan = await loadTieredClickPlan(env, [programId], new Map([[programId, d1Bound]]), {
    from: page.from,
    to: page.to,
    preferD1ForUnprunedRaw: true,
  });
  const part = plan.byProgram.get(programId);
  if (!part || !plan.hasNonD1Data) return null;

  const affMap = await programAffiliateInfo(env.DB, programId);
  const pageRows: ClickLogRow[] = [];
  const excludeWaeSql = plan.excludeMaterializedWae ? " AND substr(c.id, 1, 6) != 'clk_w_'" : "";

  // Translate global (offset, limit) across chronologically ordered disjoint segments
  // (WAE, D1, and R2 sorted newest -> oldest by timestamp) so deep pagination never truncates
  // and retention-boundary transitions stay strictly chronological.
  const segments = buildOrderedClickLogSegments(part, plan.state.cutover_at);
  let remainingOffset = offset;
  let remainingLimit = limit;

  for (const seg of segments) {
    if (remainingLimit <= 0) break;

    const overlap = seg.kind !== "d1" && hasD1Overlap(part, seg);
    if (seg.kind === "wae" && !overlap) {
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
          `SELECT COUNT(*) AS n FROM clicks c
           WHERE c.program_id = ? AND c.created_at >= ? AND c.created_at <= ?${excludeWaeSql}`,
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
        FROM clicks c
        JOIN affiliates a ON a.id = c.affiliate_id
        WHERE c.program_id = ? AND c.created_at >= ? AND c.created_at <= ?${excludeWaeSql}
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
    if (seg.kind === "wae" && overlap && remainingOffset >= 2000) {
      // Even if every local row precedes the requested page, these remote
      // rows must be skipped. Merge the remaining window with all local rows.
      // Freeze the local insertion boundary with the count. A later funnel
      // sample must not displace a remote row already skipped by the seek.
      const snapshot = await env.DB.prepare(`SELECT COUNT(*) AS n, MAX(rowid) AS last_id FROM clicks
        WHERE program_id = ? AND created_at BETWEEN ? AND ? AND substr(id, 1, 6) != 'clk_w_'`)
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

  const boundsRow =
    filters.from != null && filters.to != null
      ? { lo: filters.from, hi: filters.to }
      : await env.DB.prepare(
          "SELECT MIN(created_at) AS lo, MAX(created_at) AS hi FROM clicks WHERE program_id = ?",
        )
          .bind(programId)
          .first<{ lo: number | null; hi: number | null }>();
  const d1Bound =
    boundsRow?.lo != null && boundsRow.hi != null ? { from: boundsRow.lo, to: boundsRow.hi } : null;

  // Always read archived days from immutable R2 during streaming CSV exports so a slow
  // stream crossing one or more UTC midnights can never lose rows to `pruneArchivedD1Clicks`.
  const plan = await loadTieredClickPlan(env, [programId], new Map([[programId, d1Bound]]), {
    from: filters.from,
    to: filters.to,
  });
  const part = plan.byProgram.get(programId);
  if (!part || !plan.hasNonD1Data) return null;

  const pageSize = options.pageSize ?? 2_000;
  const maxRows = options.maxRows ?? 100_000;
  const segments = buildOrderedClickLogSegments(part, plan.state.cutover_at);
  const excludeWaeSql = plan.excludeMaterializedWae ? " AND substr(c.id, 1, 6) != 'clk_w_'" : "";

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
             FROM clicks c
             JOIN affiliates a ON a.id = c.affiliate_id
             WHERE c.program_id = ? AND c.created_at >= ? AND c.created_at <= ?${excludeWaeSql}${cursorSql}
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
