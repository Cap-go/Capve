import { HTTPException } from "hono/http-exception";
import type { Env, Program } from "../types";
import { createRollupCache, type RollupCache } from "../lib/click-archive";
import {
  exportTieredClickLogCsvPages,
  hasTieredClickStorage,
  labelQueryCount,
  loadTieredClickPlan,
  queryTieredExtraGroupedClicks,
  queryTieredImportedDayClickCosts,
  settleAll,
  type PreloadedLabels,
  type TieredClickPlan,
} from "../lib/click-query";
import {
  euroProfit,
  finalizeCost,
  needsEuroFx,
  profitCents,
  type DayRevenue,
} from "../../shared/currency";
import {
  aggregateSpend,
  EMPTY_SPEND,
  eurUsdRateForDay,
  type EurUsdRate,
  type SpendPair,
  type SpendRateNote,
} from "../../shared/spend-fx";
import {
  campaignListBrandIdSql,
  conversionDaySql,
  effectiveRevenueCentsSql,
  effectiveRevenueCurrencySql,
  joinedBrandIdSql,
} from "../lib/deal-revenue";
import { ensureEurUsdRates, latestStoredEurUsdRate, maxFxRateD1Calls, readEurUsdRates } from "../lib/fx";
import {
  accountingCostCents,
  approvedStatusSql,
  computeEventMetrics,
  computeMetrics,
  primaryCurrency,
  type CampaignMetrics,
  type EventMetrics,
  type ReportFilters,
} from "../lib/metrics";

export type CampaignReportRow = Program & {
  group_name: string | null;
  traffic_source_name: string | null;
  cost_type: "cpc" | "cpm" | "cpa" | null;
  default_cost_cents: number;
  metrics: ReturnType<typeof computeMetrics>;
  events: EventCounts;
  event_metrics: Record<string, EventMetrics>;
  currency: string;
  revenue_by_currency: Record<string, number>;
  /**
   * Set when the campaign has conversions and every currency's revenue is zero
   * because no brand or no deal can price them. Null when revenue is counted.
   */
  revenue_hint: "no_brand" | "no_deal" | "rs_needs_amount" | null;
  /** Brand that would price this campaign, when one resolves. */
  revenue_brand_name: string | null;
  /** Traffic-source currency of click cost and imported spend. */
  cost_currency: string | null;
  /** Click cost in cents by traffic-source currency. */
  cost_by_currency: Record<string, number>;
  /**
   * Profit in euro cents under EUR. USD revenue and USD cost are converted per
   * day, then subtracted. Null when no ECB rate exists for a non-EUR amount.
   */
  profit_by_currency: Record<string, number> | null;
  /**
   * Sum of `traffic_source_daily_stats.spend_cents` for the range.
   * Null when no imported row exists. Profit, ROI, CPC and event CPA replace
   * click cost only on days that have a row (a reported zero still replaces
   * that day). Other days keep their click cost.
   */
  imported_spend_cents: number | null;
  /** API spend in euro cents. The network amount when the source is EUR; otherwise converted. Null when unknown. */
  spend_eur_cents: number | null;
  /** API spend in US dollar cents. The network amount when the source is USD; otherwise converted. Null when unknown. */
  spend_usd_cents: number | null;
  /** EUR or USD when the stored spend is in that currency. */
  spend_native: "EUR" | "USD" | null;
  /** Rates used for the converted column. Empty when nothing was converted. */
  spend_rates: SpendRateNote[];
  /** Sum of imported impressions for the range. Null when no imported row exists. */
  impressions: number | null;
  /** `daily_stats` when `imported_spend_cents` is not null, otherwise `clicks`. */
  cost_source: "daily_stats" | "clicks";
};

/** Approved conversions per event (registration, ftd, ...). Plain conversions are not listed. */
export type EventCounts = Record<string, number>;

export type TrendPoint = {
  date: string;
  clicks: number;
  lp_clicks: number;
  leads: number;
  revenue_cents: number;
  /** Approved revenue in cents by currency. Never sum the values. */
  revenue_by_currency: Record<string, number>;
  /**
   * Cost drawn on the performance chart and used for that day's share of
   * profit and ROI. Imported spend when this day has a daily-stats row
   * (including zero); otherwise the click cost. Days are not zeroed because
   * some other day in the range was imported.
   */
  cost_cents: number;
  events: EventCounts;
  /** Click-based cost for the day. Stays the per-click sum even when spend is imported. */
  click_cost_cents: number;
  /** That day's imported spend, or null when the day has no daily-stats row. */
  imported_spend_cents: number | null;
  spend_eur_cents: number | null;
  spend_usd_cents: number | null;
  spend_native: "EUR" | "USD" | null;
  spend_rates: SpendRateNote[];
  impressions: number | null;
  /** `daily_stats` when this day has an imported row, otherwise `clicks`. */
  cost_source: "daily_stats" | "clicks";
  /**
   * This day's profit in EUR. USD revenue and USD cost are converted at that
   * day's ECB rate, then subtracted. Null when no rate exists at all.
   */
  profit_by_currency: Record<string, number> | null;
};

type ProgramRow = Program & {
  group_name: string | null;
  traffic_source_name: string | null;
  cost_type: "cpc" | "cpm" | "cpa" | null;
  default_cost_cents: number | null;
  cost_currency: string | null;
  revenue_brand_id: string | null;
  revenue_brand_name: string | null;
  revenue_brand_has_deal: number | null;
  revenue_brand_has_cpa: number | null;
  revenue_brand_has_rs: number | null;
};

/**
 * Campaign filter. Without a `status` filter, archived (deleted) campaigns are hidden:
 * "all" means active + paused; `status=archived` shows them. `includeArchived` is used
 * when one campaign is requested by id.
 */
function programWhere(userId: string, filters: ReportFilters, alias = "p", includeArchived = false) {
  const clauses = [`${alias}.user_id = ?`];
  const binds: Array<string | number> = [userId];

  if (filters.group_id) {
    clauses.push(`${alias}.group_id = ?`);
    binds.push(filters.group_id);
  }
  if (filters.traffic_source_id) {
    clauses.push(`${alias}.traffic_source_id = ?`);
    binds.push(filters.traffic_source_id);
  }
  if (filters.status) {
    clauses.push(`${alias}.status = ?`);
    binds.push(filters.status);
  } else if (!includeArchived) {
    clauses.push(`${alias}.status != 'archived'`);
  }

  return { sql: clauses.join(" AND "), binds };
}

function clickTimeClause(filters: ReportFilters, alias = "c") {
  const clauses: string[] = [];
  const binds: number[] = [];
  if (filters.from != null) {
    clauses.push(`${alias}.created_at >= ?`);
    binds.push(filters.from);
  }
  if (filters.to != null) {
    clauses.push(`${alias}.created_at <= ?`);
    binds.push(filters.to);
  }
  return {
    sql: clauses.length ? ` AND ${clauses.join(" AND ")}` : "",
    binds,
  };
}

/** Time filter for conversions: uses the conversion's own timestamp. */
function conversionTimeClause(filters: ReportFilters, alias = "cv") {
  const clauses: string[] = [];
  const binds: number[] = [];
  if (filters.from != null) {
    clauses.push(`${alias}.created_at >= ?`);
    binds.push(filters.from);
  }
  if (filters.to != null) {
    clauses.push(`${alias}.created_at <= ?`);
    binds.push(filters.to);
  }
  return {
    sql: clauses.length ? ` AND ${clauses.join(" AND ")}` : "",
    binds,
  };
}

const PROGRAM_COLUMNS =
  "p.id, p.user_id, p.name, p.slug, p.api_key, p.destination_url, p.offer_id, p.offer_locked, p.brand_id, p.brand_locked, (SELECT name FROM brands WHERE id = p.brand_id) AS brand_name, p.campaign_key, p.group_id, p.traffic_source_id, p.tags, p.status, p.created_at";

export const GROUP_DIMENSIONS = [
  "campaign",
  "date",
  "country",
  "continent",
  "region",
  "city",
  "device_type",
  "os",
  "browser",
  "isp",
  "asn",
  "connection",
  "language",
  "referrer_domain",
  "offer",
  "lander",
  "path",
  "traffic_source",
  "affiliate",
  "network",
  "hour",
  "weekday",
  "week",
  "month",
  "ip",
  "ip_range",
  "user_agent",
  "uniqueness",
  "bot",
  "external_id",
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

export type GroupDimension = (typeof GROUP_DIMENSIONS)[number];

/** Time-of-click dimensions: report rows are sorted by key instead of by clicks. */
export const TIME_DIMENSIONS: ReadonlySet<GroupDimension> = new Set([
  "date",
  "hour",
  "weekday",
  "week",
  "month",
]);

/** Dimensions that cannot hold a traffic zone (automation zone blacklist). */
export const NON_ZONE_DIMENSIONS: ReadonlySet<string> = new Set([
  "campaign",
  "traffic_source",
  "uniqueness",
  "bot",
  ...TIME_DIMENSIONS,
]);

export function isGroupDimension(value: string | undefined): value is GroupDimension {
  return !!value && (GROUP_DIMENSIONS as readonly string[]).includes(value);
}

type DimensionSql = {
  /** Group key over clicks (alias c, programs p). */
  click: string;
  /** Group key over conversions (alias cv, left-joined click c, programs p). */
  conv: string;
  label?: string;
  clickJoin?: string;
  convJoin?: string;
};

/** Conversions are attributed to their own timestamp (when the postback arrived). */
const CONV_TIME = "cv.created_at";

/** strftime modifier shifting UTC to the account timezone (see worker/lib/timezone.ts). */
function tzModifier(offsetMinutes: number | undefined): string {
  const minutes = Math.trunc(Number(offsetMinutes) || 0);
  return minutes ? `, '${minutes > 0 ? "+" : "-"}${Math.abs(minutes)} minutes'` : "";
}

/** Click time formatted with strftime in the account timezone. */
function timeSql(format: string, tzOffsetMinutes?: number): DimensionSql {
  const tz = tzModifier(tzOffsetMinutes);
  return {
    click: `strftime('${format}', c.created_at / 1000, 'unixepoch'${tz})`,
    conv: `strftime('${format}', ${CONV_TIME} / 1000, 'unixepoch'${tz})`,
  };
}

/** Boolean click flag as a readable key, e.g. 1 → "unique", 0 → "repeat". */
function flagSql(column: string, yes: string, no: string): DimensionSql {
  const sql = `CASE WHEN ${column} IS NULL THEN NULL WHEN ${column} = 1 THEN '${yes}' ELSE '${no}' END`;
  return { click: sql, conv: sql };
}

/** Weekday key sortable Monday-first: "1 Monday" … "7 Sunday". */
function weekdaySql(dayOfWeek: string): string {
  const days = ["7 Sunday", "1 Monday", "2 Tuesday", "3 Wednesday", "4 Thursday", "5 Friday", "6 Saturday"];
  return `CASE ${dayOfWeek} ${days.map((d, i) => `WHEN '${i}' THEN '${d}'`).join(" ")} END`;
}

/** IPv4 → its /24 range (`1.2.3.xxx`); other addresses are kept as they are. */
const IP_RANGE_SQL =
  "CASE WHEN c.ip LIKE '%.%.%.%' AND instr(c.ip, ':') = 0 THEN rtrim(c.ip, '0123456789') || 'xxx' ELSE c.ip END";

function dimensionSql(by: GroupDimension, tzOffsetMinutes?: number): DimensionSql {
  switch (by) {
    case "campaign":
      return { click: "p.id", conv: "p.id", label: "p.name" };
    case "date":
      return timeSql("%Y-%m-%d", tzOffsetMinutes);
    case "hour":
      return timeSql("%H", tzOffsetMinutes);
    case "weekday": {
      const day = timeSql("%w", tzOffsetMinutes);
      return { click: weekdaySql(day.click), conv: weekdaySql(day.conv) };
    }
    case "week":
      return timeSql("%Y-W%W", tzOffsetMinutes);
    case "month":
      return timeSql("%Y-%m", tzOffsetMinutes);
    case "network":
      // The clicked offer's affiliate network (offers.network_id).
      return {
        click: "ofn.network_id",
        conv: "ofn.network_id",
        label: "nw.name",
        clickJoin:
          "LEFT JOIN offers ofn ON ofn.id = c.offer_id LEFT JOIN affiliate_networks nw ON nw.id = ofn.network_id",
        convJoin:
          "LEFT JOIN offers ofn ON ofn.id = c.offer_id LEFT JOIN affiliate_networks nw ON nw.id = ofn.network_id",
      };
    case "asn":
      // Key is the AS number; label adds the ISP name seen on those clicks.
      return {
        click: "CAST(c.asn AS TEXT)",
        conv: "CAST(c.asn AS TEXT)",
        label: "CASE WHEN c.asn IS NULL THEN NULL ELSE 'AS' || c.asn || COALESCE(' · ' || c.isp, '') END",
      };
    case "ip_range":
      return { click: IP_RANGE_SQL, conv: IP_RANGE_SQL };
    case "uniqueness":
      return flagSql("c.is_unique", "unique", "repeat");
    case "bot":
      return flagSql("c.is_bot", "bot", "human");
    case "offer":
      return {
        click: "c.offer_id",
        conv: "c.offer_id",
        label: "o.name",
        clickJoin: "LEFT JOIN offers o ON o.id = c.offer_id",
        convJoin: "LEFT JOIN offers o ON o.id = c.offer_id",
      };
    case "lander":
      return {
        click: "c.lander_id",
        conv: "c.lander_id",
        label: "l.name",
        clickJoin: "LEFT JOIN landers l ON l.id = c.lander_id",
        convJoin: "LEFT JOIN landers l ON l.id = c.lander_id",
      };
    case "path":
      return {
        click: "c.path_id",
        conv: "c.path_id",
        label: "pa.name",
        clickJoin: "LEFT JOIN paths pa ON pa.id = c.path_id",
        convJoin: "LEFT JOIN paths pa ON pa.id = c.path_id",
      };
    case "traffic_source":
      // Source stored on the click at click time; click-less conversions use the campaign's.
      return {
        click: "c.traffic_source_id",
        conv: "COALESCE(c.traffic_source_id, p.traffic_source_id)",
        label: "tsd.name",
        clickJoin: "LEFT JOIN traffic_sources tsd ON tsd.id = c.traffic_source_id",
        convJoin:
          "LEFT JOIN traffic_sources tsd ON tsd.id = COALESCE(c.traffic_source_id, p.traffic_source_id)",
      };
    case "affiliate":
      return {
        click: "c.affiliate_id",
        conv: "cv.affiliate_id",
        label: "a.name",
        clickJoin: "LEFT JOIN affiliates a ON a.id = c.affiliate_id",
        convJoin: "LEFT JOIN affiliates a ON a.id = cv.affiliate_id",
      };
    default:
      // Plain click columns (country, os, sub1…); `by` is validated against GROUP_DIMENSIONS.
      return { click: `c.${by}`, conv: `c.${by}` };
  }
}

export type GroupedReportRow = {
  key: string | null;
  label: string;
  unique_clicks: number;
  bot_clicks: number;
  metrics: ReturnType<typeof computeMetrics>;
  events: EventCounts;
  event_metrics: Record<string, EventMetrics>;
  /** Currency of `metrics.revenue_cents` (most used currency in the report). */
  currency: string;
  /** Approved revenue per currency (cents); currencies are never summed together. */
  revenue_by_currency: Record<string, number>;
  /** Traffic-source currency of `metrics.cost_cents`. Null when the row mixes sources. */
  cost_currency: string | null;
  /** Click cost in cents by traffic-source currency. Never sum these. */
  cost_by_currency: Record<string, number>;
  /** Profit by currency. Null when this row's revenue and cost currencies differ. */
  profit_by_currency: Record<string, number> | null;
  impressions?: number;
  cost_source?: "daily_stats" | "clicks";
};

export type ProgramClickBound = {
  programId: string;
  bounds: { from: number; to: number } | null;
};

export type GroupedReportOptions = ReportFilters & {
  campaign_id?: string;
  /** Account timezone offset (minutes east of UTC) for `date` buckets. */
  tz_offset_minutes?: number;
  /**
   * Extra dimensions (drilldown): rows are then grouped by every dimension and `key`/`label`
   * are JSON arrays with one entry per dimension. See worker/db/drilldown.ts.
   */
  then_by?: GroupDimension[];
  /** Optional preloaded campaign IDs (avoids re-querying programs when caller already loaded them). */
  preloaded_program_ids?: string[];
  /** Optional preloaded traffic-source currencies by program ID. */
  preloaded_cost_currencies?: Map<string, string>;
  /** Optional preloaded click time bounds per program ID (shared across drilldown levels). */
  preloaded_click_bounds?: ProgramClickBound[];
  /** Optional preloaded tiered click storage plan (shared across drilldown / campaign list). */
  preloaded_click_plan?: TieredClickPlan;
  /** Optional Worker Env for tiered WAE (hot 90d) + R2 (>90d archive) click reads. */
  storage_env?: Env;
  /** Shared per-invocation D1 query budget (keeps total calls strictly below D1's 1,000-query limit). */
  query_budget?: D1QueryBudget;
  /**
   * Optional collector populated with unrounded per-currency cost totals keyed by `row.key ?? "\u0000"`.
   * Used by single-pass drilldown rollups so fractional CPM costs sum cleanly before rounding each level.
   */
  raw_cost_totals?: Map<string, Record<string, number>>;
  /**
   * Caller replaces profit itself (campaign list uses accounting cost, trends
   * attach profit per day). Skips the extra revenue-by-day scan.
   */
  defer_cross_currency_profit?: boolean;
  /** Optional preloaded dimension label maps (avoids redundant label D1 lookups). */
  preloaded_labels?: PreloadedLabels;
  /** Per-request R2 daily rollup cache to deduplicate reads across report phases. */
  rollup_cache?: RollupCache;
};

/**
 * Max D1 calls a single report invocation may issue across all phases (programs, bounds,
 * conversions, daily stats, FX, grouped click scans, and imported-day click scans).
 * Cloudflare D1 enforces 1,000 queries per Worker invocation; capping reports at 850 leaves
 * 150 calls of headroom for auth, billing, timezone settings, and cache checks.
 */
/**
 * Conservative per-replay D1 overhead for MCP batch dispatches (`worker/index.ts`).
 * Each replayed `app.fetch` runs auth (`resolveOperator`: up to 3 calls), billing (`requireReports`:
 * up to 2 calls), timezone lookup (`getAccountTimezone`: 1 call), and optional route lookups (up to 3).
 * Charging this overhead up front on the shared invocation budget keeps large MCP batches strictly
 * under Cloudflare D1's per-invocation query limit instead of hitting platform 500s.
 */
export const MCP_REPLAY_OVERHEAD_D1_CALLS = 10;

export const MAX_REPORT_D1_QUERIES = 850;

export class D1QueryBudget {
  private used = 0;

  constructor(readonly limit = MAX_REPORT_D1_QUERIES) {}

  get consumed(): number {
    return this.used;
  }

  /** True when `calls` fits in the remaining budget without throwing. */
  canReserve(calls: number): boolean {
    return calls <= 0 || this.used + calls <= this.limit;
  }

  /** Verify `calls` fits in the remaining budget without consuming it (for multi-level prechecks). */
  assertAvailable(calls: number): void {
    if (!this.canReserve(calls)) {
      throw new HTTPException(400, {
        res: Response.json(
          {
            error:
              "Report spans too many campaign-days for a single request. Narrow the date range or filter by campaign.",
          },
          { status: 400 },
        ),
      });
    }
  }

  reserve(calls: number): void {
    if (calls <= 0) return;
    this.assertAvailable(calls);
    this.used += calls;
  }
}

/**
 * Resolve the per-request report D1 call cap from deployment config (`REPORT_MAX_D1_QUERIES`).
 * Defaults to `MAX_REPORT_D1_QUERIES` (850 for Workers Paid's 1,000-query limit). Workers Free
 * deployments (50-query limit) can set `REPORT_MAX_D1_QUERIES=35` so oversized reports fail
 * fast with HTTP 400 before hitting platform errors.
 */
export function createReportQueryBudget(rawLimit?: string): D1QueryBudget {
  const trimmed = rawLimit?.trim();
  if (!trimmed) return new D1QueryBudget(MAX_REPORT_D1_QUERIES);
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 1) {
    return new D1QueryBudget(MAX_REPORT_D1_QUERIES);
  }
  return new D1QueryBudget(Math.min(Math.trunc(parsed), MAX_REPORT_D1_QUERIES));
}

const invocationBudgets = new WeakMap<object, D1QueryBudget>();

/**
 * Attach one shared `D1QueryBudget` to a shallow clone of `env` for an invocation boundary
 * (incoming Worker request or MCP batch). Every report route dispatched with the returned `env`
 * shares that budget, while separate incoming requests receive independent budgets.
 */
export function withReportQueryBudget<T extends { REPORT_MAX_D1_QUERIES?: string }>(env: T): T {
  if (invocationBudgets.has(env)) return env;
  const scoped = { ...env };
  invocationBudgets.set(scoped, createReportQueryBudget(env.REPORT_MAX_D1_QUERIES));
  return scoped;
}

/** Return the invocation-scoped budget attached to `env`, or a fresh budget for standalone calls. */
export function getReportQueryBudget(env: { REPORT_MAX_D1_QUERIES?: string }): D1QueryBudget {
  return invocationBudgets.get(env) ?? createReportQueryBudget(env.REPORT_MAX_D1_QUERIES);
}

/**
 * Max lightweight metadata/conversion statements per D1 batch() call.
 * Heavy 7-day `clicks` range scans must NOT be batched together — see `runClickScanQueries`.
 */
const D1_META_BATCH_SIZE = 40;

async function batchAll<T>(
  db: D1Database,
  queries: Array<{ sql: string; binds: Array<string | number> }>,
  budget?: D1QueryBudget,
): Promise<T[][]> {
  if (queries.length === 0) return [];
  const chunks: Array<Array<{ sql: string; binds: Array<string | number> }>> = [];
  for (let offset = 0; offset < queries.length; offset += D1_META_BATCH_SIZE) {
    chunks.push(queries.slice(offset, offset + D1_META_BATCH_SIZE));
  }
  budget?.reserve(chunks.length);
  const chunkResults = await mapPool(chunks, REPORT_QUERY_CONCURRENCY, async (chunk) => {
    const responses = await db.batch<T>(
      chunk.map((q) => db.prepare(q.sql).bind(...q.binds)),
    );
    return responses.map((res) => res.results ?? []);
  });
  return chunkResults.flat();
}

/**
 * Execute bounded 7-day `clicks` range scans strictly one statement per D1 call (never packed into
 * multi-statement `db.batch()`). In Cloudflare D1, every statement in a `db.batch()` shares one
 * Durable Object invocation timeout/memory budget; batching heavy click scans overflows that
 * budget, resets D1, and cascades 500s across concurrent requests. Total calls across the whole
 * report invocation are enforced up front via `D1QueryBudget`.
 */
async function runClickScanQueries<T>(
  db: D1Database,
  queries: Array<{ sql: string; binds: Array<string | number> }>,
  budget?: D1QueryBudget,
): Promise<T[][]> {
  if (queries.length === 0) return [];
  budget?.reserve(queries.length);
  return mapPool(queries, REPORT_QUERY_CONCURRENCY, async (q) => {
    const res = await db.prepare(q.sql).bind(...q.binds).all<T>();
    return res.results ?? [];
  });
}

/** One composite dimension over several (JSON array keys/labels). */
function combinedDimensionSql(dims: DimensionSql[]): DimensionSql {
  return {
    click: `json_array(${dims.map((d) => d.click).join(", ")})`,
    conv: `json_array(${dims.map((d) => d.conv).join(", ")})`,
    label: `json_array(${dims.map((d) => d.label ?? "NULL").join(", ")})`,
    clickJoin: dims.map((d) => d.clickJoin ?? "").join(" "),
    convJoin: dims.map((d) => d.convJoin ?? "").join(" "),
  };
}

/** Seven days. One D1 statement never scans more click-time than this. */
export const CLICK_CHUNK_MS = 7 * 24 * 60 * 60 * 1000;
export const REPORT_QUERY_CONCURRENCY = 4;

export function chunkWindows(from: number, to: number): Array<{ from: number; to: number }> {
  if (to < from) return [];
  const windows: Array<{ from: number; to: number }> = [];
  let cursor = from;
  while (cursor <= to) {
    const end = Math.min(cursor + CLICK_CHUNK_MS - 1, to);
    windows.push({ from: cursor, to: end });
    if (end === to) break;
    cursor = end + 1;
  }
  return windows;
}

export async function mapPool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

function reportDimension(by: GroupDimension, options: GroupedReportOptions) {
  const dims = [by, ...(options.then_by ?? [])].map((d) =>
    dimensionSql(d, options.tz_offset_minutes),
  );
  return dims.length === 1 ? dims[0] : combinedDimensionSql(dims);
}

/** Rewrite click/program aliases (`c.` / `p.`) without touching a longer alias such as `pc.`. */
function aliasClickProgram(sql: string, click: string, program: string): string {
  return sql.replace(/\bc\./g, `${click}.`).replace(/\bp\./g, `${program}.`);
}

/**
 * Click totals for one campaign and one time window. No join to conversions: the
 * aggregate reads only columns in `idx_clicks_program_created_stats`, so D1 can
 * answer it with a covering index range instead of the wide clicks row.
 * Exported so tests explain this SQL, not a copy.
 */
export function groupedClickQuery(
  userId: string,
  by: GroupDimension,
  options: GroupedReportOptions,
  programId: string,
  excludeMaterializedWae = false,
  samplesOnly = false,
): { sql: string; binds: Array<string | number> } {
  const dim = reportDimension(by, options);
  const where = programWhere(userId, options, "p", Boolean(options.campaign_id));
  const campaignSql = options.campaign_id ? " AND p.id = ?" : "";
  const campaignBinds = options.campaign_id ? [options.campaign_id] : [];
  const clickTime = clickTimeClause(options, "c");
  const label = dim.label ?? "NULL";
  const waeExcludeSql = samplesOnly ? " AND c.local_only = 1" : excludeMaterializedWae ? " AND substr(c.id, 1, 6) != 'clk_w_'" : "";

  const sql = `SELECT ${dim.click} AS k, MAX(${label}) AS label,
          COUNT(*) AS clicks,
          COALESCE(SUM(c.is_unique), 0) AS unique_clicks,
          COALESCE(SUM(c.is_bot), 0) AS bot_clicks,
          SUM(CASE WHEN c.lp_clicked_at IS NOT NULL AND c.is_bot = 0 THEN 1 ELSE 0 END) AS lp_clicks,
          COALESCE(SUM(CASE WHEN c.is_bot = 0 THEN c.cost_cents END), 0) AS cost
         FROM converted_clicks c
         JOIN programs p ON p.id = c.program_id
         ${dim.clickJoin ?? ""}
         WHERE ${where.sql}${campaignSql} AND c.program_id = ?${clickTime.sql}${waeExcludeSql}
         GROUP BY k`;

  return {
    sql,
    binds: [...where.binds, ...campaignBinds, programId, ...clickTime.binds],
  };
}

/**
 * Threshold for choosing clicks-first vs conversions-first join order in converted-click / CPA
 * queries. When a campaign has few clicks in the requested range (e.g. a 1-day report on a
 * campaign with 100k historical conversions), driving from `clicks` avoids scanning historical
 * conversions; for broad ranges (>500 clicks), driving from `conversions` avoids scanning
 * hundreds of thousands of wide `clicks` rows. Neither path bounds `cv.created_at`, so delayed
 * postbacks are always included.
 */
export const SELECTIVE_CONVERTED_CLICK_THRESHOLD = 500;

export type ConvertedScanStrategy = "conversions" | "clicks";

/**
 * Converted-click count and CPA cost for one campaign. Uses `CROSS JOIN` to lock SQLite's
 * join order to either conversions-first (broad ranges) or clicks-first (selective ranges).
 * A click counts when any non-rejected conversion points at it, whatever day the postback
 * arrived. CPA is applied once per click, not once per event.
 */
export function groupedConvertedQuery(
  userId: string,
  by: GroupDimension,
  options: GroupedReportOptions,
  programId: string,
  strategy: ConvertedScanStrategy = "conversions",
): { sql: string; binds: Array<string | number> } {
  const dim = reportDimension(by, options);
  const where = programWhere(userId, options, "pc", Boolean(options.campaign_id));
  const campaignSql = options.campaign_id ? " AND pc.id = ?" : "";
  const campaignBinds = options.campaign_id ? [options.campaign_id] : [];
  const clickTime = clickTimeClause(options, "cf");
  const key = aliasClickProgram(dim.click, "cf", "pc");
  const label = aliasClickProgram(dim.label ?? "NULL", "cf", "pc");
  const join = dim.clickJoin ? aliasClickProgram(dim.clickJoin, "cf", "pc") : "";

  const fromJoin =
    strategy === "clicks"
      ? `FROM converted_clicks cf
           CROSS JOIN conversions cv ON cv.click_id = cf.id`
      : `FROM conversions cv
           CROSS JOIN converted_clicks cf ON cf.id = cv.click_id`;
  // In clicks-first mode, `+cv.program_id` disables index selection on `cv.program_id` so SQLite
  // always probes `idx_conversions_click (click_id=?)` instead of scanning `idx_conversions_program_created`.
  const convProgramFilter =
    strategy === "clicks"
      ? "AND +cv.program_id = cf.program_id"
      : "AND cv.program_id = cf.program_id\n             AND cv.program_id = ?";
  const programBinds = strategy === "clicks" ? [programId] : [programId, programId];

  const sql = `SELECT k, MAX(label) AS label, COUNT(*) AS converted_clicks, COALESCE(SUM(cpa_cost), 0) AS cpa_cost
         FROM (
           SELECT ${key} AS k, MAX(${label}) AS label,
             MAX(CASE WHEN cf.is_bot = 0 THEN COALESCE(cf.cpa_cost_cents, 0) ELSE 0 END) AS cpa_cost
           ${fromJoin}
           JOIN programs pc ON pc.id = cf.program_id
           ${join}
           WHERE cv.click_id IS NOT NULL
             AND ${approvedStatusSql("cv")}
             AND ${where.sql}${campaignSql}
             ${convProgramFilter}
             AND cf.program_id = ?${clickTime.sql}
           GROUP BY cv.click_id
         )
         GROUP BY k`;

  return {
    sql,
    binds: [...where.binds, ...campaignBinds, ...programBinds, ...clickTime.binds],
  };
}

async function reportProgramsWithCurrencies(
  db: D1Database,
  userId: string,
  options: GroupedReportOptions,
): Promise<{ programIds: string[]; costCurrencies: Map<string, string> }> {
  const where = programWhere(userId, options, "p", Boolean(options.campaign_id));
  const campaignSql = options.campaign_id ? " AND p.id = ?" : "";
  const campaignBinds = options.campaign_id ? [options.campaign_id] : [];
  const { results } = await db
    .prepare(
      `SELECT p.id AS id, UPPER(COALESCE(ts.currency, 'USD')) AS currency
       FROM programs p
       LEFT JOIN traffic_sources ts ON ts.id = p.traffic_source_id
       WHERE ${where.sql}${campaignSql}`,
    )
    .bind(...where.binds, ...campaignBinds)
    .all<{ id: string; currency: string }>();
  const programIds: string[] = [];
  const costCurrencies = new Map<string, string>();
  for (const row of results ?? []) {
    programIds.push(row.id);
    costCurrencies.set(row.id, row.currency || "USD");
  }
  return { programIds, costCurrencies };
}

/**
 * Time window for one campaign. A set from and to are used as given.
 * All-time (or an open end) uses that campaign's own min/max on the table,
 * so a report never issues a scan without a created_at range.
 * `table` is a fixed name, not request input.
 */
export async function programTimeBounds(
  db: D1Database,
  table: "converted_clicks" | "conversions",
  programId: string,
  range: { from?: number; to?: number },
): Promise<{ from: number; to: number } | null> {
  if (range.from != null && range.to != null) {
    return range.to < range.from ? null : { from: range.from, to: range.to };
  }
  const row = await db
    .prepare(`SELECT MIN(created_at) AS lo, MAX(created_at) AS hi FROM ${table} WHERE program_id = ?`)
    .bind(programId)
    .first<{ lo: number | null; hi: number | null }>();
  if (row?.lo == null || row.hi == null) return null;
  const from = range.from ?? row.lo;
  const to = range.to ?? row.hi;
  return to < from ? null : { from, to };
}

/** Click-time windows for many campaigns in one batched D1 round trip when range is open. */
async function programsClickBounds(
  db: D1Database,
  programIds: string[],
  options: GroupedReportOptions,
  budget?: D1QueryBudget,
): Promise<Array<{ programId: string; bounds: { from: number; to: number } | null }>> {
  if (programIds.length === 0) return [];
  if (options.from != null && options.to != null) {
    const bounds = options.to < options.from ? null : { from: options.from, to: options.to };
    return programIds.map((programId) => ({ programId, bounds }));
  }
  const rowsByProgram = await batchAll<{ lo: number | null; hi: number | null }>(
    db,
    programIds.map((programId) => ({
      sql: "SELECT MIN(created_at) AS lo, MAX(created_at) AS hi FROM converted_clicks WHERE program_id = ?",
      binds: [programId],
    })),
    budget,
  );
  return programIds.map((programId, index) => {
    const row = rowsByProgram[index]?.[0];
    if (row?.lo == null || row.hi == null) return { programId, bounds: null };
    const from = options.from ?? row.lo;
    const to = options.to ?? row.hi;
    return { programId, bounds: to < from ? null : { from, to } };
  });
}

/**
 * Report grouped by one dimension using two GROUP BY queries (clicks, conversions).
 * Conversions = distinct converted clicks + click-less conversions, so a click with
 * registration + FTD is one conversion (per-event counts are in `events`).
 * Cost uses values stored on the click at click time: `cost_cents` (CPC/CPM or `cost`
 * URL param) plus `cpa_cost_cents` once per converted click. Click-less conversions are
 * charged the campaign's current CPA rate. Bot clicks (`is_bot`) are counted in `clicks`
 * and `bot_clicks` but carry no cost and are left out of CR / EPC / CPC denominators.
 * Cost and revenue stay in the currency they were stored in. Profit is converted to EUR.
 */

function addCost(acc: { cost_by_currency: Record<string, number> }, currency: string, amount: number) {
  const code = currency || "USD";
  acc.cost_by_currency[code] = (acc.cost_by_currency[code] ?? 0) + amount;
}

/** Profit is always EUR. `metrics.cost_cents` stays the click-cost total in the source currency. */
export function withProfit(
  metrics: CampaignMetrics,
  revenueBy: Record<string, number>,
  accountingBy: Record<string, number>,
  _fallback: string,
  fx?: {
    revenueByDay: DayRevenue[];
    costByDay?: DayRevenue[];
    rates: ReadonlyMap<string, EurUsdRate>;
    stored: EurUsdRate | null;
  },
): { metrics: CampaignMetrics; profit_by_currency: Record<string, number> | null } {
  const profit = euroProfit({
    revenueBy,
    revenueByDay: fx?.revenueByDay ?? [],
    costBy: accountingBy,
    costByDay: fx?.costByDay ?? [],
    rates: fx?.rates ?? new Map(),
    storedRate: fx?.stored ?? null,
  });
  return {
    profit_by_currency: profit.profitBy,
    metrics: { ...metrics, profit_cents: profitCents(profit.profitBy), roi: profit.roi },
  };
}

type RevenueDayMap = Map<string, DayRevenue[]>;

function pushRevenueDay(map: RevenueDayMap, key: string, day: DayRevenue) {
  const list = map.get(key);
  if (list) list.push(day);
  else map.set(key, [day]);
}

/**
 * Rates for revenue days. Spend days already in `seeded` are kept.
 * Missing days are read from the cache only, so a report GET does not write
 * FX rows. A day that is still missing uses the nearest loaded rate inside
 * `euroProfit`. The newest stored rate is read only when nothing
 * loaded covers a day.
 */
async function ratesForDates(
  db: D1Database,
  dates: Iterable<string>,
  budget: D1QueryBudget,
  seeded?: ReadonlyMap<string, EurUsdRate>,
): Promise<{ rates: Map<string, EurUsdRate>; stored: EurUsdRate | null }> {
  const rates = new Map(seeded ?? []);
  const wanted = [...new Set(dates)].filter((date) => /^\d{4}-\d{2}-\d{2}$/.test(date));
  const missing = wanted.filter((date) => !rates.has(date));
  if (missing.length > 0) {
    const calls = Math.ceil(missing.length / 80);
    if (budget.canReserve(calls)) {
      budget.reserve(calls);
      const loaded = await readEurUsdRates(db, missing);
      for (const [date, rate] of loaded) rates.set(date, rate);
    }
  }
  let stored: EurUsdRate | null = null;
  const uncovered = wanted.some((date) => eurUsdRateForDay(date, rates, null) == null);
  if (uncovered && budget.canReserve(1)) {
    budget.reserve(1);
    stored = await latestStoredEurUsdRate(db);
  }
  return { rates, stored };
}

async function loadProgramRevenueByDay(
  db: D1Database,
  userId: string,
  programIds: string[],
  filters: DailyDateFilters,
): Promise<RevenueDayMap> {
  const map: RevenueDayMap = new Map();
  const tz = filters.tz_offset_minutes;
  const day = conversionDaySql(tz, "cv");
  const time = conversionTimeClause(filters, "cv");
  for (let offset = 0; offset < programIds.length; offset += D1_BIND_CHUNK) {
    const ids = programIds.slice(offset, offset + D1_BIND_CHUNK);
    const { results } = await db
      .prepare(
        `SELECT cv.program_id AS program_id, ${day} AS day,
          ${effectiveRevenueCurrencySql(tz, "cv", joinedBrandIdSql())} AS cur,
          COALESCE(SUM(${effectiveRevenueCentsSql(tz, "cv", joinedBrandIdSql())}), 0) AS revenue
         FROM conversions cv
         JOIN programs p ON p.id = cv.program_id
         LEFT JOIN converted_clicks c ON c.id = cv.click_id
         WHERE p.user_id = ? AND cv.program_id IN (${ids.map(() => "?").join(",")})
           AND ${approvedStatusSql("cv")}${time.sql}
         GROUP BY cv.program_id, day, cur`,
      )
      .bind(userId, ...ids, ...time.binds)
      .all<{ program_id: string; day: string | null; cur: string | null; revenue: number }>();
    for (const row of results ?? []) {
      if (!row.day) continue;
      pushRevenueDay(map, row.program_id, {
        date: row.day,
        currency: row.cur || "USD",
        cents: row.revenue,
      });
    }
  }
  return map;
}

async function loadDimensionRevenueByDay(
  db: D1Database,
  dim: DimensionSql,
  where: { sql: string; binds: Array<string | number> },
  campaignSql: string,
  campaignBinds: Array<string | number>,
  convTime: { sql: string; binds: number[] },
  tzOffsetMinutes: number | undefined,
): Promise<RevenueDayMap> {
  const day = conversionDaySql(tzOffsetMinutes, "cv");
  const { results } = await db
    .prepare(
      `SELECT ${dim.conv} AS k, ${day} AS day,
        ${effectiveRevenueCurrencySql(tzOffsetMinutes, "cv", joinedBrandIdSql())} AS cur,
        COALESCE(SUM(${effectiveRevenueCentsSql(tzOffsetMinutes, "cv", joinedBrandIdSql())}), 0) AS revenue
       FROM conversions cv
       JOIN programs p ON p.id = cv.program_id
       LEFT JOIN converted_clicks c ON c.id = cv.click_id
       LEFT JOIN traffic_sources ts ON ts.id = p.traffic_source_id
       ${dim.convJoin ?? ""}
       WHERE ${where.sql}${campaignSql} AND ${approvedStatusSql("cv")}${convTime.sql}
       GROUP BY k, day, cur`,
    )
    .bind(...where.binds, ...campaignBinds, ...convTime.binds)
    .all<{ k: string | null; day: string | null; cur: string | null; revenue: number }>();
  const map: RevenueDayMap = new Map();
  for (const row of results ?? []) {
    if (!row.day) continue;
    pushRevenueDay(map, row.k ?? "\u0000", {
      date: row.day,
      currency: row.cur || "USD",
      cents: row.revenue,
    });
  }
  return map;
}

/** Turn every row that is not already EUR into one EUR profit. Same-currency USD rows are converted too. */
async function fillCrossCurrencyProfit(
  db: D1Database,
  rows: GroupedReportRow[],
  input: {
    by: GroupDimension;
    dim: DimensionSql;
    where: { sql: string; binds: Array<string | number> };
    campaignSql: string;
    campaignBinds: Array<string | number>;
    convTime: { sql: string; binds: number[] };
    tzOffsetMinutes: number | undefined;
    budget: D1QueryBudget;
    thenBy?: GroupDimension[];
  },
): Promise<void> {
  const needs = rows.filter((row) => needsEuroFx(row.revenue_by_currency, row.cost_by_currency));
  if (needs.length === 0) return;

  const byDay = input.by === "date" && !(input.thenBy?.length);
  const needsRevenueDays = needs.some((row) => needsEuroFx(row.revenue_by_currency, {}));
  let byKey: RevenueDayMap;
  const costKey: RevenueDayMap = new Map();
  if (byDay) {
    byKey = new Map();
    for (const row of needs) {
      const key = row.key ?? "\u0000";
      for (const [code, cents] of Object.entries(row.revenue_by_currency)) {
        if (!cents) continue;
        pushRevenueDay(byKey, key, { date: row.key ?? "", currency: code, cents });
      }
      for (const [code, cents] of Object.entries(row.cost_by_currency)) {
        if (!cents) continue;
        pushRevenueDay(costKey, key, { date: row.key ?? "", currency: code, cents });
      }
    }
  } else if (needsRevenueDays && input.budget.canReserve(1)) {
    input.budget.reserve(1);
    byKey = await loadDimensionRevenueByDay(
      db,
      input.dim,
      input.where,
      input.campaignSql,
      input.campaignBinds,
      input.convTime,
      input.tzOffsetMinutes,
    );
  } else {
    byKey = new Map();
  }

  const dates: string[] = [];
  for (const slices of byKey.values()) for (const slice of slices) dates.push(slice.date);
  for (const slices of costKey.values()) for (const slice of slices) dates.push(slice.date);
  const loaded = await ratesForDates(db, dates, input.budget);
  let stored = loaded.stored;
  if (stored == null && dates.length === 0 && loaded.rates.size === 0 && input.budget.canReserve(1)) {
    input.budget.reserve(1);
    stored = await latestStoredEurUsdRate(db);
  }

  for (const row of needs) {
    const key = row.key ?? "\u0000";
    const profit = withProfit(
      row.metrics,
      row.revenue_by_currency,
      row.cost_by_currency,
      row.cost_currency ?? "EUR",
      {
        revenueByDay: byKey.get(key) ?? [],
        costByDay: costKey.get(key) ?? [],
        rates: loaded.rates,
        stored,
      },
    );
    row.metrics = profit.metrics;
    row.profit_by_currency = profit.profit_by_currency;
  }
}

async function programCostCurrencies(db: D1Database, programIds: string[]): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  for (let offset = 0; offset < programIds.length; offset += D1_BIND_CHUNK) {
    const ids = programIds.slice(offset, offset + D1_BIND_CHUNK);
    if (ids.length === 0) continue;
    const { results } = await db
      .prepare(
        `SELECT p.id AS id, UPPER(COALESCE(ts.currency, 'USD')) AS currency
         FROM programs p
         LEFT JOIN traffic_sources ts ON ts.id = p.traffic_source_id
         WHERE p.id IN (${ids.map(() => "?").join(",")})`,
      )
      .bind(...ids)
      .all<{ id: string; currency: string }>();
    for (const row of results ?? []) map.set(row.id, row.currency || "USD");
  }
  return map;
}

export function isRawOnlyGroupedQuery(
  by?: GroupDimension,
  thenBy?: GroupDimension[],
  tzOffsetMinutes?: number,
): boolean {
  if (thenBy && thenBy.length > 0) return true;
  if (!by) return false;
  if (["ip", "ip_range", "user_agent", "external_id"].includes(by)) return true;
  if (TIME_DIMENSIONS.has(by) && Math.trunc(Number(tzOffsetMinutes) || 0) % 60 !== 0) return true;
  return false;
}

export async function applyGroupedCrossCurrencyProfit(
  db: D1Database,
  userId: string,
  by: GroupDimension,
  rows: GroupedReportRow[],
  options: GroupedReportOptions,
  budget: D1QueryBudget,
): Promise<void> {
  const dims = [by, ...(options.then_by ?? [])].map((d) =>
    dimensionSql(d, options.tz_offset_minutes),
  );
  const dim = dims.length === 1 ? dims[0] : combinedDimensionSql(dims);
  const where = programWhere(userId, options, "p", Boolean(options.campaign_id));
  const campaignSql = options.campaign_id ? " AND p.id = ?" : "";
  const campaignBinds = options.campaign_id ? [options.campaign_id] : [];
  const convTime = conversionTimeClause(options, "cv");
  await fillCrossCurrencyProfit(db, rows, {
    by,
    dim,
    where,
    campaignSql,
    campaignBinds,
    convTime,
    tzOffsetMinutes: options.tz_offset_minutes,
    budget,
    thenBy: options.then_by,
  });
}

/**
 * Preload shared campaign IDs, click bounds, and cost currencies once for multi-level callers
 * (such as `getDrilldownReport`), charging the shared `D1QueryBudget` and returning the exact
 * per-level D1 call count so multi-level requests can fail fast before firing any click scans.
 */
export async function prepareGroupedReportContext(
  db: D1Database,
  userId: string,
  options: GroupedReportOptions,
  budget: D1QueryBudget,
  by?: GroupDimension,
): Promise<{
  programIds: string[];
  bounds: ProgramClickBound[];
  clickPlan?: TieredClickPlan;
  costCurrencies: Map<string, string>;
  perLevelCalls: number;
}> {
  let loadedPrograms: { programIds: string[]; costCurrencies: Map<string, string> } | undefined;
  if (!options.preloaded_program_ids) {
    budget.reserve(1);
    loadedPrograms = await reportProgramsWithCurrencies(db, userId, options);
  }
  const programIds = options.preloaded_program_ids ?? loadedPrograms!.programIds;
  if (programIds.length === 0) {
    return { programIds: [], bounds: [], costCurrencies: new Map(), perLevelCalls: 0 };
  }
  const preloadedCurrencies = options.preloaded_cost_currencies ?? loadedPrograms?.costCurrencies;
  const costCurrencyCalls = preloadedCurrencies
    ? 0
    : Math.ceil(programIds.length / D1_BIND_CHUNK);
  budget.reserve(costCurrencyCalls);
  const [bounds, costCurrencies] = await Promise.all([
    options.preloaded_click_bounds
      ? Promise.resolve(options.preloaded_click_bounds)
      : programsClickBounds(db, programIds, options, budget),
    preloadedCurrencies
      ? Promise.resolve(preloadedCurrencies)
      : programCostCurrencies(db, programIds),
  ]);
  const storageEnv = options.storage_env ? { ...options.storage_env, DB: db } : undefined;
  let clickPlan = options.preloaded_click_plan;
  if (!clickPlan && storageEnv && hasTieredClickStorage(storageEnv)) {
    budget.reserve(1);
    const boundsMap = new Map(bounds.map((b) => [b.programId, b.bounds]));
    const rawOnly = isRawOnlyGroupedQuery(by, options.then_by, options.tz_offset_minutes);
    clickPlan = await loadTieredClickPlan(storageEnv, programIds, boundsMap, {
      from: options.from,
      to: options.to,
      preferD1ForUnprunedRaw: rawOnly,
      allowUnprunedD1PartialRead: true,
      rollupDim: rawOnly ? undefined : by === "network" ? "offer" : by,
    });
  }
  const clickWindowCount = clickPlan
    ? [...clickPlan.byProgram.values()].reduce(
        (sum, part) =>
          sum + part.d1Ranges.reduce((s, r) => s + (r.samplesOnly ? 1 : chunkWindows(r.from, r.to).length), 0),
        0,
      )
    : bounds.reduce(
        (sum, item) => sum + (item.bounds ? chunkWindows(item.bounds.from, item.bounds.to).length : 0),
        0,
      );
  const perLevelCalls =
    clickWindowCount + Math.ceil(programIds.length / D1_META_BATCH_SIZE) + 1;
  return { programIds, bounds, clickPlan, costCurrencies, perLevelCalls };
}

export async function getGroupedReport(
  db: D1Database,
  userId: string,
  by: GroupDimension,
  options: GroupedReportOptions,
): Promise<GroupedReportRow[]> {
  const dims = [by, ...(options.then_by ?? [])].map((d) =>
    dimensionSql(d, options.tz_offset_minutes),
  );
  const dim = dims.length === 1 ? dims[0] : combinedDimensionSql(dims);
  const where = programWhere(userId, options, "p", Boolean(options.campaign_id));
  const campaignSql = options.campaign_id ? " AND p.id = ?" : "";
  const campaignBinds = options.campaign_id ? [options.campaign_id] : [];
  // Conversions are filtered by their own timestamp (when the postback was received).
  const convTime = conversionTimeClause(options, "cv");
  const label = dim.label ?? "NULL";
  const budget = options.query_budget ?? new D1QueryBudget();
  let loadedPrograms: { programIds: string[]; costCurrencies: Map<string, string> } | undefined;
  if (!options.preloaded_program_ids) {
    budget.reserve(1);
    loadedPrograms = await reportProgramsWithCurrencies(db, userId, options);
  }
  const programIds = options.preloaded_program_ids ?? loadedPrograms!.programIds;
  if (programIds.length === 0) return [];
  const preloadedCurrencies = options.preloaded_cost_currencies ?? loadedPrograms?.costCurrencies;
  const bounds =
    options.preloaded_click_bounds ?? (await programsClickBounds(db, programIds, options, budget));

  const storageEnv = options.storage_env ? { ...options.storage_env, DB: db } : undefined;
  let clickPlan = options.preloaded_click_plan;
  if (!clickPlan && storageEnv && hasTieredClickStorage(storageEnv)) {
    budget.reserve(1);
    const boundsMap = new Map(bounds.map((b) => [b.programId, b.bounds]));
    const rawOnly = isRawOnlyGroupedQuery(by, options.then_by, options.tz_offset_minutes);
    clickPlan = await loadTieredClickPlan(storageEnv, programIds, boundsMap, {
      from: options.from,
      to: options.to,
      preferD1ForUnprunedRaw: rawOnly,
      allowUnprunedD1PartialRead: true,
      rollupDim: rawOnly ? undefined : by === "network" ? "offer" : by,
    });
  }

  const windows = clickPlan
    ? [...clickPlan.byProgram.values()].flatMap((part) =>
        part.d1Ranges.flatMap((range) =>
          (range.samplesOnly ? [range] : chunkWindows(range.from, range.to)).map((window) => ({
            samplesOnly: range.samplesOnly,
            programId: part.programId,
            from: window.from,
            to: window.to,
          })),
        ),
      )
    : bounds.flatMap((item) =>
        item.bounds
          ? chunkWindows(item.bounds.from, item.bounds.to).map((window) => ({
              programId: item.programId,
              from: window.from,
              to: window.to,
            }))
          : [],
      );

  const excludeWae = Boolean(clickPlan?.excludeMaterializedWae);
  const clickQueries = windows.map((window) =>
    groupedClickQuery(
      userId,
      by,
      { ...options, from: window.from, to: window.to },
      window.programId,
      excludeWae,
      "samplesOnly" in window && Boolean(window.samplesOnly),
    ),
  );

  // Reserve the entire grouped-report phase up front before launching parallel D1 calls so an
  // oversized all-time query fails cleanly with 400 before issuing any heavy click scans.
  const costCurrencyCalls = preloadedCurrencies
    ? 0
    : Math.ceil(programIds.length / D1_BIND_CHUNK);
  const tieredLabelCalls =
    storageEnv && clickPlan?.hasNonD1Data
      ? labelQueryCount(
          clickPlan.byProgram.size,
          [by, ...(options.then_by ?? [])],
          options.preloaded_labels,
        )
      : 0;
  budget.reserve(
    clickQueries.length +
      Math.ceil(programIds.length / D1_META_BATCH_SIZE) +
      1 +
      costCurrencyCalls +
      tieredLabelCalls,
  );

  const [clickRowSets, extraClickParts, convRows, costCurrencies] = await settleAll([
    runClickScanQueries<{
      k: string | null;
      label: string | null;
      clicks: number;
      unique_clicks: number;
      bot_clicks: number;
      lp_clicks: number;
      cost: number;
    }>(db, clickQueries),
    storageEnv && clickPlan?.hasNonD1Data
      ? queryTieredExtraGroupedClicks(storageEnv, userId, clickPlan, by, {
          then_by: options.then_by,
          tz_offset_minutes: options.tz_offset_minutes,
          preloaded_labels: options.preloaded_labels,
          rollup_cache: options.rollup_cache,
        })
      : Promise.resolve([]),
    db
      .prepare(
        `SELECT ${dim.conv} AS k, cv.event AS ev, ${effectiveRevenueCurrencySql(options.tz_offset_minutes, "cv", joinedBrandIdSql())} AS cur,
          UPPER(COALESCE(ts.currency, 'USD')) AS cost_cur, MAX(${label}) AS label,
          COUNT(DISTINCT COALESCE(cv.click_id, cv.id)) AS units,
          SUM(CASE WHEN cv.click_id IS NULL THEN 1 ELSE 0 END) AS clickless,
          COALESCE(SUM(${effectiveRevenueCentsSql(options.tz_offset_minutes, "cv", joinedBrandIdSql())}), 0) AS revenue,
          COALESCE(SUM(CASE
            WHEN cv.click_id IS NULL AND ts.cost_type = 'cpa' THEN ts.default_cost_cents
            ELSE 0 END), 0) AS cpa_cost
         FROM conversions cv
         JOIN programs p ON p.id = cv.program_id
         LEFT JOIN converted_clicks c ON c.id = cv.click_id
         LEFT JOIN traffic_sources ts ON ts.id = p.traffic_source_id
         ${dim.convJoin ?? ""}
         WHERE ${where.sql}${campaignSql} AND ${approvedStatusSql("cv")}${convTime.sql}
         GROUP BY k, ev, cur, cost_cur`,
      )
      .bind(...where.binds, ...campaignBinds, ...convTime.binds)
      .all<{
        k: string | null;
        ev: string | null;
        cur: string | null;
        label: string | null;
        units: number;
        clickless: number;
        revenue: number;
        cpa_cost: number;
        cost_cur: string | null;
      }>(),
    preloadedCurrencies
      ? Promise.resolve(preloadedCurrencies)
      : programCostCurrencies(db, programIds),
  ] as const);

  const clickParts = [
    ...windows.map((window, index) => ({
      programId: window.programId,
      rows: clickRowSets[index] ?? [],
    })),
    ...extraClickParts,
  ];
  const clicksByProgram = new Map<string, number>();
  for (const part of clickParts) {
    let total = clicksByProgram.get(part.programId) ?? 0;
    for (const row of part.rows) total += row.clicks;
    clicksByProgram.set(part.programId, total);
  }
  // Choose join direction per campaign from its actual in-range click count: selective ranges
  // probe clicks -> conversions (avoiding historical conversion scans), while broad ranges
  // probe conversions -> clicks (avoiding wide click scans). Sampled-out clicks may still have D1 conversions.
  const convertedProgramIds = programIds;
  const convertedQueries = convertedProgramIds.map((programId) => {
    const strategy: ConvertedScanStrategy =
      (clicksByProgram.get(programId) ?? 0) <= SELECTIVE_CONVERTED_CLICK_THRESHOLD
        ? "clicks"
        : "conversions";
    return groupedConvertedQuery(userId, by, options, programId, strategy);
  });
  const convertedRowSets = await batchAll<{
    k: string | null;
    label: string | null;
    converted_clicks: number;
    cpa_cost: number;
  }>(db, convertedQueries);
  const convertedParts = convertedProgramIds.map((programId, index) => ({
    programId,
    rows: convertedRowSets[index] ?? [],
  }));

  type Acc = {
    key: string | null;
    label: string | null;
    clicks: number;
    unique_clicks: number;
    bot_clicks: number;
    lp_clicks: number;
    leads: number;
    cost_by_currency: Record<string, number>;
    revenue_by_currency: Record<string, number>;
    events: Record<string, { count: number; revenue_by_currency: Record<string, number> }>;
  };
  const groups = new Map<string, Acc>();
  const get = (key: string | null, labelValue: string | null) => {
    const mapKey = key ?? "\u0000";
    let acc = groups.get(mapKey);
    if (!acc) {
      acc = {
        key,
        label: labelValue,
        clicks: 0,
        unique_clicks: 0,
        bot_clicks: 0,
        lp_clicks: 0,
        leads: 0,
        cost_by_currency: {},
        revenue_by_currency: {},
        events: {},
      };
      groups.set(mapKey, acc);
    }
    acc.label ??= labelValue;
    return acc;
  };

  const isTimeDimension = TIME_DIMENSIONS.has(by);
  
  for (const part of clickParts) {
    const sourceCurrency = costCurrencies.get(part.programId) ?? "USD";
    for (const row of part.rows) {
      const acc = get(row.k, row.label);
      acc.clicks += row.clicks;
      acc.unique_clicks += row.unique_clicks;
      acc.bot_clicks += row.bot_clicks;
      acc.lp_clicks += row.lp_clicks;
      addCost(acc, sourceCurrency, row.cost);
    }
  }
  for (const part of convertedParts) {
    const sourceCurrency = costCurrencies.get(part.programId) ?? "USD";
    for (const row of part.rows) {
      const acc = get(row.k, row.label);
      // Time buckets count leads from the postback day (convRows). Other dimensions
      // count each in-range click once, however many approved postbacks it has.
      if (!isTimeDimension) acc.leads += row.converted_clicks;
      addCost(acc, sourceCurrency, row.cpa_cost);
    }
  }
  const currencyCounts = new Map<string, number>();
  for (const row of convRows.results ?? []) {
    const acc = get(row.k, row.label);
    const cur = row.cur || "USD";
    // For time dimensions, ALL leads come from conversion rows (click-attached + clickless).
    // For other dimensions, only clickless conversions are added here.
    acc.leads += isTimeDimension ? row.units : row.clickless;
    addCost(acc, row.cost_cur || "USD", row.cpa_cost);
    acc.revenue_by_currency[cur] = (acc.revenue_by_currency[cur] ?? 0) + row.revenue;
    currencyCounts.set(cur, (currencyCounts.get(cur) ?? 0) + row.units);
    if (row.ev) {
      const ev = (acc.events[row.ev] ??= { count: 0, revenue_by_currency: {} });
      ev.count += row.units;
      ev.revenue_by_currency[cur] = (ev.revenue_by_currency[cur] ?? 0) + row.revenue;
    }
  }
  const currency = primaryCurrency(currencyCounts);

  const rows = [...groups.values()].map((acc) => {
    if (options.raw_cost_totals) {
      options.raw_cost_totals.set(acc.key ?? "\u0000", { ...acc.cost_by_currency });
    }
    const cost = finalizeCost(acc.cost_by_currency);
    const base = computeMetrics({
      clicks: acc.clicks,
      bot_clicks: acc.bot_clicks,
      lp_clicks: acc.lp_clicks,
      leads: acc.leads,
      revenue_cents: acc.revenue_by_currency[currency] ?? 0,
      cost_cents: cost.cost_cents,
    });
    const profit = withProfit(base, acc.revenue_by_currency, cost.cost_by_currency, cost.cost_currency ?? "USD");
    return {
      key: acc.key,
      label: acc.label ?? acc.key ?? "(none)",
      unique_clicks: acc.unique_clicks,
      bot_clicks: acc.bot_clicks,
      metrics: profit.metrics,
      events: Object.fromEntries(Object.entries(acc.events).map(([ev, e]) => [ev, e.count])),
      event_metrics: computeEventMetrics(
        Object.fromEntries(
          Object.entries(acc.events).map(([ev, e]) => [
            ev,
            { count: e.count, revenue_cents: e.revenue_by_currency[currency] ?? 0 },
          ]),
        ),
        acc.clicks - acc.bot_clicks,
        cost.cost_cents,
      ),
      currency,
      revenue_by_currency: acc.revenue_by_currency,
      cost_currency: cost.cost_currency,
      cost_by_currency: cost.cost_by_currency,
      profit_by_currency: profit.profit_by_currency,
    };
  });

  if (!options.defer_cross_currency_profit) {
    await fillCrossCurrencyProfit(db, rows, {
      by,
      dim,
      where,
      campaignSql,
      campaignBinds,
      convTime,
      tzOffsetMinutes: options.tz_offset_minutes,
      budget,
      thenBy: options.then_by,
    });
  }

  if (TIME_DIMENSIONS.has(by)) {
    return rows.sort((a, b) => (a.key ?? "").localeCompare(b.key ?? ""));
  }
  return rows.sort((a, b) => b.metrics.clicks - a.metrics.clicks || b.metrics.leads - a.metrics.leads);
}

/** D1 rejects a statement with more than 100 bound parameters. */
const D1_BIND_CHUNK = 80;

type DailyStats = {
  impressions: number;
  dates: Set<string>;
  /** Wallet currency → UTC date → cents. Currencies are not added together. */
  byCurrency: Map<string, Map<string, number>>;
};

function emptyDaily(): DailyStats {
  return { impressions: 0, dates: new Set(), byCurrency: new Map() };
}

function addSpend(stats: DailyStats, date: string, currency: string, impressions: number, spend: number) {
  const code = currency.trim().toUpperCase() || "USD";
  stats.impressions += impressions;
  stats.dates.add(date);
  const days = stats.byCurrency.get(code) ?? new Map<string, number>();
  days.set(date, (days.get(date) ?? 0) + spend);
  stats.byCurrency.set(code, days);
}

/**
 * One currency: the wallet amount in its column, the other column converted.
 * Two currencies: each column is only its own cents. Nothing is converted or added.
 */
/** Imported spend days in the source currency. Leftover click cost stays undated and uses the newest rate. */
function accountingCostDays(
  stats: DailyStats | undefined,
  currency: string,
  folded: number | null,
): DayRevenue[] {
  if (folded == null || !stats) return [];
  const days = stats.byCurrency.get(currency);
  if (!days) return [];
  const out: DayRevenue[] = [];
  for (const [date, cents] of days) out.push({ date, currency, cents });
  return out;
}

function spendFromDaily(
  stats: DailyStats | undefined,
  fxRates: ReadonlyMap<string, { rate: number; sourceDate: string }>,
): { spend: SpendPair; imported: number | null; currency: string | null } {
  if (!stats || stats.byCurrency.size === 0) {
    return { spend: EMPTY_SPEND, imported: null, currency: null };
  }
  if (stats.byCurrency.size === 1) {
    const [currency, days] = [...stats.byCurrency.entries()][0]!;
    let imported = 0;
    for (const cents of days.values()) imported += cents;
    return { spend: aggregateSpend(days, currency, fxRates), imported, currency };
  }
  let eur: number | null = null;
  let usd: number | null = null;
  for (const [currency, days] of stats.byCurrency) {
    let sum = 0;
    for (const cents of days.values()) sum += cents;
    // The campaigns list only has Spend € and Spend $. Any other code is left out
    // of both columns: it is not converted into EUR or USD and not added to them.
    if (currency === "EUR") eur = (eur ?? 0) + sum;
    else if (currency === "USD") usd = (usd ?? 0) + sum;
  }
  return {
    spend: { eur_cents: eur, usd_cents: usd, native: null, rates: [] },
    imported: null,
    currency: null,
  };
}

type DailyDateFilters = ReportFilters & {
  from_date?: string;
  to_date?: string;
  timezone?: string;
  tz_offset_minutes?: number;
  query_budget?: D1QueryBudget;
  storage_env?: Env;
};

/**
 * Imported spend by campaign and day. Date-only ranges use the explicit calendar day so
 * non-UTC accounts do not pull in adjacent days; numeric UTC timestamps keep UTC day bounds
 * matching provider-imported UTC daily stats.
 */
async function loadDailyStats(
  db: D1Database,
  programIds: string[],
  filters: DailyDateFilters,
): Promise<Map<string, DailyStats>> {
  const byProgram = new Map<string, DailyStats>();
  for (let offset = 0; offset < programIds.length; offset += D1_BIND_CHUNK) {
    const ids = programIds.slice(offset, offset + D1_BIND_CHUNK);
    const binds: Array<string | number> = [...ids];
    const dateSql: string[] = [];
    if (filters.from != null) {
      dateSql.push("ds.date >= ?");
      binds.push(filters.from_date ?? new Date(filters.from).toISOString().slice(0, 10));
    }
    if (filters.to != null) {
      dateSql.push("ds.date <= ?");
      binds.push(filters.to_date ?? new Date(filters.to).toISOString().slice(0, 10));
    }
    const { results } = await db
      .prepare(
        `SELECT ds.program_id AS program_id, ds.date AS date,
           UPPER(COALESCE(NULLIF(ds.currency, ''), ts.currency, 'USD')) AS currency,
           SUM(ds.impressions) AS impressions, SUM(ds.spend_cents) AS spend_cents
         FROM traffic_source_daily_stats ds
         LEFT JOIN traffic_sources ts ON ts.id = ds.traffic_source_id
         WHERE ds.program_id IN (${ids.map(() => "?").join(",")})${dateSql.length ? ` AND ${dateSql.join(" AND ")}` : ""}
         GROUP BY ds.program_id, ds.date, UPPER(COALESCE(NULLIF(ds.currency, ''), ts.currency, 'USD'))`,
      )
      .bind(...binds)
      .all<{ program_id: string; date: string; currency: string | null; impressions: number | null; spend_cents: number | null }>();
    for (const row of results ?? []) {
      const stats = byProgram.get(row.program_id) ?? emptyDaily();
      addSpend(stats, row.date, row.currency || "USD", row.impressions ?? 0, row.spend_cents ?? 0);
      byProgram.set(row.program_id, stats);
    }
  }
  return byProgram;
}

/**
 * Click cost on one campaign and one window, grouped by account-local day.
 * Reads only columns in `idx_clicks_program_created_stats` (no `cpa_cost_cents`),
 * so D1 can answer it from the covering index. Exported so tests explain this SQL.
 */
export function importedDayClickCostQuery(
  programId: string,
  from: number,
  to: number,
  tzOffsetMinutes?: number,
  excludeMaterializedWae = false,
  samplesOnly = false,
): { sql: string; binds: Array<string | number> } {
  const tz = tzModifier(tzOffsetMinutes);
  const waeExcludeSql = samplesOnly ? " AND c.local_only = 1" : excludeMaterializedWae ? " AND substr(c.id, 1, 6) != 'clk_w_'" : "";
  return {
    sql: `SELECT strftime('%Y-%m-%d', c.created_at / 1000, 'unixepoch'${tz}) AS day,
          COALESCE(SUM(CASE WHEN c.is_bot = 0 THEN c.cost_cents END), 0) AS cost
         FROM converted_clicks c
         WHERE c.program_id = ? AND c.created_at >= ? AND c.created_at <= ?${waeExcludeSql}
         GROUP BY day`,
    binds: [programId, from, to],
  };
}

/**
 * CPA snapshot once per converted click, for the same window and day bucket.
 * Driven from conversions and the click primary key, same as the report total.
 */
export function importedDayCpaQuery(
  programId: string,
  from: number,
  to: number,
  tzOffsetMinutes?: number,
  strategy: ConvertedScanStrategy = "conversions",
): { sql: string; binds: Array<string | number> } {
  const tz = tzModifier(tzOffsetMinutes);
  const day = `strftime('%Y-%m-%d', cf.created_at / 1000, 'unixepoch'${tz})`;
  const fromJoin =
    strategy === "clicks"
      ? `FROM converted_clicks cf
           CROSS JOIN conversions cv ON cv.click_id = cf.id`
      : `FROM conversions cv
           CROSS JOIN converted_clicks cf ON cf.id = cv.click_id`;
  const convProgramFilter =
    strategy === "clicks"
      ? "AND +cv.program_id = cf.program_id"
      : "AND cv.program_id = cf.program_id\n             AND cv.program_id = ?";
  const programBinds = strategy === "clicks" ? [programId] : [programId, programId];
  return {
    sql: `SELECT day, COALESCE(SUM(cpa_cost), 0) AS cost
         FROM (
           SELECT ${day} AS day,
             MAX(CASE WHEN cf.is_bot = 0 THEN COALESCE(cf.cpa_cost_cents, 0) ELSE 0 END) AS cpa_cost
           ${fromJoin}
           WHERE cv.click_id IS NOT NULL
             AND ${approvedStatusSql("cv")}
             ${convProgramFilter}
             AND cf.program_id = ?
             AND cf.created_at >= ? AND cf.created_at <= ?
           GROUP BY cv.click_id
         )
         GROUP BY day`,
    binds: [...programBinds, from, to],
  };
}

function nextIsoDay(date: string): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
}

/** Consecutive UTC dates become one range, so a gap is not scanned. */
function consecutiveDateRanges(dates: Iterable<string>): Array<{ from: string; to: string }> {
  const sorted = [...new Set(dates)].filter((date) => /^\d{4}-\d{2}-\d{2}$/.test(date)).sort();
  const ranges: Array<{ from: string; to: string }> = [];
  for (const date of sorted) {
    const last = ranges[ranges.length - 1];
    if (last && nextIsoDay(last.to) === date) last.to = date;
    else ranges.push({ from: date, to: date });
  }
  return ranges;
}

/**
 * Click instants that can fall on an imported local day.
 * `ds.date` is a UTC day string. The report buckets clicks in the account timezone,
 * so the window is shifted by that offset and then clipped to the report range.
 */
function importedClickWindows(
  stats: Map<string, DailyStats>,
  filters: ReportFilters & { tz_offset_minutes?: number },
): Array<{ programId: string; from: number; to: number; dates: Set<string> }> {
  const offsetMs = Math.trunc(Number(filters.tz_offset_minutes) || 0) * 60_000;
  const windows: Array<{ programId: string; from: number; to: number; dates: Set<string> }> = [];
  for (const [programId, daily] of stats) {
    for (const range of consecutiveDateRanges(daily.dates)) {
      let from = Date.parse(`${range.from}T00:00:00.000Z`) - offsetMs;
      let to = Date.parse(`${range.to}T23:59:59.999Z`) - offsetMs;
      if (filters.from != null) from = Math.max(from, filters.from);
      if (filters.to != null) to = Math.min(to, filters.to);
      if (to < from) continue;
      for (const chunk of chunkWindows(from, to)) {
        windows.push({ programId, from: chunk.from, to: chunk.to, dates: daily.dates });
      }
    }
  }
  return windows;
}

/**
 * The part of the campaign click total that sits on days with an imported row.
 * That total is non-bot `cost_cents` plus CPA once per converted click. This reads
 * the same two ways, and only inside the imported days: an all-time report must
 * not scan every historical click. `cpa_cost_cents` is not on the clicks covering
 * index, so it is not read from a clicks scan.
 */
type ImportedClickCostPlan = {
  windows: Array<{ programId: string; from: number; to: number; dates: Set<string> }>;
  clickQueries: Array<{ sql: string; binds: Array<string | number> }>;
  cpaEntries: Array<[string, { from: number; to: number; dates: Set<string> }]>;
  tzOffsetMinutes?: number;
  d1Calls: number;
};

/**
 * Plan the queries for the part of campaign click cost that sits on days with an imported row.
 * Splitting planning from execution lets the caller reserve the full D1 query budget before
 * launching parallel phases (imported-day click scans + FX rate lookups).
 */
function planImportedClickCost(
  stats: Map<string, DailyStats>,
  filters: ReportFilters & { tz_offset_minutes?: number },
  clickPlan?: TieredClickPlan,
): ImportedClickCostPlan {
  const rawWindows = importedClickWindows(stats, filters);
  if (rawWindows.length === 0) {
    return {
      windows: rawWindows,
      clickQueries: [],
      cpaEntries: [],
      tzOffsetMinutes: filters.tz_offset_minutes,
      d1Calls: 0,
    };
  }

  // Exclude archived R2 days and post-cutover WAE ranges from D1 click-cost scans so they are not double-counted.
  const windows = clickPlan?.hasNonD1Data
    ? rawWindows.flatMap((window) => {
        const part = clickPlan.byProgram.get(window.programId);
        if (!part) return [window];
        return part.d1Ranges.flatMap(range => {
          const from = Math.max(window.from, range.from);
          const to = Math.min(window.to, range.to);
          return from > to ? [] : [{ ...window, from, to, samplesOnly: range.samplesOnly }];
        });
      })
    : rawWindows;

  const excludeWae = Boolean(clickPlan?.excludeMaterializedWae);
  const clickQueries = windows.map((window) =>
    importedDayClickCostQuery(
      window.programId,
      window.from,
      window.to,
      filters.tz_offset_minutes,
      excludeWae,
      "samplesOnly" in window && Boolean(window.samplesOnly),
    ),
  );
  // Run at most one CPA query per program over its imported span instead of per 7-day click chunk.
  // Use rawWindows so CPA on converted clicks (always materialized in D1) covers archived & WAE days too.
  const cpaSpans = new Map<string, { from: number; to: number; dates: Set<string> }>();
  for (const window of rawWindows) {
    const cur = cpaSpans.get(window.programId);
    if (!cur) {
      cpaSpans.set(window.programId, { from: window.from, to: window.to, dates: window.dates });
    } else {
      if (window.from < cur.from) cur.from = window.from;
      if (window.to > cur.to) cur.to = window.to;
    }
  }
  const cpaEntries = [...cpaSpans.entries()];
  const d1Calls = clickQueries.length + Math.ceil(cpaEntries.length / D1_META_BATCH_SIZE);
  return { windows, clickQueries, cpaEntries, tzOffsetMinutes: filters.tz_offset_minutes, d1Calls };
}

function mergeImportedClickCosts(
  plan: ImportedClickCostPlan,
  clickRowSets: Array<Array<{ day: string | null; cost: number }>>,
  tieredCosts: Map<string, number>,
  cpaRowSets: Array<Array<{ day: string | null; cost: number }>>,
): Map<string, number> {
  const replaced = new Map<string, number>();
  plan.windows.forEach((window, index) => {
    for (const row of clickRowSets[index] ?? []) {
      if (!row.day || !window.dates.has(row.day)) continue;
      replaced.set(window.programId, (replaced.get(window.programId) ?? 0) + row.cost);
    }
  });
  for (const [programId, cost] of tieredCosts) {
    replaced.set(programId, (replaced.get(programId) ?? 0) + cost);
  }
  plan.cpaEntries.forEach(([programId, span], index) => {
    for (const row of cpaRowSets[index] ?? []) {
      if (!row.day || !span.dates.has(row.day)) continue;
      replaced.set(programId, (replaced.get(programId) ?? 0) + row.cost);
    }
  });
  return replaced;
}

export async function listCampaignReports(
  db: D1Database,
  userId: string,
  filters: DailyDateFilters,
): Promise<CampaignReportRow[]> {
  const budget = filters.query_budget ?? new D1QueryBudget();
  budget.reserve(1);
  const where = programWhere(userId, filters);
  const { results } = await db
    .prepare(
      `SELECT base.*, b.name AS revenue_brand_name,
        (SELECT 1 FROM deals d WHERE d.brand_id = base.revenue_brand_id
           AND d.event_type IN ('ftd', 'registration', 'revshare') LIMIT 1) AS revenue_brand_has_deal,
        (SELECT 1 FROM deals d WHERE d.brand_id = base.revenue_brand_id
           AND d.event_type IN ('ftd', 'registration') LIMIT 1) AS revenue_brand_has_cpa,
        (SELECT 1 FROM deals d WHERE d.brand_id = base.revenue_brand_id
           AND d.event_type = 'revshare' LIMIT 1) AS revenue_brand_has_rs
       FROM (
         SELECT ${PROGRAM_COLUMNS},
           g.name AS group_name,
           ts.name AS traffic_source_name,
           ts.cost_type,
           ts.default_cost_cents,
           UPPER(COALESCE(ts.currency, 'USD')) AS cost_currency,
           ${campaignListBrandIdSql()} AS revenue_brand_id
         FROM programs p
         LEFT JOIN groups g ON g.id = p.group_id
         LEFT JOIN traffic_sources ts ON ts.id = p.traffic_source_id
         WHERE ${where.sql}
       ) base
       LEFT JOIN brands b ON b.id = base.revenue_brand_id
       ORDER BY base.created_at DESC`,
    )
    .bind(...where.binds)
    .all<ProgramRow>();

  const programs = results ?? [];
  if (programs.length === 0) return [];

  const programIds = programs.map((p) => p.id);
  const costCurrencies = new Map(
    programs.map((p) => [p.id, (p.cost_currency || "USD").toUpperCase()]),
  );

  // Load lightweight click bounds and daily-spend metadata first so the complete campaign plan
  // (grouped scans + imported-day scans + FX) is validated before launching either heavy scan pool.
  const storageEnv = filters.storage_env ? { ...filters.storage_env, DB: db } : undefined;
  const needsTieredPlan = Boolean(storageEnv && hasTieredClickStorage(storageEnv));
  const dailyStatsCalls = Math.ceil(programIds.length / D1_BIND_CHUNK);
  const hasStaticRange = filters.from != null && filters.to != null;
  const boundsCalls = hasStaticRange ? 0 : Math.ceil(programIds.length / D1_META_BATCH_SIZE);
  budget.assertAvailable(dailyStatsCalls + boundsCalls + (needsTieredPlan ? 1 : 0));
  budget.reserve(dailyStatsCalls + (needsTieredPlan ? 1 : 0));

  let bounds: ProgramClickBound[];
  let dailyStatsMap: Map<string, DailyStats>;
  let clickPlan: TieredClickPlan | undefined;
  if (hasStaticRange) {
    bounds = await programsClickBounds(db, programIds, filters, budget);
    const boundsMap = new Map(bounds.map((b) => [b.programId, b.bounds]));
    [clickPlan, dailyStatsMap] = await Promise.all([
      needsTieredPlan
        ? loadTieredClickPlan(storageEnv!, programIds, boundsMap, {
            from: filters.from,
            to: filters.to,
            allowUnprunedD1PartialRead: true,
          })
        : Promise.resolve(undefined),
      loadDailyStats(db, programIds, filters),
    ]);
  } else {
    [bounds, dailyStatsMap] = await Promise.all([
      programsClickBounds(db, programIds, filters, budget),
      loadDailyStats(db, programIds, filters),
    ]);
    clickPlan = needsTieredPlan
      ? await loadTieredClickPlan(
          storageEnv!,
          programIds,
          new Map(bounds.map((b) => [b.programId, b.bounds])),
          { from: filters.from, to: filters.to, allowUnprunedD1PartialRead: true },
        )
      : undefined;
  }

  // Imported-spend day matching groups by local `date`; fractional-hour timezones (+5:30/+5:45)
  // cannot use hourly R2 rollups, so keep intact pre-archived days on D1 while campaign totals still use rollups.
  const needsImportedRawPlan =
    needsTieredPlan &&
    isRawOnlyGroupedQuery("date", undefined, filters.tz_offset_minutes) &&
    [...dailyStatsMap.values()].some((stats) => stats.dates.size > 0);
  if (needsImportedRawPlan) {
    budget.assertAvailable(1);
    budget.reserve(1);
  }
  const importedClickPlan = needsImportedRawPlan
    ? await loadTieredClickPlan(
        storageEnv!,
        programIds,
        new Map(bounds.map((b) => [b.programId, b.bounds])),
        { from: filters.from, to: filters.to, preferD1ForUnprunedRaw: true, allowUnprunedD1PartialRead: true },
      )
    : clickPlan;

  const groupedClickWindowCount = clickPlan
    ? [...clickPlan.byProgram.values()].reduce(
        (sum, part) =>
          sum + part.d1Ranges.reduce((s, r) => s + (r.samplesOnly ? 1 : chunkWindows(r.from, r.to).length), 0),
        0,
      )
    : bounds.reduce(
        (sum, item) => sum + (item.bounds ? chunkWindows(item.bounds.from, item.bounds.to).length : 0),
        0,
      );
  const groupedCalls =
    groupedClickWindowCount + Math.ceil(programIds.length / D1_META_BATCH_SIZE) + 1;
  const importedPlan = planImportedClickCost(dailyStatsMap, filters, importedClickPlan);
  const rateDates = new Set<string>();
  for (const stats of dailyStatsMap.values()) for (const date of stats.dates) rateDates.add(date);
  const fxCalls = maxFxRateD1Calls(rateDates.size);
  // Check the complete campaign plan before starting grouped scans so oversized requests fail fast.
  budget.assertAvailable(groupedCalls + importedPlan.d1Calls + fxCalls);
  budget.reserve(importedPlan.d1Calls + fxCalls);

  const rollupCache = createRollupCache();
  const preloadedLabels: PreloadedLabels = {
    campaign: new Map(programs.map((program) => [program.id, program.name])),
  };
  const datesByProgram = new Map<string, Set<string>>();
  for (const [programId, stats] of dailyStatsMap) {
    if (stats.dates.size > 0) datesByProgram.set(programId, stats.dates);
  }

  // Keep D1 click-scan concurrency bounded at REPORT_QUERY_CONCURRENCY (4): only overlap
  // imported-day D1 click scans with wave 1 when getGroupedReport uses WAE/R2 without D1 click scans.
  const overlapImportedClickScans =
    groupedClickWindowCount === 0 && importedPlan.clickQueries.length > 0;
  const emptyImportedRows: Array<{ day: string | null; cost: number }[]> = [];
  const fxAbort = new AbortController();
  const abortFxOnError = <T>(p: Promise<T>): Promise<T> =>
    p.catch((err) => {
      fxAbort.abort();
      throw err;
    });

  const [grouped, wave1ImportedClickRowSets, tieredImportedCosts, fxRates] = await settleAll([
    abortFxOnError(
      getGroupedReport(db, userId, "campaign", {
        ...filters,
        preloaded_program_ids: programIds,
        preloaded_cost_currencies: costCurrencies,
        preloaded_click_bounds: bounds,
        preloaded_click_plan: clickPlan,
        preloaded_labels: preloadedLabels,
        rollup_cache: rollupCache,
        query_budget: budget,
        defer_cross_currency_profit: true,
      }),
    ),
    abortFxOnError(
      overlapImportedClickScans
        ? runClickScanQueries<{ day: string | null; cost: number }>(db, importedPlan.clickQueries)
        : Promise.resolve(emptyImportedRows),
    ),
    abortFxOnError(
      storageEnv && importedClickPlan?.hasNonD1Data && datesByProgram.size > 0
        ? queryTieredImportedDayClickCosts(
            storageEnv,
            importedClickPlan,
            datesByProgram,
            filters.tz_offset_minutes,
            rollupCache,
          )
        : Promise.resolve(new Map<string, number>()),
    ),
    rateDates.size > 0
      ? ensureEurUsdRates(db, [...rateDates], fetch, Date.now(), fxAbort.signal)
      : Promise.resolve(new Map()),
  ] as const);

  const byCampaign = new Map(grouped.map((row) => [row.key, row]));
  const clicksByProgram = new Map<string, number>();
  for (const row of grouped) {
    if (row.key != null) clicksByProgram.set(row.key, row.metrics.clicks);
  }
  const empty = computeMetrics({ clicks: 0, lp_clicks: 0, leads: 0, revenue_cents: 0, cost_cents: 0 });
  const currency = grouped[0]?.currency ?? "USD";
  const fxIds = programs
    .filter((program) => {
      const revenueBy = byCampaign.get(program.id)?.revenue_by_currency ?? {};
      const costCurrency = (program.cost_currency || "USD").toUpperCase();
      // USD (or any non-EUR) cost is converted too, including a same-currency Propeller row.
      return needsEuroFx(revenueBy, {}) || costCurrency !== "EUR";
    })
    .map((program) => program.id);
  const cpaQueries = importedPlan.cpaEntries.map(([programId, span]) => {
    const strategy: ConvertedScanStrategy =
      (clicksByProgram.get(programId) ?? 0) <= SELECTIVE_CONVERTED_CLICK_THRESHOLD
        ? "clicks"
        : "conversions";
    return importedDayCpaQuery(programId, span.from, span.to, importedPlan.tzOffsetMinutes, strategy);
  });
  const fxRevChunks = fxIds.length > 0 ? Math.ceil(fxIds.length / D1_BIND_CHUNK) : 0;
  const canLoadRevenueDays = fxRevChunks > 0 && budget.canReserve(fxRevChunks);
  if (canLoadRevenueDays) budget.reserve(fxRevChunks);

  const [importedClickRowSets, cpaRowSets, revenueDays] = await settleAll([
    !overlapImportedClickScans && importedPlan.clickQueries.length > 0
      ? runClickScanQueries<{ day: string | null; cost: number }>(db, importedPlan.clickQueries)
      : Promise.resolve(wave1ImportedClickRowSets),
    cpaQueries.length > 0
      ? batchAll<{ day: string | null; cost: number }>(db, cpaQueries)
      : Promise.resolve([]),
    canLoadRevenueDays
      ? loadProgramRevenueByDay(db, userId, fxIds, filters)
      : Promise.resolve<RevenueDayMap>(new Map()),
  ] as const);
  const replacedClickCost = mergeImportedClickCosts(
    importedPlan,
    importedClickRowSets,
    tieredImportedCosts,
    cpaRowSets,
  );

  let storedRate: EurUsdRate | null = null;
  if (fxIds.length > 0) {
    const revenueDates: string[] = [];
    for (const slices of revenueDays.values()) for (const slice of slices) revenueDates.push(slice.date);
    const loaded = await ratesForDates(db, revenueDates, budget, fxRates);
    for (const [date, rate] of loaded.rates) fxRates.set(date, rate);
    storedRate = loaded.stored;
    if (storedRate == null && revenueDates.length === 0 && fxRates.size === 0 && budget.canReserve(1)) {
      budget.reserve(1);
      storedRate = await latestStoredEurUsdRate(db);
    }
  }

  return programs.map((program) => {
    const groupedRow = byCampaign.get(program.id);
    const clickMetrics = groupedRow?.metrics ?? empty;
    const dailyStats = dailyStatsMap.get(program.id);
    const costCurrency = (program.cost_currency || "USD").toUpperCase();
    const view = spendFromDaily(dailyStats, fxRates);
    // A row with a zero spend still counts: the API reported the day.
    const imported_spend_cents = view.imported;
    const impressions = dailyStats !== undefined ? dailyStats.impressions : null;
    // Fold imported spend into click cost only when they are the same currency.
    // EUR and USD are never added. Days the API did not return keep click cost.
    const folded = view.currency === costCurrency ? imported_spend_cents : null;
    const replaced = folded == null ? 0 : Math.min(clickMetrics.cost_cents, Math.round(replacedClickCost.get(program.id) ?? 0));
    const accounting = folded == null ? clickMetrics.cost_cents : clickMetrics.cost_cents - replaced + folded;
    const metrics =
      imported_spend_cents == null
        ? clickMetrics
        : {
            ...computeMetrics({
              clicks: clickMetrics.clicks,
              bot_clicks: clickMetrics.bot_clicks,
              lp_clicks: clickMetrics.lp_clicks,
              leads: clickMetrics.leads,
              revenue_cents: clickMetrics.revenue_cents,
              cost_cents: accounting,
            }),
            // Cost stays the click sum. Profit, ROI and CPC above use `accounting`.
            cost_cents: clickMetrics.cost_cents,
          };
    const event_metrics =
      imported_spend_cents == null
        ? (groupedRow?.event_metrics ?? {})
        : computeEventMetrics(
            Object.fromEntries(
              Object.entries(groupedRow?.event_metrics ?? {}).map(([name, metric]) => [
                name,
                { count: metric.count, revenue_cents: metric.revenue_cents },
              ]),
            ),
            clickMetrics.clicks - clickMetrics.bot_clicks,
            accounting,
          );

    const spend = view.spend;
    const revenueBy = groupedRow?.revenue_by_currency ?? {};
    // Profit is always EUR. USD revenue and USD cost convert per day at the ECB
    // rate, then the euro cost is subtracted. Spend € is the imported wallet
    // total only, so a few cents of click cost on days with no daily-stats row
    // make an EUR source's profit differ from −Spend €.
    const costDays = accountingCostDays(dailyStats, costCurrency, folded);
    const profit = withProfit(metrics, revenueBy, { [costCurrency]: accounting }, costCurrency, {
      revenueByDay: revenueDays.get(program.id) ?? [],
      costByDay: costDays,
      rates: fxRates,
      stored: storedRate,
    });
    const revenueTotal = Object.values(revenueBy).reduce((sum, cents) => sum + cents, 0);
    const revenue_hint: CampaignReportRow["revenue_hint"] =
      clickMetrics.leads > 0 && revenueTotal === 0
        ? !program.revenue_brand_id
          ? "no_brand"
          : !program.revenue_brand_has_deal
            ? "no_deal"
            : program.revenue_brand_has_rs && !program.revenue_brand_has_cpa
              ? "rs_needs_amount"
              : null
        : null;

    const result: CampaignReportRow = {
      ...program,
      group_name: program.group_name,
      traffic_source_name: program.traffic_source_name,
      cost_type: program.cost_type,
      default_cost_cents: program.default_cost_cents ?? 0,
      metrics: profit.metrics,
      events: groupedRow?.events ?? {},
      event_metrics,
      currency,
      revenue_by_currency: revenueBy,
      revenue_hint,
      revenue_brand_name: program.revenue_brand_name,
      cost_currency: costCurrency,
      cost_by_currency: { [costCurrency]: clickMetrics.cost_cents },
      profit_by_currency: profit.profit_by_currency,
      imported_spend_cents,
      spend_eur_cents: spend.eur_cents,
      spend_usd_cents: spend.usd_cents,
      spend_native: spend.native,
      spend_rates: spend.rates,
      impressions,
      cost_source: imported_spend_cents == null ? "clicks" : "daily_stats",
    };
    return result;
  });
}

export async function getCampaignTrendsWithCurrency(
  db: D1Database,
  programId: string,
  userId: string,
  filters: DailyDateFilters,
): Promise<{ trends: TrendPoint[]; cost_currency: string; revenue_currency: string }> {
  const binds: Array<string | number> = [programId];
  const dateSql: string[] = [];
  if (filters.from != null) {
    dateSql.push("ds.date >= ?");
    binds.push(filters.from_date ?? new Date(filters.from).toISOString().slice(0, 10));
  }
  if (filters.to != null) {
    dateSql.push("ds.date <= ?");
    binds.push(filters.to_date ?? new Date(filters.to).toISOString().slice(0, 10));
  }

  // Load lightweight planning metadata (source currency, daily stats, and click bounds) first so
  // the complete trends plan (grouped scans + FX + historical currency) is checked before starting
  // heavy click scans.
  const budget = filters.query_budget ?? new D1QueryBudget();
  const boundsCalls = filters.from != null && filters.to != null ? 0 : 1;
  budget.assertAvailable(1 + boundsCalls);
  budget.reserve(1);
  const [metaBatch, bounds] = await Promise.all([
    db.batch([
      db
        .prepare(
          `SELECT UPPER(COALESCE(ts.currency, 'USD')) AS currency
           FROM programs p
           LEFT JOIN traffic_sources ts ON ts.id = p.traffic_source_id
           WHERE p.id = ? AND p.user_id = ?`,
        )
        .bind(programId, userId),
      db
        .prepare(
          `SELECT ds.date AS date,
             UPPER(COALESCE(NULLIF(ds.currency, ''), ts.currency, 'USD')) AS currency,
             SUM(ds.impressions) AS impressions, SUM(ds.spend_cents) AS spend_cents
           FROM traffic_source_daily_stats ds
           LEFT JOIN traffic_sources ts ON ts.id = ds.traffic_source_id
           WHERE ds.program_id = ?${dateSql.length ? ` AND ${dateSql.join(" AND ")}` : ""}
           GROUP BY ds.date, UPPER(COALESCE(NULLIF(ds.currency, ''), ts.currency, 'USD'))`,
        )
        .bind(...binds),
    ]),
    programsClickBounds(db, [programId], { from: filters.from, to: filters.to }, budget),
  ]);

  const source = (metaBatch[0]?.results?.[0] as { currency: string } | undefined) ?? null;
  if (!source) {
    return { trends: [], cost_currency: "USD", revenue_currency: "USD" };
  }
  const statsRows = (metaBatch[1]?.results ?? []) as Array<{
    date: string;
    currency: string | null;
    impressions: number | null;
    spend_cents: number | null;
  }>;
  const dailyStatsMap = new Map<string, DailyStats>();
  for (const row of statsRows) {
    const stats = dailyStatsMap.get(row.date) ?? emptyDaily();
    addSpend(stats, row.date, row.currency || "USD", row.impressions ?? 0, row.spend_cents ?? 0);
    dailyStatsMap.set(row.date, stats);
  }

  const storageEnv = filters.storage_env ? { ...filters.storage_env, DB: db } : undefined;
  const clickPlan =
    storageEnv && hasTieredClickStorage(storageEnv)
      ? await (async () => {
          budget.reserve(1);
          return loadTieredClickPlan(
            storageEnv,
            [programId],
            new Map([[programId, bounds[0]?.bounds ?? null]]),
            {
              from: filters.from,
              to: filters.to,
              preferD1ForUnprunedRaw: isRawOnlyGroupedQuery("date", undefined, filters.tz_offset_minutes),
              allowUnprunedD1PartialRead: true,
            },
          );
        })()
      : undefined;

  const costCurrency = source.currency || "USD";
  const clickWindowCount = clickPlan
    ? [...clickPlan.byProgram.values()].reduce(
        (sum, part) =>
          sum + part.d1Ranges.reduce((s, r) => s + (r.samplesOnly ? 1 : chunkWindows(r.from, r.to).length), 0),
        0,
      )
    : bounds[0]?.bounds
      ? chunkWindows(bounds[0].bounds.from, bounds[0].bounds.to).length
      : 0;
  // Exact grouped cost (preloaded programIds, bounds, costCurrencies) + FX + worst-case historical currency lookup.
  const groupedCalls = clickWindowCount + 1 + 1;
  const fxCalls = maxFxRateD1Calls(dailyStatsMap.size);
  budget.assertAvailable(groupedCalls + fxCalls + 1);

  budget.reserve(fxCalls);
  const fxAbort = new AbortController();
  const [rows, fxRates] = await settleAll([
    getGroupedReport(db, userId, "date", {
      from: filters.from,
      to: filters.to,
      campaign_id: programId,
      tz_offset_minutes: filters.tz_offset_minutes,
      preloaded_program_ids: [programId],
      preloaded_cost_currencies: new Map([[programId, costCurrency]]),
      preloaded_click_bounds: bounds,
      preloaded_click_plan: clickPlan,
      storage_env: filters.storage_env,
      query_budget: budget,
      defer_cross_currency_profit: true,
    }).catch((err) => {
      fxAbort.abort();
      throw err;
    }),
    dailyStatsMap.size > 0
      ? ensureEurUsdRates(db, [...dailyStatsMap.keys()], fetch, Date.now(), fxAbort.signal)
      : Promise.resolve(new Map()),
  ] as const);

  const hasPeriodRevenue = rows.some((row) => Object.keys(row.revenue_by_currency).length > 0);
  if (!hasPeriodRevenue) budget.reserve(1);
  const revenueDates = rows
    .filter((row) => row.key && (costCurrency !== "EUR" || needsEuroFx(row.revenue_by_currency, {})))
    .map((row) => row.key as string);
  const [histCurrencyRow, profitRates] = await settleAll([
    hasPeriodRevenue
      ? Promise.resolve(null)
      : db
          .prepare(
            `SELECT ${effectiveRevenueCurrencySql(filters.tz_offset_minutes, "cv", joinedBrandIdSql())} AS cur,
               COUNT(DISTINCT COALESCE(cv.click_id, cv.id)) AS units
             FROM conversions cv
             JOIN programs p ON p.id = cv.program_id
             LEFT JOIN converted_clicks c ON c.id = cv.click_id
             WHERE cv.program_id = ? AND p.user_id = ? AND ${approvedStatusSql("cv")}
             GROUP BY cur
             ORDER BY units DESC, CASE WHEN cur = 'USD' THEN 0 ELSE 1 END ASC, cur ASC
             LIMIT 1`,
          )
          .bind(programId, userId)
          .first<{ cur: string | null }>(),
    ratesForDates(db, revenueDates, budget, fxRates),
  ] as const);
  const revenueCurrency = hasPeriodRevenue
    ? (rows[0]?.currency || "USD")
    : (histCurrencyRow?.cur || "USD");
  const dayView = (stats: DailyStats | undefined) => spendFromDaily(stats, fxRates);
  const dayProfit = (date: string, revenueBy: Record<string, number>, costCents: number) => {
    const base = computeMetrics({ clicks: 0, lp_clicks: 0, leads: 0, revenue_cents: 0, cost_cents: costCents });
    return withProfit(base, revenueBy, { [costCurrency]: costCents }, costCurrency, {
      revenueByDay: Object.entries(revenueBy).map(([cur, cents]) => ({ date, currency: cur, cents })),
      costByDay: costCents !== 0 ? [{ date, currency: costCurrency, cents: costCents }] : [],
      rates: profitRates.rates,
      stored: profitRates.stored,
    }).profit_by_currency;
  };

  const points: TrendPoint[] = rows
    .filter((row) => row.key)
    .map((row) => {
      const date = row.key as string;
      const dailyStats = dailyStatsMap.get(date);
      const view = dayView(dailyStats);
      const imported_spend_cents = view.imported;
      const click_cost_cents = row.metrics.cost_cents;
      const folded = view.currency === costCurrency ? imported_spend_cents : null;
      const cost_cents = accountingCostCents(click_cost_cents, folded);
      return {
        date,
        clicks: row.metrics.clicks,
        lp_clicks: row.metrics.lp_clicks,
        leads: row.metrics.leads,
        revenue_cents: row.metrics.revenue_cents,
        revenue_by_currency: row.revenue_by_currency,
        // This day only. A neighbouring imported day does not zero this click cost.
        // A different currency is not substituted for the click cost.
        cost_cents,
        events: row.events,
        click_cost_cents,
        imported_spend_cents,
        spend_eur_cents: view.spend.eur_cents,
        spend_usd_cents: view.spend.usd_cents,
        spend_native: view.spend.native,
        spend_rates: view.spend.rates,
        impressions: dailyStats !== undefined ? dailyStats.impressions : null,
        cost_source: imported_spend_cents == null ? "clicks" : "daily_stats",
        profit_by_currency: dayProfit(date, row.revenue_by_currency, cost_cents),
      };
    });

  const seen = new Set(points.map((point) => point.date));
  for (const [date, stats] of dailyStatsMap) {
    if (seen.has(date)) continue;
    const view = dayView(stats);
    const folded = view.currency === costCurrency ? view.imported : null;
    const cost_cents = folded ?? 0;
    points.push({
      date,
      clicks: 0,
      lp_clicks: 0,
      leads: 0,
      revenue_cents: 0,
      revenue_by_currency: {},
      cost_cents,
      events: {},
      click_cost_cents: 0,
      imported_spend_cents: view.imported,
      spend_eur_cents: view.spend.eur_cents,
      spend_usd_cents: view.spend.usd_cents,
      spend_native: view.spend.native,
      spend_rates: view.spend.rates,
      impressions: stats.impressions,
      cost_source: "daily_stats",
      profit_by_currency: dayProfit(date, {}, cost_cents),
    });
  }
  return {
    trends: points.sort((a, b) => a.date.localeCompare(b.date)),
    cost_currency: costCurrency,
    revenue_currency: revenueCurrency,
  };
}

export async function getCampaignTrends(
  db: D1Database,
  programId: string,
  userId: string,
  filters: DailyDateFilters,
): Promise<TrendPoint[]> {
  return (await getCampaignTrendsWithCurrency(db, programId, userId, filters)).trends;
}

/** Hard cap on rows per CSV export; exports are streamed in keyset-paginated pages. */
export const EXPORT_MAX_ROWS = 100_000;
const EXPORT_PAGE_SIZE = 2_000;

export type ExportOptions = { maxRows?: number; pageSize?: number };

type CsvRow = Array<string | number>;

async function ownsProgram(db: D1Database, programId: string, userId: string) {
  const program = await db
    .prepare("SELECT id FROM programs WHERE id = ? AND user_id = ?")
    .bind(programId, userId)
    .first();
  return Boolean(program);
}

/**
 * Pages of `(created_at DESC, id DESC)` rows; each page resumes after the last row of
 * the previous one, so memory stays bounded and no OFFSET scan is needed.
 */
async function* keysetPages<T extends { created_at: number; row_key: string }>(
  fetchPage: (
    after: { created_at: number; row_key: string } | null,
    limit: number,
  ) => Promise<T[]>,
  options: ExportOptions,
): AsyncGenerator<T[]> {
  const maxRows = options.maxRows ?? EXPORT_MAX_ROWS;
  const pageSize = options.pageSize ?? EXPORT_PAGE_SIZE;
  let sent = 0;
  let after: { created_at: number; row_key: string } | null = null;
  while (sent < maxRows) {
    const limit = Math.min(pageSize, maxRows - sent);
    const rows = await fetchPage(after, limit);
    if (rows.length > 0) {
      sent += rows.length;
      yield rows;
    }
    if (rows.length < limit) return;
    const last = rows[rows.length - 1]!;
    after = { created_at: last.created_at, row_key: last.row_key };
  }
}

export async function* exportClickLogCsv(
  db: D1Database,
  programId: string,
  userId: string,
  filters: ReportFilters & { storage_env?: Env },
  options: ExportOptions = {},
): AsyncGenerator<CsvRow[]> {
  if (!(await ownsProgram(db, programId, userId))) return;

  if (filters.storage_env && hasTieredClickStorage(filters.storage_env)) {
    const tiered = await exportTieredClickLogCsvPages(
      { ...filters.storage_env, DB: db },
      programId,
      filters,
      options,
    );
    if (tiered) {
      yield* tiered;
      return;
    }
  }

  const clickTime = clickTimeClause(filters, "c");
  const pages = keysetPages(async (after, limit) => {
    const cursorSql = after ? " AND (c.created_at < ? OR (c.created_at = ? AND c.id < ?))" : "";
    const cursorBinds = after ? [after.created_at, after.created_at, after.row_key] : [];
    const { results } = await db
      .prepare(
        `SELECT
          c.id AS row_key, c.created_at, a.code AS affiliate_code, a.name AS affiliate_name,
          c.ip, c.lander_id, c.offer_id, c.path_id,
          EXISTS(SELECT 1 FROM conversions cv WHERE cv.click_id = c.id) AS converted
         FROM converted_clicks c
         JOIN affiliates a ON a.id = c.affiliate_id
         WHERE c.program_id = ?${clickTime.sql}${cursorSql}
         ORDER BY c.created_at DESC, c.id DESC
         LIMIT ?`,
      )
      .bind(programId, ...clickTime.binds, ...cursorBinds, limit)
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
    return results ?? [];
  }, options);

  for await (const rows of pages) {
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
  }
}

export async function* exportConversionsCsv(
  db: D1Database,
  programId: string,
  userId: string,
  filters: ReportFilters & { tz_offset_minutes?: number },
  options: ExportOptions = {},
): AsyncGenerator<CsvRow[]> {
  if (!(await ownsProgram(db, programId, userId))) return;

  const convTime = conversionTimeClause(filters, "cv");
  const revenueCents = effectiveRevenueCentsSql(filters.tz_offset_minutes);
  const revenueCurrency = effectiveRevenueCurrencySql(filters.tz_offset_minutes);
  const pages = keysetPages(async (after, limit) => {
    const cursorSql = after ? " AND (cv.created_at < ? OR (cv.created_at = ? AND cv.id < ?))" : "";
    const cursorBinds = after ? [after.created_at, after.created_at, after.row_key] : [];
    const { results } = await db
      .prepare(
        `SELECT
          cv.id AS row_key, cv.order_id, cv.click_id, cv.created_at, cv.amount_cents, cv.status,
          cv.status2, cv.event, cv.currency,
          ${revenueCents} AS revenue_cents,
          ${revenueCurrency} AS revenue_currency,
          a.code AS affiliate_code, a.name AS affiliate_name
         FROM conversions cv
         JOIN affiliates a ON a.id = cv.affiliate_id
         WHERE cv.program_id = ?${convTime.sql}${cursorSql}
         ORDER BY cv.created_at DESC, cv.id DESC
         LIMIT ?`,
      )
      .bind(programId, ...convTime.binds, ...cursorBinds, limit)
      .all<{
        row_key: string;
        order_id: string;
        click_id: string | null;
        created_at: number;
        amount_cents: number;
        status: string;
        status2: string | null;
        event: string | null;
        currency: string;
        revenue_cents: number;
        revenue_currency: string;
        affiliate_code: string;
        affiliate_name: string;
      }>();
    return results ?? [];
  }, options);

  for await (const rows of pages) {
    yield rows.map((row) => [
      row.order_id,
      row.click_id ?? "",
      new Date(row.created_at).toISOString(),
      (row.revenue_cents / 100).toFixed(2),
      row.revenue_currency,
      (row.amount_cents / 100).toFixed(2),
      row.currency,
      row.status,
      row.status2 ?? "",
      row.event ?? "",
      row.affiliate_code,
      row.affiliate_name,
    ]);
  }
}
