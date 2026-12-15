/**
 * Workers Analytics Engine (WAE) click ingestion and SQL query adapter.
 *
 * Schema layout per datapoint (20 blobs max, 20 doubles max, 1 index max):
 * - index1: program_id (partitions equitable sampling & speeds per-campaign queries)
 * - blob1:  event_kind ('click' | 'lp' | 'cost_adj')
 * - blob2:  affiliate_id
 * - blob3:  offer_id
 * - blob4:  lander_id
 * - blob5:  path_id
 * - blob6:  traffic_source_id
 * - blob7:  creative_id
 * - blob8:  country
 * - blob9:  device_type
 * - blob10: os
 * - blob11: browser
 * - blob12: sub1
 * - blob13: sub2
 * - blob14: sub3
 * - blob15: sub4
 * - blob16: sub5
 * - blob17: click_id
 * - blob18: packed sub6..sub10 (JSON array of 5 strings, empty string if all empty)
 * - blob19: packed geo/net JSON ({ co, rg, ci, is, lg, cn, rf })
 * - blob20: packed raw JSON ({ ip, ua, ex, cpa })
 *
 * Doubles:
 * - double1: created_at (Unix ms)
 * - double2: click_count (1 for 'click', 0 for 'lp'/'cost_adj')
 * - double3: unique_count (1 if unique click, 0 otherwise)
 * - double4: bot_count (1 if bot click, 0 otherwise)
 * - double5: lp_count (1 for non-bot 'lp' event, 0 otherwise)
 * - double6: cost_cents (non-bot click cost, or signed delta on 'cost_adj')
 * - double7: asn (integer or 0)
 * - double8: billing_count (1 for real non-bot non-sample click, 0 otherwise)
 * - double9: unknown_cost_count (1 for non-bot click with null/negative cost_cents, 0 otherwise)
 * - double10: is_unique_dim (1 if originating click is unique, 0 if repeat; preserved on 'click', 'lp', and 'cost_adj')
 */

import { isSignedClickId } from "./click-token";
import { createLocalWaeDataset, localWaeQuerySql } from "./wae-local";
import type { ClickLogRow, Env } from "../types";

export const DEFAULT_WAE_DATASET = "capve_clicks";
export const DEFAULT_HOT_DAYS = 90;

export type WaeClickRecord = {
  id: string;
  program_id: string;
  affiliate_id: string;
  path_id?: string | null;
  lander_id?: string | null;
  offer_id?: string | null;
  traffic_source_id?: string | null;
  creative_id?: string | null;
  ip?: string | null;
  user_agent?: string | null;
  country?: string | null;
  continent?: string | null;
  region?: string | null;
  city?: string | null;
  device_type?: string | null;
  os?: string | null;
  browser?: string | null;
  isp?: string | null;
  asn?: number | null;
  language?: string | null;
  connection?: string | null;
  referrer_domain?: string | null;
  external_id?: string | null;
  sub1?: string | null;
  sub2?: string | null;
  sub3?: string | null;
  sub4?: string | null;
  sub5?: string | null;
  sub6?: string | null;
  sub7?: string | null;
  sub8?: string | null;
  sub9?: string | null;
  sub10?: string | null;
  cost_cents?: number | null;
  cpa_cost_cents?: number | null;
  is_unique?: boolean;
  is_bot?: boolean;
  created_at: number;
};

export type ClickAggregateBucket = {
  clicks: number;
  unique_clicks: number;
  bots: number;
  lp_clicks: number;
  click_cost_cents: number;
  unknown_costs?: number;
};

export function emptyBucket(): ClickAggregateBucket {
  return { clicks: 0, unique_clicks: 0, bots: 0, lp_clicks: 0, click_cost_cents: 0 };
}

export function addBucket(target: ClickAggregateBucket, delta: Partial<ClickAggregateBucket>): void {
  target.clicks += Number(delta.clicks ?? 0);
  target.unique_clicks += Number(delta.unique_clicks ?? 0);
  target.bots += Number(delta.bots ?? 0);
  target.lp_clicks += Number(delta.lp_clicks ?? 0);
  target.click_cost_cents += Number(delta.click_cost_cents ?? 0);
  const deltaUnknown = Number(delta.unknown_costs ?? 0);
  if (deltaUnknown > 0) {
    target.unknown_costs = (target.unknown_costs ?? 0) + deltaUnknown;
  }
}

/**
 * True only in local dev / Vitest (`LOCAL_WAE_EMULATOR = "true"`) when real Cloudflare
 * WAE SQL credentials (`CF_ANALYTICS_API_TOKEN`) are not configured.
 */
export function useLocalWaeEmulator(env: Env): boolean {
  return env.LOCAL_WAE_EMULATOR === "true" && !env.CF_ANALYTICS_API_TOKEN?.trim();
}

/** True when WAE SQL API (or the local dev/test emulator) can be queried. */
export function isWaeReadReady(env: Env): boolean {
  return Boolean(env.CF_ACCOUNT_ID?.trim() && env.CF_ANALYTICS_API_TOKEN?.trim()) || useLocalWaeEmulator(env);
}

/** Returns the active Analytics Engine dataset binding (or the local emulator in dev/tests). */
export function getWaeDataset(env: Env): AnalyticsEngineDataset | null {
  if (useLocalWaeEmulator(env)) {
    return createLocalWaeDataset(waeDatasetName(env));
  }
  return env.CLICKS_AE ?? null;
}

/** Max WAE `writeDataPoint` calls allowed for a single cost-update invocation (Cloudflare limit is 250). */
export const MAX_WAE_COST_WRITES_PER_INVOCATION = 200;

export function hotRetentionDays(env: Env): number {
  const raw = Number(env.CLICK_HOT_DAYS ?? DEFAULT_HOT_DAYS);
  if (!Number.isFinite(raw) || raw < 1) return DEFAULT_HOT_DAYS;
  return Math.min(90, Math.floor(raw));
}

export function waeDatasetName(env: Env): string {
  const name = (env.CLICKS_AE_DATASET ?? DEFAULT_WAE_DATASET).trim();
  return /^[A-Za-z0-9_]+$/.test(name) ? name : DEFAULT_WAE_DATASET;
}

export function packSubs6To10(c: WaeClickRecord): string {
  const arr = [c.sub6 ?? "", c.sub7 ?? "", c.sub8 ?? "", c.sub9 ?? "", c.sub10 ?? ""];
  return arr.some(Boolean) ? JSON.stringify(arr) : "";
}

export function packGeoNet(c: Pick<WaeClickRecord,
  "continent" | "region" | "city" | "isp" | "language" | "connection" | "referrer_domain"
>): string {
  const obj: Record<string, string> = {};
  if (c.continent) obj.co = c.continent;
  if (c.region) obj.rg = c.region;
  if (c.city) obj.ci = c.city;
  if (c.isp) obj.is = c.isp;
  if (c.language) obj.lg = c.language;
  if (c.connection) obj.cn = c.connection;
  if (c.referrer_domain) obj.rf = c.referrer_domain;
  return Object.keys(obj).length > 0 ? JSON.stringify(obj) : "";
}

function packRawMeta(c: Partial<WaeClickRecord>): string {
  const obj: Record<string, unknown> = {};
  if (c.ip) obj.ip = c.ip;
  if (c.user_agent) obj.ua = c.user_agent.slice(0, 512);
  if (c.external_id) obj.ex = c.external_id;
  if (c.cpa_cost_cents != null) obj.cpa = c.cpa_cost_cents;
  return Object.keys(obj).length > 0 ? JSON.stringify(obj) : "";
}

export function unpackSubs6To10(raw: string | null | undefined): [string, string, string, string, string] {
  if (!raw) return ["", "", "", "", ""];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return [
        String(parsed[0] ?? ""),
        String(parsed[1] ?? ""),
        String(parsed[2] ?? ""),
        String(parsed[3] ?? ""),
        String(parsed[4] ?? ""),
      ];
    }
  } catch {
    // ignore malformed packed string
  }
  return ["", "", "", "", ""];
}

export function unpackGeoNet(raw: string | null | undefined): {
  continent: string | null;
  region: string | null;
  city: string | null;
  isp: string | null;
  language: string | null;
  connection: string | null;
  referrer_domain: string | null;
} {
  if (!raw) {
    return { continent: null, region: null, city: null, isp: null, language: null, connection: null, referrer_domain: null };
  }
  try {
    const o = JSON.parse(raw) as Record<string, string | undefined>;
    return {
      continent: o.co ?? null,
      region: o.rg ?? null,
      city: o.ci ?? null,
      isp: o.is ?? null,
      language: o.lg ?? null,
      connection: o.cn ?? null,
      referrer_domain: o.rf ?? null,
    };
  } catch {
    return { continent: null, region: null, city: null, isp: null, language: null, connection: null, referrer_domain: null };
  }
}

export function unpackRawMeta(raw: string | null | undefined): {
  scopedDevice?: boolean;
  ip: string | null;
  user_agent: string | null;
  external_id: string | null;
  cpa_cost_cents: number | null;
} {
  if (!raw) return { ip: null, user_agent: null, external_id: null, cpa_cost_cents: null };
  try {
    const o = JSON.parse(raw) as { ip?: string; ua?: string; ex?: string; cpa?: number };
    return {
      scopedDevice: Object.hasOwn(o, "ip") || Object.hasOwn(o, "ua"),
      ip: o.ip ?? null,
      user_agent: o.ua ?? null,
      external_id: o.ex ?? null,
      cpa_cost_cents: typeof o.cpa === "number" ? o.cpa : null,
    };
  } catch {
    return { ip: null, user_agent: null, external_id: null, cpa_cost_cents: null };
  }
}

/** Fire-and-forget click write to Workers Analytics Engine (0ms blocking, zero D1 writes). */
export function writeClickDataPoint(ae: AnalyticsEngineDataset, click: WaeClickRecord): void {
  const isBot = click.is_bot ? 1 : 0;
  const isUnique = click.is_unique === false ? 0 : 1;
  const isSample = click.id.startsWith("clk_test_") || click.user_agent === "Capve Funnel Test";
  const billingCount = isBot === 0 && !isSample ? 1 : 0;
  const costKnown =
    typeof click.cost_cents === "number" && Number.isFinite(click.cost_cents) && click.cost_cents >= 0;
  const costCents = isBot === 0 && costKnown ? click.cost_cents! : 0;
  const unknownCostCount = isBot === 0 && !costKnown ? 1 : 0;

  ae.writeDataPoint({
    indexes: [click.program_id],
    blobs: [
      "click",
      click.affiliate_id,
      click.offer_id ?? "",
      click.lander_id ?? "",
      click.path_id ?? "",
      click.traffic_source_id ?? "",
      click.creative_id ?? "",
      click.country ?? "",
      click.device_type ?? "",
      click.os ?? "",
      click.browser ?? "",
      click.sub1 ?? "",
      click.sub2 ?? "",
      click.sub3 ?? "",
      click.sub4 ?? "",
      click.sub5 ?? "",
      click.id,
      packSubs6To10(click),
      packGeoNet(click),
      packRawMeta(click),
    ],
    doubles: [
      click.created_at,
      1, // click_count
      isUnique,
      isBot,
      0, // lp_count
      costCents,
      click.asn ?? 0,
      billingCount,
      unknownCostCount,
      isUnique, // double10: is_unique_dim (preserved for grouping non-click events)
    ],
  });
}

/** Fire-and-forget LP click event to Workers Analytics Engine (append-only, zero D1 writes). */
export function writeLpClickDataPoint(
  ae: AnalyticsEngineDataset,
  lp: {
    click_id: string;
    ip?: string | null;
    user_agent?: string | null;
    external_id?: string | null;
    program_id: string;
    affiliate_id: string;
    offer_id?: string | null;
    lander_id?: string | null;
    path_id?: string | null;
    traffic_source_id?: string | null;
    creative_id?: string | null;
    country?: string | null;
    continent?: string | null;
    region?: string | null;
    city?: string | null;
    isp?: string | null;
    language?: string | null;
    connection?: string | null;
    referrer_domain?: string | null;
    packed_geo?: string | null;
    device_type?: string | null;
    os?: string | null;
    browser?: string | null;
    sub1?: string | null;
    sub2?: string | null;
    sub3?: string | null;
    sub4?: string | null;
    sub5?: string | null;
    sub6?: string | null;
    sub7?: string | null;
    sub8?: string | null;
    sub9?: string | null;
    sub10?: string | null;
    asn?: number | null;
    is_bot?: boolean;
    is_unique?: boolean;
    created_at: number;
  },
): void {
  const isBot = lp.is_bot ? 1 : 0;
  const isUniqueDim = lp.is_unique === false ? 0 : 1;
  const packedGeo = lp.packed_geo ?? packGeoNet(lp);
  const asn = typeof lp.asn === "number" && Number.isFinite(lp.asn) && lp.asn > 0 ? Math.trunc(lp.asn) : 0;
  ae.writeDataPoint({
    indexes: [lp.program_id],
    blobs: [
      "lp",
      lp.affiliate_id,
      lp.offer_id ?? "",
      lp.lander_id ?? "",
      lp.path_id ?? "",
      lp.traffic_source_id ?? "",
      lp.creative_id ?? "",
      lp.country ?? "",
      lp.device_type ?? "",
      lp.os ?? "",
      lp.browser ?? "",
      lp.sub1 ?? "",
      lp.sub2 ?? "",
      lp.sub3 ?? "",
      lp.sub4 ?? "",
      lp.sub5 ?? "",
      lp.click_id,
      packSubs6To10({ ...lp, id: lp.click_id }),
      packedGeo,
      packRawMeta(lp),
    ],
    doubles: [
      lp.created_at,
      0, // click_count
      0, // unique_count
      0, // bot_count
      isBot === 0 ? 1 : 0, // lp_count
      0, // cost_cents
      asn, // double7: asn
      0, // billing_count
      0, // unknown_cost_count
      isUniqueDim, // double10: is_unique_dim
    ],
  });
}

/** Append-only cost adjustment datapoint for retroactive cost updates in WAE mode. */
export type WaeCostAdjustmentGroup = {
  hour_mid_ms: number;
  affiliate_id: string;
  offer_id: string;
  lander_id: string;
  path_id: string;
  traffic_source_id: string;
  creative_id: string;
  country: string;
  device_type: string;
  os: string;
  browser: string;
  sub1: string;
  sub2: string;
  sub3: string;
  sub4: string;
  sub5: string;
  packed_subs: string;
  packed_geo: string;
  asn: number;
  external_id?: string;
  ip?: string | null;
  user_agent?: string | null;
  is_unique: boolean;
  humans: number;
  existing_cost: number;
  adjusted: boolean;
  original_unknown: number;
  unknown_costs: number;
};

/**
 * Append-only cost adjustment datapoint for retroactive cost updates in WAE mode.
 * Carries the full click grouping dimensions so grouped reports (by date, country, sub1..10,
 * offer, device, external_id, etc.) reflect the exact adjusted spend rather than leaking into a null group.
 */
export function writeCostAdjustmentDataPoint(ae: AnalyticsEngineDataset, adj: CostAdjustment): void {
  ae.writeDataPoint(costAdjustmentPoint(adj));
}

type CostAdjustment = {
  batch_id?: string;
  program_id: string;
  delta_cost_cents: number;
  created_at: number;
  resolved_unknown_costs?: number;
  affiliate_id?: string | null;
  offer_id?: string | null;
  lander_id?: string | null;
  path_id?: string | null;
  traffic_source_id?: string | null;
  creative_id?: string | null;
  country?: string | null;
  device_type?: string | null;
  os?: string | null;
  browser?: string | null;
  sub1?: string | null;
  sub2?: string | null;
  sub3?: string | null;
  sub4?: string | null;
  sub5?: string | null;
  sub6?: string | null;
  sub7?: string | null;
  sub8?: string | null;
  sub9?: string | null;
  sub10?: string | null;
  packed_subs?: string | null;
  packed_geo?: string | null;
  asn?: number | null;
  external_id?: string | null;
  ip?: string | null;
  user_agent?: string | null;
  is_unique?: boolean;
};

function costAdjustmentPoint(adj: CostAdjustment) {
  const isUniqueDim = adj.is_unique === false ? 0 : 1;
  const asn = typeof adj.asn === "number" && Number.isFinite(adj.asn) && adj.asn > 0 ? Math.trunc(adj.asn) : 0;
  return {
    indexes: [adj.program_id],
    blobs: [
      "cost_adj",
      adj.affiliate_id ?? "",
      adj.offer_id ?? "",
      adj.lander_id ?? "",
      adj.path_id ?? "",
      adj.traffic_source_id ?? "",
      adj.creative_id ?? "",
      adj.country ?? "",
      adj.device_type ?? "",
      adj.os ?? "",
      adj.browser ?? "",
      adj.sub1 ?? "",
      adj.sub2 ?? "",
      adj.sub3 ?? "",
      adj.sub4 ?? "",
      adj.sub5 ?? "",
      adj.batch_id ?? "",
      adj.packed_subs ?? packSubs6To10({ ...adj, id: "cost_adj", affiliate_id: "" }),
      adj.packed_geo ?? "",
      // Explicit nulls distinguish new metadata-free groups from legacy, wider adjustments.
      adj.ip !== undefined || adj.user_agent !== undefined
        ? JSON.stringify({ ip: adj.ip ?? null, ua: adj.user_agent ?? null, ex: adj.external_id ?? null })
        : adj.external_id != null ? JSON.stringify({ ex: adj.external_id }) : "",
    ],
    doubles: [
      adj.created_at,
      0,
      0,
      0,
      0,
      adj.delta_cost_cents,
      asn,
      0,
      -(adj.resolved_unknown_costs ?? 0),
      isUniqueDim, // double10: is_unique_dim
    ],
  };
}

// Managed adjustments have a stable blob17 and a durable D1 payload. Ignore their
// sampled WAE mirrors for replacement and archive calculations, retaining legacy deltas.
const EXCLUDE_MANAGED_COSTS = "(blob1 != 'cost_adj' OR blob17 = '')";

// Split only at UTC hour boundaries so a group and its adjustment always
// belong to the same slice. Small ranges still take a single SQL query.
class SplitCostRange extends Error {}

export async function* costSlices<T>(
  from: number, to: number, read: (from: number, to: number) => Promise<T>,
): AsyncGenerator<{ from: number; to: number; value: T }> {
  try {
    const value = await read(from, to);
    yield { from, to, value };
  } catch (error) {
    const first = Math.floor(from / 3_600_000);
    const last = Math.floor(to / 3_600_000);
    if (!(error instanceof SplitCostRange) || first === last) throw error;
    const mid = Math.ceil((first + last) / 2) * 3_600_000;
    yield* costSlices(from, mid - 1, read);
    yield* costSlices(mid, to, read);
  }
}

async function ledgerCosts(env: Env, programId: string, from: number, to: number, filters: { dim: string; value: string }[] = []) {
  const groups = new Map<string, Record<string, unknown> & { cost_cents: number; unknown_costs: number }>();
  let anchor = from;
  let metadata = "";
  for (;;) {
    const page = await env.DB.prepare(
      `SELECT anchor, metadata, cents, resolved FROM wae_cost_ledger
       WHERE program_id = ? AND anchor BETWEEN ? AND ? AND (anchor, metadata) > (?, ?)
         AND NOT EXISTS (SELECT 1 FROM json_each(?) f
           WHERE json_extract(metadata, '$.' || json_extract(f.value, '$.dim')) != json_extract(f.value, '$.value'))
       ORDER BY anchor, metadata LIMIT 500`,
    ).bind(programId, anchor, to, anchor, metadata, JSON.stringify(filters))
      .all<{ anchor: number; metadata: string; cents: number; resolved: number }>();
    for (const row of page.results) {
      anchor = row.anchor;
      metadata = row.metadata;
      const adj: CostAdjustment = { ...JSON.parse(metadata), program_id: programId, created_at: anchor,
        delta_cost_cents: row.cents, resolved_unknown_costs: row.resolved };
      const { blobs } = costAdjustmentPoint(adj);
      const hour = Math.floor(adj.created_at / 3_600_000);
      const key = JSON.stringify([hour, adj.is_unique !== false, adj.asn ?? 0, blobs]);
      const group = groups.get(key);
      if (group) {
        group.cost_cents += adj.delta_cost_cents;
        group.unknown_costs -= adj.resolved_unknown_costs ?? 0;
        continue;
      }
      groups.set(key, {
        ...Object.fromEntries(blobs.map((value, i) => [`blob${i + 1}`, value])),
        hour_mid_ms: hour * 3_600_000 + 1_800_000,
        event_kind: "cost_adj", is_unique_dim: adj.is_unique === false ? 0 : 1,
        asn: adj.asn ?? 0, cost_cents: adj.delta_cost_cents,
        unknown_costs: -(adj.resolved_unknown_costs ?? 0),
      });
    }
    if (groups.size >= 2000 && Math.floor(from / 3_600_000) !== Math.floor(to / 3_600_000)) {
      throw new SplitCostRange();
    }
    if (page.results.length < 500) return Array.from(groups.values());
  }
}

/**
 * Queries matching WAE human click groups (grouped by UTC hour + click dimensions) over
 * `[fromMs, toMs]` so retroactive cost updates distribute deltas across the exact time and
 * dimension buckets of the matching clicks.
 */
export async function queryWaeCostGroupsForAdjustment(
  env: Env,
  programId: string,
  fromMs: number,
  toMs: number,
  filters: Array<{ dim: string; value: string }>,
  published?: Awaited<ReturnType<typeof ledgerCosts>>,
): Promise<WaeCostAdjustmentGroup[]> {
  if (!isWaeReadReady(env) || toMs < fromMs) return [];
  const dataset = waeDatasetName(env);
  const floorFrom = Math.floor(fromMs);
  const floorTo = Math.floor(toMs);
  // Keep the original hourly grouping and credit only deltas anchored in range.
  const hourStartMs = Math.floor(floorFrom / 3_600_000) * 3_600_000;
  const hourEndMs = (Math.floor(floorTo / 3_600_000) + 1) * 3_600_000 - 1;

  const conds = [
    `index1 = ${sqlLiteral(programId)}`,
    EXCLUDE_MANAGED_COSTS,
    `double1 >= ${hourStartMs}`,
    `double1 <= ${hourEndMs}`,
  ];
  const packedSubFilters: Array<{ idx: number; value: string }> = [];
  const externalIdFilters: string[] = [];

  for (const f of filters) {
    if (DIRECT_BLOB_DIM[f.dim]) {
      conds.push(`${DIRECT_BLOB_DIM[f.dim]} = ${sqlLiteral(f.value)}`);
    } else if (f.dim in PACKED_SUB_INDEX) {
      packedSubFilters.push({ idx: PACKED_SUB_INDEX[f.dim], value: f.value });
    } else if (f.dim === "external_id") {
      externalIdFilters.push(f.value);
    } else {
      return [];
    }
  }

  const targetExternalId = externalIdFilters.length > 0 ? externalIdFilters[0]! : null;
  if (targetExternalId !== null && externalIdFilters.some((v) => v !== targetExternalId)) {
    return [];
  }

  const inRangeCond = `double1 >= ${floorFrom} AND double1 <= ${floorTo}`;
  const dimensions = `hour_mid_ms, is_unique_dim, asn, blob2, blob3, blob4, blob5, blob6, blob7, blob8,
              blob9, blob10, blob11, blob12, blob13, blob14, blob15, blob16, blob18, blob19, blob20, event_kind`;
  const rows: Record<string, unknown>[] = [];
  const pageSize = 2000;
  let seek = "";
  for (;;) {
    const page = await queryWaeSql<Record<string, unknown>>(env,
      `SELECT intDiv(double1, 3600000) * 3600000 + 1800000 AS hour_mid_ms,
            if(double10 > 0 OR double3 > 0, 1, 0) AS is_unique_dim, double7 AS asn,
            blob2, blob3, blob4, blob5, blob6, blob7, blob8, blob9, blob10, blob11,
            blob12, blob13, blob14, blob15, blob16, blob18, blob19, blob20, blob1 AS event_kind,
            SUM(if(${inRangeCond}, double2 * _sample_interval, 0)) AS in_range_clicks,
            SUM(if(${inRangeCond}, double4 * _sample_interval, 0)) AS in_range_bots,
            SUM(if(${inRangeCond}, double6 * _sample_interval, 0)) AS in_range_cost_cents,
            SUM(if(${inRangeCond}, double9 * _sample_interval, 0)) AS in_range_unknown_costs,
            MIN(if(blob1 = 'click' AND ${inRangeCond}, double1, 9007199254740991)) AS min_click_ms
     FROM ${dataset}
     WHERE ${conds.join(" AND ")} AND blob1 IN ('click', 'cost_adj')${seek}
     GROUP BY ${dimensions} ORDER BY ${dimensions}
     LIMIT ${pageSize}`);
    rows.push(...page);
    if (page.length < pageSize) break;
    if (hourEndMs - hourStartMs >= 3_600_000) throw new SplitCostRange();
    // In a dense hour, seek by all grouped columns. Inserts ahead of the
    // cursor cannot shift the page and charge the previous group again.
    const last = page.at(-1)!;
    let tail = "";
    for (const name of dimensions.split(/,\s*/).slice(1).reverse()) {
      const column = name === "is_unique_dim" ? "if(double10 > 0 OR double3 > 0, 1, 0)"
        : name === "asn" ? "double7" : name === "event_kind" ? "blob1" : name;
      const value = name === "is_unique_dim" || name === "asn"
        ? String(Number(last[name] ?? 0)) : sqlLiteral(String(last[name] ?? ""));
      tail = tail ? `(${column} > ${value} OR (${column} = ${value} AND ${tail}))` : `${column} > ${value}`;
    }
    if (seek === " AND " + tail) throw new Error("Spend group cursor did not advance");
    seek = " AND " + tail;
  }

  const ledger = (published ?? await ledgerCosts(env, programId, floorFrom, floorTo, filters)).filter(row =>
    filters.every(f => !DIRECT_BLOB_DIM[f.dim] || row[DIRECT_BLOB_DIM[f.dim]!] === f.value));
  for (const row of ledger) rows.push(row);
  // Older adjustments covered either a whole base group or one external ID.
  // Split those amounts among the narrower IP/agent groups just once.
  const legacy = new Map<string, { cost: number; unknown: number }>();
  function totals(key: string) {
    let value = legacy.get(key);
    if (!value) {
      value = { cost: 0, unknown: 0 };
      legacy.set(key, value);
    }
    return value;
  }
  const merged = new Map<
    string,
    {
      baseKey: string;
      target_ms: number;
      affiliate_id: string;
      offer_id: string;
      lander_id: string;
      path_id: string;
      traffic_source_id: string;
      creative_id: string;
      country: string;
      device_type: string;
      os: string;
      browser: string;
      sub1: string;
      sub2: string;
      sub3: string;
      sub4: string;
      sub5: string;
      packed_subs: string;
      packed_geo: string;
      asn: number;
      external_id: string;
      ip: string | null;
      user_agent: string | null;
      is_unique: boolean;
      in_range_clicks: number;
      in_range_bots: number;
      in_range_click_cost: number;
      in_range_click_unknown: number;
      adjusted: boolean;
      hour_adj_cost: number;
      hour_adj_unknown: number;
    }
  >();

  for (const r of rows) {
    const packedSubs = String(r.blob18 ?? "");
    if (packedSubFilters.length > 0) {
      const subs = unpackSubs6To10(packedSubs);
      if (!packedSubFilters.every((pf) => subs[pf.idx] === pf.value)) continue;
    }
    const rawHourMid = Math.round(Number(r.hour_mid_ms ?? Math.floor((floorFrom + floorTo) / 2)));
    const rawMinClick = Number(r.min_click_ms ?? 9007199254740991);
    const hasMinClick = Number.isFinite(rawMinClick) && rawMinClick < 9007199254740990;
    const anchorMs = hasMinClick
      ? Math.min(floorTo, Math.max(floorFrom, Math.round(rawMinClick)))
      : Math.min(floorTo, Math.max(floorFrom, rawHourMid));
    const isUnique = r.is_unique_dim == null ? true : Number(r.is_unique_dim) > 0;
    const rawAsn = Number(r.asn ?? r.double7 ?? 0);
    const asn = Number.isFinite(rawAsn) && rawAsn > 0 ? Math.trunc(rawAsn) : 0;
    const fields = {
      created_at: rawHourMid,
      affiliate_id: String(r.blob2 ?? ""),
      offer_id: String(r.blob3 ?? ""),
      lander_id: String(r.blob4 ?? ""),
      path_id: String(r.blob5 ?? ""),
      traffic_source_id: String(r.blob6 ?? ""),
      creative_id: String(r.blob7 ?? ""),
      country: String(r.blob8 ?? ""),
      device_type: String(r.blob9 ?? ""),
      os: String(r.blob10 ?? ""),
      browser: String(r.blob11 ?? ""),
      sub1: String(r.blob12 ?? ""),
      sub2: String(r.blob13 ?? ""),
      sub3: String(r.blob14 ?? ""),
      sub4: String(r.blob15 ?? ""),
      sub5: String(r.blob16 ?? ""),
      packed_subs: packedSubs,
      packed_geo: String(r.blob19 ?? ""),
      asn,
      is_unique: isUnique,
    };
    const baseKey = clickCostGroupKey(fields);
    const eventKind = String(r.event_kind ?? "");
    const inRangeClicks = Number(r.in_range_clicks ?? r.clicks ?? 0);
    const inRangeBots = Number(r.in_range_bots ?? r.bots ?? 0);
    const inRangeCost = Number(r.in_range_cost_cents ?? r.cost_cents ?? 0);
    const inRangeUnknown = Number(r.in_range_unknown_costs ?? r.unknown_costs ?? 0);
    const hourClicks = Number(r.hour_clicks ?? inRangeClicks);
    const hourBots = Number(r.hour_bots ?? inRangeBots);
    const isCostAdj = eventKind === "cost_adj" || (eventKind === "" && hourClicks === 0 && hourBots === 0);

    const rawMeta = String(r.blob20 ?? "");
    const meta = unpackRawMeta(rawMeta);
    const ex = meta.external_id ?? "";
    const exKey = JSON.stringify([baseKey, ex]);
    if (isCostAdj && !meta.scopedDevice) {
      const prior = totals(rawMeta ? exKey : baseKey);
      prior.cost += inRangeCost;
      prior.unknown += inRangeUnknown;
      continue;
    }
    const key = clickCostMetadataKey(baseKey, meta);
    const prev = merged.get(key);
    const clickCost = isCostAdj ? 0 : inRangeCost;
    const clickUnknown = isCostAdj ? 0 : inRangeUnknown;
    const adjCost = isCostAdj ? inRangeCost : 0;
    const adjUnknown = isCostAdj ? inRangeUnknown : 0;
    if (prev) {
      if (hasMinClick && anchorMs < prev.target_ms) prev.target_ms = anchorMs;
      prev.in_range_clicks += inRangeClicks;
      prev.in_range_bots += inRangeBots;
      prev.in_range_click_cost += clickCost;
      prev.in_range_click_unknown += clickUnknown;
      prev.adjusted ||= isCostAdj;
      prev.hour_adj_cost += adjCost;
      prev.hour_adj_unknown += adjUnknown;
    } else {
      merged.set(key, {
        baseKey,
        target_ms: anchorMs,
        affiliate_id: fields.affiliate_id,
        offer_id: fields.offer_id,
        lander_id: fields.lander_id,
        path_id: fields.path_id,
        traffic_source_id: fields.traffic_source_id,
        creative_id: fields.creative_id,
        country: fields.country,
        device_type: fields.device_type,
        os: fields.os,
        browser: fields.browser,
        sub1: fields.sub1,
        sub2: fields.sub2,
        sub3: fields.sub3,
        sub4: fields.sub4,
        sub5: fields.sub5,
        packed_subs: fields.packed_subs,
        packed_geo: fields.packed_geo,
        asn: fields.asn,
        external_id: ex, ip: meta.ip, user_agent: meta.user_agent,
        is_unique: isUnique,
        in_range_clicks: inRangeClicks,
        in_range_bots: inRangeBots,
        in_range_click_cost: clickCost,
        in_range_click_unknown: clickUnknown,
        adjusted: isCostAdj,
        hour_adj_cost: adjCost,
        hour_adj_unknown: adjUnknown,
      });
    }
  }

  // Resolve narrow adjustments first. A sampled-out resolution in one
  // cohort cannot cancel another cohort's unknown weight.
  const groups = [...merged.values()].map(g => {
    const humans = Math.max(0, Math.round(g.in_range_clicks) - Math.round(g.in_range_bots));
    return { g, humans, unknown: Math.min(humans, Math.max(0, g.in_range_click_unknown + g.hour_adj_unknown)),
      cost: g.in_range_click_cost + g.hour_adj_cost };
  });
  for (const external of [true, false]) {
    if (!legacy.size) break;
    const scopes = new Map<string, typeof groups>();
    for (const group of groups) {
      const { baseKey, external_id } = group.g;
      const key = external ? JSON.stringify([baseKey, external_id]) : baseKey;
      if (!legacy.has(key)) continue;
      const cohort = scopes.get(key) ?? [];
      cohort.push(group);
      scopes.set(key, cohort);
    }
    for (const [key, cohort] of scopes) {
      const prior = legacy.get(key)!;
      let resolutions = Math.max(0, -prior.unknown);
      let known = 0;
      for (const group of cohort) {
        group.g.adjusted = true;
        const resolved = Math.min(group.unknown, resolutions);
        group.unknown -= resolved;
        resolutions -= resolved;
        known += group.humans - group.unknown;
      }
      if (known) for (const group of cohort) group.cost += prior.cost * (group.humans - group.unknown) / known;
    }
  }
  const out: WaeCostAdjustmentGroup[] = [];
  for (const { g, humans, unknown: unknownCosts, cost: existingCost } of groups) {
    if (humans <= 0 || (targetExternalId !== null && g.external_id !== targetExternalId)) continue;
    out.push({
      hour_mid_ms: g.target_ms,
      affiliate_id: g.affiliate_id,
      offer_id: g.offer_id,
      lander_id: g.lander_id,
      path_id: g.path_id,
      traffic_source_id: g.traffic_source_id,
      creative_id: g.creative_id,
      country: g.country,
      device_type: g.device_type,
      os: g.os,
      browser: g.browser,
      sub1: g.sub1,
      sub2: g.sub2,
      sub3: g.sub3,
      sub4: g.sub4,
      sub5: g.sub5,
      packed_subs: g.packed_subs,
      packed_geo: g.packed_geo,
      asn: g.asn,
      external_id: g.external_id, ip: g.ip, user_agent: g.user_agent,
      is_unique: g.is_unique,
      humans,
      existing_cost: existingCost,
      adjusted: g.adjusted,
      original_unknown: g.in_range_click_unknown,
      unknown_costs: Math.max(0, Math.round(unknownCosts)),
    });
  }
  return out;
}

/** Stable composite group key shared by cost-adjustment reconciliation and raw NDJSON export. */
export function clickCostGroupKey(input: {
  created_at: number;
  affiliate_id?: string | null;
  offer_id?: string | null;
  lander_id?: string | null;
  path_id?: string | null;
  traffic_source_id?: string | null;
  creative_id?: string | null;
  country?: string | null;
  device_type?: string | null;
  os?: string | null;
  browser?: string | null;
  sub1?: string | null;
  sub2?: string | null;
  sub3?: string | null;
  sub4?: string | null;
  sub5?: string | null;
  packed_subs?: string | null;
  packed_geo?: string | null;
  asn?: number | null;
  is_unique?: boolean;
}): string {
  const hourBucket = Math.floor(input.created_at / 3_600_000);
  const asn =
    typeof input.asn === "number" && Number.isFinite(input.asn) && input.asn > 0
      ? Math.trunc(input.asn)
      : 0;
  return JSON.stringify([
    hourBucket,
    input.affiliate_id ?? "",
    input.offer_id ?? "",
    input.lander_id ?? "",
    input.path_id ?? "",
    input.traffic_source_id ?? "",
    input.creative_id ?? "",
    input.country ?? "",
    input.device_type ?? "",
    input.os ?? "",
    input.browser ?? "",
    input.sub1 ?? "",
    input.sub2 ?? "",
    input.sub3 ?? "",
    input.sub4 ?? "",
    input.sub5 ?? "",
    input.packed_subs ?? "",
    input.packed_geo ?? "",
    asn,
    input.is_unique === false ? "0" : "1",
  ]);
}

export function clickCostMetadataKey(baseKey: string, meta: {
  external_id?: string | null; ip?: string | null; user_agent?: string | null;
}) {
  return JSON.stringify([baseKey, meta.ip ?? null, meta.user_agent ?? null, meta.external_id ?? ""]);
}

/** Only adjusted cohorts override individual raw click prices during export. */
export async function queryWaeReconciledCostPerClick(
  env: Env,
  programId: string,
  startMs: number,
  endMs: number,
): Promise<{
  byGroup: Map<string, number>;
  resolvedUnknown: Map<string, number>;
} | null> {
  if (!isWaeReadReady(env) || endMs <= startMs) return null;
  const dataset = waeDatasetName(env);
  const ledger = await ledgerCosts(env, programId, startMs, endMs - 1);
  const check = await queryWaeSql<Record<string, unknown>>(
    env,
    `SELECT SUM(double6 * _sample_interval) AS adj_total,
            COUNT() AS adj_rows
     FROM ${dataset}
     WHERE index1 = ${sqlLiteral(programId)}
       AND blob1 = 'cost_adj' AND blob17 = ''
       AND double1 >= ${Math.floor(startMs)} AND double1 < ${Math.floor(endMs)}`,
  );
  const adjRows = Number(check[0]?.adj_rows ?? 0);
  if (adjRows <= 0 && !ledger.length) return null;

  const groups = await queryWaeCostGroupsForAdjustment(env, programId, startMs, endMs - 1, [], ledger);
  const byGroup = new Map<string, number>();
  const resolvedUnknown = new Map<string, number>();
  for (const g of groups) {
    if (!g.adjusted) continue;
    const k = clickCostMetadataKey(clickCostGroupKey({ ...g, created_at: g.hour_mid_ms }), g);
    const known = g.humans - g.unknown_costs;
    resolvedUnknown.set(k, Math.max(0, g.original_unknown - g.unknown_costs));
    if (known > 0) byGroup.set(k, g.existing_cost / known);
  }
  return {
    byGroup,
    resolvedUnknown,
  };
}

/**
 * Queries WAE human click cohort metrics (clicks, cost_cents, unknown_costs) grouped by a
 * bidding dimension (`sub1..sub10`, `country`, etc.) over `[fromMs, toMs)`.
 */
export async function queryWaeBiddingCohort(
  env: Env,
  programId: string,
  dimension: string,
  fromMs: number,
  toMs: number,
): Promise<Map<string, { clicks: number; cost_cents: number; unknown_costs: number }>> {
  const out = new Map<string, { clicks: number; cost_cents: number; unknown_costs: number }>();
  if (!isWaeReadReady(env) || toMs <= fromMs) return out;
  const spec = waeDimSpec(dimension, programId, 0);
  if (!spec) return out;
  const dataset = waeDatasetName(env);
  const rows = await queryWaeSql<Record<string, unknown>>(
    env,
    `SELECT ${spec.expr} AS k,
            SUM(if(double4 = 0, double2 * _sample_interval, 0)) AS human_clicks,
            SUM(double6 * _sample_interval) AS cost_cents,
            SUM(double9 * _sample_interval) AS unknown_costs
     FROM ${dataset}
     WHERE index1 = ${sqlLiteral(programId)}
       AND double1 >= ${Math.floor(fromMs)} AND double1 < ${Math.floor(toMs)}
     GROUP BY k`,
  );
  for (const r of rows) {
    const raw = r.k == null ? "" : String(r.k);
    const decoded = spec.decode(raw)?.trim() ?? "";
    if (!decoded) continue;
    const clicks = Math.round(Number(r.human_clicks ?? 0));
    const costCents = Number(r.cost_cents ?? 0);
    const unknownCosts = Math.max(0, Math.round(Number(r.unknown_costs ?? 0)));
    if (clicks <= 0 && costCents === 0) continue;
    const prev = out.get(decoded) ?? { clicks: 0, cost_cents: 0, unknown_costs: 0 };
    prev.clicks += clicks;
    prev.cost_cents += costCents;
    prev.unknown_costs += unknownCosts;
    out.set(decoded, prev);
  }
  return out;
}

/**
 * Queries WAE human click count and existing click cost for a campaign over `[fromMs, toMs]`
 * matching an arbitrary conjunction of cost-update filters (including multi-filter Adcash /
 * PropellerAds campaign+zone syncs and packed `sub6..sub10` tokens).
 */
export async function queryWaeFilteredClickCost(
  env: Env,
  programId: string,
  fromMs: number,
  toMs: number,
  filters: Array<{ dim: string; value: string }>,
): Promise<{ humans: number; existingCost: number }> {
  if (!isWaeReadReady(env) || toMs < fromMs) return { humans: 0, existingCost: 0 };
  const dataset = waeDatasetName(env);
  const conds = [
    `index1 = ${sqlLiteral(programId)}`,
    `double1 >= ${Math.floor(fromMs)}`,
    `double1 <= ${Math.floor(toMs)}`,
  ];
  const packedSubFilters: Array<{ idx: number; value: string }> = [];
  const externalIdFilters: string[] = [];

  for (const f of filters) {
    if (DIRECT_BLOB_DIM[f.dim]) {
      conds.push(`${DIRECT_BLOB_DIM[f.dim]} = ${sqlLiteral(f.value)}`);
    } else if (f.dim in PACKED_SUB_INDEX) {
      packedSubFilters.push({ idx: PACKED_SUB_INDEX[f.dim], value: f.value });
    } else if (f.dim === "external_id") {
      externalIdFilters.push(f.value);
    } else {
      // Unsupported filter dimension on WAE schema.
      return { humans: 0, existingCost: 0 };
    }
  }

  if (packedSubFilters.length === 0 && externalIdFilters.length === 0) {
    const rows = await queryWaeSql<Record<string, unknown>>(
      env,
      `SELECT SUM(double2 * _sample_interval) AS clicks,
              SUM(double4 * _sample_interval) AS bots,
              SUM(double6 * _sample_interval) AS cost_cents
       FROM ${dataset}
       WHERE ${conds.join(" AND ")}`,
    );
    const r = rows[0];
    if (!r) return { humans: 0, existingCost: 0 };
    const clicks = Math.round(Number(r.clicks ?? 0));
    const bots = Math.round(Number(r.bots ?? 0));
    return { humans: Math.max(0, clicks - bots), existingCost: Number(r.cost_cents ?? 0) };
  }

  const groupCols = [
    ...(packedSubFilters.length > 0 ? ["blob18"] : []),
    ...(externalIdFilters.length > 0 ? ["blob20"] : []),
  ].join(", ");
  const rows = await queryWaeSql<Record<string, unknown>>(
    env,
    `SELECT ${groupCols},
            SUM(double2 * _sample_interval) AS clicks,
            SUM(double4 * _sample_interval) AS bots,
            SUM(double6 * _sample_interval) AS cost_cents
     FROM ${dataset}
     WHERE ${conds.join(" AND ")}
     GROUP BY ${groupCols}`,
  );
  let clicks = 0;
  let bots = 0;
  let cost = 0;
  for (const r of rows) {
    if (packedSubFilters.length > 0) {
      const subs = unpackSubs6To10(String(r.blob18 ?? ""));
      if (!packedSubFilters.every((pf) => subs[pf.idx] === pf.value)) continue;
    }
    if (externalIdFilters.length > 0) {
      const ex = unpackRawMeta(String(r.blob20 ?? "")).external_id ?? "";
      if (!externalIdFilters.every((val) => ex === val)) continue;
    }
    clicks += Math.round(Number(r.clicks ?? 0));
    bots += Math.round(Number(r.bots ?? 0));
    cost += Number(r.cost_cents ?? 0);
  }
  return { humans: Math.max(0, clicks - bots), existingCost: cost };
}

function sqlLiteral(value: string): string {
  return `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

/** Executes a read-only SQL query against Cloudflare Workers Analytics Engine SQL API. */
export async function queryWaeSql<T extends Record<string, unknown>>(
  env: Env,
  sql: string,
  signal?: AbortSignal,
): Promise<T[]> {
  if (useLocalWaeEmulator(env)) {
    return localWaeQuerySql<T>(waeDatasetName(env), sql);
  }
  if (!isWaeReadReady(env)) return [];
  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(env.CF_ACCOUNT_ID!.trim())}/analytics_engine/sql`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.CF_ANALYTICS_API_TOKEN!.trim()}`,
      "Content-Type": "text/plain; charset=utf-8",
    },
    signal,
    body: `${sql.trim()} FORMAT JSON`,
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`WAE SQL query failed (${res.status}): ${errText.slice(0, 300)}`);
  }
  const payload = (await res.json()) as {
    data?: T[];
    rows?: number;
    rows_before_limit_at_least?: number;
    errors?: Array<{ message?: string }>;
  };
  if (!Array.isArray(payload.data)) {
    throw new Error(`WAE SQL returned invalid response: ${JSON.stringify(payload.errors ?? payload).slice(0, 200)}`);
  }
  if (payload.errors?.length) {
    throw new Error(`WAE SQL query error: ${JSON.stringify(payload.errors).slice(0, 300)}`);
  }
  // Note: Cloudflare WAE's ClickHouse proxy can report `rows_before_limit_at_least` > `data.length`
  // even on un-limited 1-row aggregate queries (e.g. distributed shard/pre-aggregation counts),
  // whereas `rows` is the exact serialized row count for this response.
  if (typeof payload.rows === "number" && payload.rows !== payload.data.length) {
    throw new Error(`Incomplete WAE SQL result: expected ${payload.rows} rows, got ${payload.data.length}`);
  }
  return payload.data;
}

const DIRECT_BLOB_DIM: Record<string, string> = {
  affiliate: "blob2",
  offer: "blob3",
  lander: "blob4",
  path: "blob5",
  traffic_source: "blob6",
  creative_id: "blob7",
  country: "blob8",
  device_type: "blob9",
  os: "blob10",
  browser: "blob11",
  sub1: "blob12",
  sub2: "blob13",
  sub3: "blob14",
  sub4: "blob15",
  sub5: "blob16",
};

const PACKED_SUB_INDEX: Record<string, number> = {
  sub6: 0,
  sub7: 1,
  sub8: 2,
  sub9: 3,
  sub10: 4,
};

const PACKED_GEO_KEY = new Set(["continent", "region", "city", "isp", "language", "connection", "referrer_domain"]);
const PACKED_RAW_KEY = new Set(["ip", "ip_range", "user_agent", "external_id"]);

function ipv4Range24(ip: string | null): string | null {
  if (!ip) return null;
  const parts = ip.split(".");
  if (parts.length === 4 && parts.every((p) => /^\d+$/.test(p))) {
    return `${parts[0]}.${parts[1]}.${parts[2]}.xxx`;
  }
  return ip;
}

function waeTimeExpr(dimension: string, tzOffsetMinutes: number): string | null {
  const shifted = `toDateTime(intDiv(double1, 1000) + (${Math.trunc(tzOffsetMinutes) * 60}))`;
  switch (dimension) {
    case "date":
      return `formatDateTime(${shifted}, '%Y-%m-%d')`;
    case "hour":
      return `formatDateTime(${shifted}, '%H')`;
    case "weekday":
      return `formatDateTime(${shifted}, '%u %W')`;
    case "week":
      // Group by local YYYY-MM-DD and map to SQLite's Monday-based week-zero (%Y-W%W)
      // convention in `normalizeTimeKey` so WAE, D1, and R2 week buckets match 100%.
      return `formatDateTime(${shifted}, '%Y-%m-%d')`;
    case "month":
      return `formatDateTime(${shifted}, '%Y-%m')`;
    default:
      return null;
  }
}

const WEEKDAY_LABELS: Record<string, string> = {
  "1": "1 Monday",
  "2": "2 Tuesday",
  "3": "3 Wednesday",
  "4": "4 Thursday",
  "5": "5 Friday",
  "6": "6 Saturday",
  "7": "7 Sunday",
};

function sqliteWeekFromYmd(ymd: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!m) return ymd;
  const y = Number(m[1]);
  const mo = Number(m[2]) - 1;
  const d = Number(m[3]);
  const jan1 = Date.UTC(y, 0, 1);
  const dayOfYear = Math.floor((Date.UTC(y, mo, d) - jan1) / 86_400_000);
  const jan1Dow = new Date(jan1).getUTCDay(); // 0=Sun..6=Sat
  const firstMondayOffset = (8 - jan1Dow) % 7;
  const weekNum =
    dayOfYear < firstMondayOffset ? 0 : Math.floor((dayOfYear - firstMondayOffset) / 7) + 1;
  return `${y}-W${String(weekNum).padStart(2, "0")}`;
}

function normalizeTimeKey(dimension: string, rawKey: string): string {
  if (dimension === "weekday") {
    const num = rawKey.split(" ")[0];
    return WEEKDAY_LABELS[num] ?? rawKey;
  }
  if (dimension === "week") {
    return sqliteWeekFromYmd(rawKey);
  }
  return rawKey;
}

function waeDimSpec(
  dimension: string,
  programId: string,
  tzOffsetMinutes: number,
): { expr: string; decode: (raw: string) => string | null } | null {
  if (dimension === "campaign") {
    return { expr: sqlLiteral(programId), decode: () => programId };
  }
  const timeExpr = waeTimeExpr(dimension, tzOffsetMinutes);
  if (timeExpr) {
    return {
      expr: timeExpr,
      decode: (raw) => (raw ? normalizeTimeKey(dimension, raw) : null),
    };
  }
  if (dimension === "network") {
    return { expr: "blob3", decode: (raw) => raw || null };
  }
  if (DIRECT_BLOB_DIM[dimension]) {
    return { expr: DIRECT_BLOB_DIM[dimension], decode: (raw) => raw || null };
  }
  if (dimension === "asn") {
    return {
      expr: "double7",
      decode: (raw) => Number(raw) > 0 ? String(Math.trunc(Number(raw))) : null,
    };
  }
  if (dimension === "uniqueness") {
    return { expr: "if(double10 > 0 OR double3 > 0, 'unique', 'repeat')", decode: (raw) => raw || null };
  }
  if (dimension === "bot") {
    return { expr: "if(double4 > 0, 'bot', 'human')", decode: (raw) => raw || null };
  }
  if (dimension in PACKED_SUB_INDEX) {
    const idx = PACKED_SUB_INDEX[dimension];
    return { expr: "blob18", decode: (raw) => unpackSubs6To10(raw)[idx] || null };
  }
  if (PACKED_GEO_KEY.has(dimension)) {
    return {
      expr: "blob19",
      decode: (raw) => (unpackGeoNet(raw) as Record<string, string | null>)[dimension] ?? null,
    };
  }
  if (PACKED_RAW_KEY.has(dimension)) {
    return {
      expr: "blob20",
      decode: (raw) => {
        const meta = unpackRawMeta(raw);
        if (dimension === "ip_range") return ipv4Range24(meta.ip);
        return dimension === "ip" ? meta.ip : dimension === "user_agent" ? meta.user_agent : meta.external_id;
      },
    };
  }
  return null;
}

/**
 * Computes deduplicated, sample-weighted LP clicks from WAE aggregate columns.
 * Cloudflare WAE SQL rejects standalone `NULL` literals inside `if()`, so the query
 * maps non-LP rows to `''` and subtracts the sentinel when any non-LP or empty-id row is present.
 */
export function computeWaeLpClicks(r: Record<string, unknown>): number {
  if (r.lp_clicks != null && r.lp_rows == null && r.lp_distinct_raw == null) {
    return Math.round(Number(r.lp_clicks));
  }
  const lpRows = Number(r.lp_rows ?? 0);
  const lpWeighted = Number(r.lp_weighted ?? 0);
  if (!(lpRows > 0) || !(lpWeighted > 0)) return 0;
  const distinctLp = Math.max(0, Number(r.lp_distinct_raw ?? 0) - Number(r.lp_has_empty ?? 0));
  return Math.round(distinctLp * (lpWeighted / lpRows));
}

const WAE_GROUPED_AGG_SELECT = `
    SUM(double2 * _sample_interval) AS clicks,
    SUM(double3 * _sample_interval) AS unique_clicks,
    SUM(double4 * _sample_interval) AS bots,
    COUNT(DISTINCT if(double5 > 0, blob17, '')) AS lp_distinct_raw,
    MAX(if(double5 <= 0 OR blob17 = '', 1, 0)) AS lp_has_empty,
    SUM(double5) AS lp_rows,
    SUM(double5 * _sample_interval) AS lp_weighted,
    SUM(double6 * _sample_interval) AS click_cost_cents
  `;

function waeBucketFromRow(r: Record<string, unknown>): ClickAggregateBucket {
  return {
    clicks: Math.round(Number(r.clicks ?? 0)),
    unique_clicks: Math.round(Number(r.unique_clicks ?? 0)),
    bots: Math.round(Number(r.bots ?? 0)),
    lp_clicks: computeWaeLpClicks(r),
    click_cost_cents: Number(r.click_cost_cents ?? 0),
  };
}

function mergeWaeBucket(
  out: Map<string | null, ClickAggregateBucket>,
  key: string | null,
  row: Record<string, unknown>,
): void {
  const delta = waeBucketFromRow(row);
  if (delta.clicks === 0 && delta.lp_clicks === 0 && delta.click_cost_cents === 0 && delta.bots === 0) return;
  const existing = out.get(key) ?? emptyBucket();
  addBucket(existing, delta);
  if (existing.clicks > 0 || existing.lp_clicks > 0 || existing.click_cost_cents !== 0) {
    out.set(key, existing);
  }
}

/**
 * Queries Workers Analytics Engine for grouped click aggregates over [fromMs, toMs]
 * for one campaign (`programId`). Always applies `_sample_interval` weighting.
 */
export async function queryWaeGroupedClicks(
  env: Env,
  programId: string,
  dimension: string,
  fromMs: number,
  toMs: number,
  tzOffsetMinutes: number,
  thenBy?: string[],
  signal?: AbortSignal,
): Promise<Map<string | null, ClickAggregateBucket>> {
  const dataset = waeDatasetName(env);
  const where = `index1 = ${sqlLiteral(programId)} AND double1 >= ${Math.floor(fromMs)} AND double1 <= ${Math.floor(toMs)}`;

  const extraDims = thenBy?.length ? thenBy : [];
  if (dimension === "campaign" && extraDims.length === 0) {
    const rows = await queryWaeSql<Record<string, unknown>>(
      env,
      `SELECT ${WAE_GROUPED_AGG_SELECT} FROM ${dataset} WHERE ${where}`,
      signal,
    );
    const out = new Map<string | null, ClickAggregateBucket>();
    const r = rows[0];
    if (r) {
      const bucket = waeBucketFromRow(r);
      if (bucket.clicks > 0 || bucket.lp_clicks > 0 || bucket.click_cost_cents !== 0) {
        out.set(programId, bucket);
      }
    }
    return out;
  }

  const allDims = [dimension, ...extraDims];
  const specs = allDims.map((d) => waeDimSpec(d, programId, tzOffsetMinutes));
  if (specs.some((s) => !s)) return new Map();
  const validSpecs = specs as Array<{ expr: string; decode: (raw: string) => string | null }>;

  const selectCols = validSpecs.map((s, i) => `${s.expr} AS k${i}`).join(", ");
  const groupCols = validSpecs.map((_, i) => `k${i}`).join(", ");

  const rows = await queryWaeSql<Record<string, unknown>>(
    env,
    `SELECT ${selectCols}, ${WAE_GROUPED_AGG_SELECT} FROM ${dataset} WHERE ${where} GROUP BY ${groupCols}`,
    signal,
  );

  const out = new Map<string | null, ClickAggregateBucket>();
  for (const r of rows) {
    const decoded = validSpecs.map((s, i) => {
      const raw = r[`k${i}`] == null ? "" : String(r[`k${i}`]);
      return s.decode(raw);
    });
    const key = decoded.length === 1 ? decoded[0]! : JSON.stringify(decoded);
    mergeWaeBucket(out, key, r);
  }
  return out;
}

const WAE_BATCH_MAX_ROWS = 2000;
const WAE_BATCH_MAX_PROGRAMS = 50;

/**
 * Runs WAE chunk queries in parallel while aborting siblings on the first failure
 * and draining all remaining tasks before rethrowing.
 */
async function runWaeBatch<T>(
  tasks: Array<(signal: AbortSignal) => Promise<T>>,
): Promise<T[]> {
  const ac = new AbortController();
  let hasError = false;
  let firstError: unknown;
  const settled = await Promise.allSettled(
    tasks.map(async (task) => {
      try {
        return await task(ac.signal);
      } catch (err) {
        if (!hasError) {
          hasError = true;
          firstError = err;
        }
        ac.abort();
        throw err;
      }
    }),
  );
  if (hasError) throw firstError;
  return settled.map((r) => (r as PromiseFulfilledResult<T>).value);
}

function maxRowsPerProgramForDim(dimension: string, spanDays: number): number | null {
  switch (dimension) {
    case "campaign":
      return 1;
    case "uniqueness":
    case "bot":
      return 2;
    case "weekday":
      return 7;
    case "device_type":
      return 10;
    case "hour":
      return 24;
    case "month":
      return Math.max(1, Math.ceil(spanDays / 28) + 1);
    case "week":
    case "date":
      // `week` groups by local YYYY-MM-DD in WAE SQL and collapses into weeks in JS afterwards.
      return spanDays;
    default:
      return null;
  }
}

/**
 * Queries Workers Analytics Engine for grouped click aggregates over [fromMs, toMs]
 * across many campaigns in batched SQL queries (`index1 IN (...) GROUP BY program_id...`),
 * cutting multi-campaign WAE HTTP round trips by up to 50x.
 */
export async function queryWaeGroupedClicksBatch(
  env: Env,
  programIds: string[],
  dimension: string,
  fromMs: number,
  toMs: number,
  tzOffsetMinutes: number,
  thenBy?: string[],
): Promise<Map<string, Map<string | null, ClickAggregateBucket>>> {
  const uniqueIds = [...new Set(programIds.filter(Boolean))];
  const out = new Map<string, Map<string | null, ClickAggregateBucket>>();
  if (uniqueIds.length === 0) return out;
  if (uniqueIds.length === 1) {
    const pid = uniqueIds[0]!;
    out.set(pid, await queryWaeGroupedClicks(env, pid, dimension, fromMs, toMs, tzOffsetMinutes, thenBy));
    return out;
  }

  const dataset = waeDatasetName(env);
  const timeWhere = `double1 >= ${Math.floor(fromMs)} AND double1 <= ${Math.floor(toMs)}`;
  const extraDims = thenBy?.length ? thenBy : [];

  if (dimension === "campaign" && extraDims.length === 0) {
    const chunkSize = WAE_BATCH_MAX_PROGRAMS;
    const chunks: string[][] = [];
    for (let i = 0; i < uniqueIds.length; i += chunkSize) chunks.push(uniqueIds.slice(i, i + chunkSize));
    const rowSets = await runWaeBatch(
      chunks.map((chunk) => (signal) => {
        const inList = chunk.map(sqlLiteral).join(", ");
        return queryWaeSql<Record<string, unknown>>(
          env,
          `SELECT index1 AS program_id, ${WAE_GROUPED_AGG_SELECT}
           FROM ${dataset}
           WHERE index1 IN (${inList}) AND ${timeWhere}
           GROUP BY program_id`,
          signal,
        );
      }),
    );
    for (const rows of rowSets) {
      for (const r of rows) {
        const pid = String(r.program_id ?? "");
        if (!pid) continue;
        const bucket = waeBucketFromRow(r);
        if (bucket.clicks > 0 || bucket.lp_clicks > 0 || bucket.click_cost_cents !== 0) {
          out.set(pid, new Map([[pid, bucket]]));
        }
      }
    }
    return out;
  }

  const spanDays = Math.max(1, Math.ceil((Math.max(toMs, fromMs) - fromMs) / 86_400_000) + 1);
  const maxPerProgram = extraDims.length > 0 ? null : maxRowsPerProgramForDim(dimension, spanDays);
  const chunkSize =
    maxPerProgram == null
      ? 1
      : Math.min(WAE_BATCH_MAX_PROGRAMS, Math.floor(WAE_BATCH_MAX_ROWS / maxPerProgram));

  // Unbounded/high-cardinality dims or >2,000-row spans fall back to per-campaign queries to avoid truncation.
  if (chunkSize <= 1) {
    const results = await runWaeBatch(
      uniqueIds.map((pid) => async (signal) => ({
        pid,
        map: await queryWaeGroupedClicks(env, pid, dimension, fromMs, toMs, tzOffsetMinutes, thenBy, signal),
      })),
    );
    for (const { pid, map } of results) out.set(pid, map);
    return out;
  }

  const spec = waeDimSpec(dimension, "", tzOffsetMinutes);
  if (!spec) return out;

  const chunks: string[][] = [];
  for (let i = 0; i < uniqueIds.length; i += chunkSize) chunks.push(uniqueIds.slice(i, i + chunkSize));

  const rowSets = await runWaeBatch(
    chunks.map((chunk) => (signal) => {
      const inList = chunk.map(sqlLiteral).join(", ");
      return queryWaeSql<Record<string, unknown>>(
        env,
        `SELECT index1 AS program_id, ${spec.expr} AS k0, ${WAE_GROUPED_AGG_SELECT}
         FROM ${dataset}
         WHERE index1 IN (${inList}) AND ${timeWhere}
         GROUP BY program_id, k0`,
        signal,
      );
    }),
  );

  for (const rows of rowSets) {
    for (const r of rows) {
      const pid = String(r.program_id ?? "");
      if (!pid) continue;
      const raw = r.k0 == null ? "" : String(r.k0);
      const key = spec.decode(raw);
      let pMap = out.get(pid);
      if (!pMap) {
        pMap = new Map<string | null, ClickAggregateBucket>();
        out.set(pid, pMap);
      }
      mergeWaeBucket(pMap, key, r);
    }
  }
  return out;
}

/** Queries WAE for per-affiliate all-time (last 90d) click and bot totals for one campaign. */
export async function queryWaeAffiliateTotals(
  env: Env,
  programId: string,
  fromMs?: number,
  toMs?: number,
): Promise<Map<string, { clicks: number; bots: number }>> {
  const dataset = waeDatasetName(env);
  const where = `index1 = ${sqlLiteral(programId)} AND blob1 = 'click'${
    fromMs != null ? ` AND double1 >= ${Math.floor(fromMs)}` : ""
  }${toMs != null ? ` AND double1 <= ${Math.floor(toMs)}` : ""}`;
  const rows = await queryWaeSql<Record<string, unknown>>(
    env,
    `SELECT blob2 AS affiliate_id, SUM(double2 * _sample_interval) AS clicks, SUM(double4 * _sample_interval) AS bots
     FROM ${dataset} WHERE ${where} GROUP BY affiliate_id`,
  );
  const out = new Map<string, { clicks: number; bots: number }>();
  for (const r of rows) {
    const id = String(r.affiliate_id ?? "");
    if (!id) continue;
    out.set(id, {
      clicks: Math.round(Number(r.clicks ?? 0)),
      bots: Math.round(Number(r.bots ?? 0)),
    });
  }
  return out;
}

/** Queries WAE for click cost per local day (used to avoid double-counting imported daily spend). */
export async function queryWaeDayClickCosts(
  env: Env,
  programId: string,
  fromMs: number,
  toMs: number,
  tzOffsetMinutes: number,
  signal?: AbortSignal,
): Promise<Map<string, number>> {
  const dataset = waeDatasetName(env);
  const shifted = `toDateTime(intDiv(double1, 1000) + (${Math.trunc(tzOffsetMinutes) * 60}))`;
  const rows = await queryWaeSql<Record<string, unknown>>(
    env,
    `SELECT formatDateTime(${shifted}, '%Y-%m-%d') AS day, SUM(double6 * _sample_interval) AS cost_cents
     FROM ${dataset}
     WHERE index1 = ${sqlLiteral(programId)} AND double1 >= ${Math.floor(fromMs)} AND double1 <= ${Math.floor(toMs)}
     GROUP BY day`,
    signal,
  );
  const out = new Map<string, number>();
  for (const r of rows) {
    const day = String(r.day ?? "");
    if (day) out.set(day, Number(r.cost_cents ?? 0));
  }
  return out;
}

/**
 * Batched version of `queryWaeDayClickCosts` across multiple campaigns sharing the same
 * `[fromMs, toMs]` window. Preserves `GROUP BY program_id, day` aliases for WAE SQL.
 */
export async function queryWaeDayClickCostsBatch(
  env: Env,
  programIds: string[],
  fromMs: number,
  toMs: number,
  tzOffsetMinutes: number,
): Promise<Map<string, Map<string, number>>> {
  const uniqueIds = [...new Set(programIds.filter(Boolean))];
  const out = new Map<string, Map<string, number>>();
  if (uniqueIds.length === 0) return out;
  if (uniqueIds.length === 1) {
    const pid = uniqueIds[0]!;
    out.set(pid, await queryWaeDayClickCosts(env, pid, fromMs, toMs, tzOffsetMinutes));
    return out;
  }

  const dataset = waeDatasetName(env);
  const shifted = `toDateTime(intDiv(double1, 1000) + (${Math.trunc(tzOffsetMinutes) * 60}))`;
  const spanDays = Math.max(1, Math.ceil((Math.max(toMs, fromMs) - fromMs) / 86_400_000) + 1);
  const chunkSize = Math.max(1, Math.min(WAE_BATCH_MAX_PROGRAMS, Math.floor(WAE_BATCH_MAX_ROWS / spanDays)));
  const chunks: string[][] = [];
  for (let i = 0; i < uniqueIds.length; i += chunkSize) chunks.push(uniqueIds.slice(i, i + chunkSize));

  const rowSets = await runWaeBatch(
    chunks.map((chunk) => (signal) => {
      const inList = chunk.map(sqlLiteral).join(", ");
      return queryWaeSql<Record<string, unknown>>(
        env,
        `SELECT index1 AS program_id, formatDateTime(${shifted}, '%Y-%m-%d') AS day, SUM(double6 * _sample_interval) AS cost_cents
         FROM ${dataset}
         WHERE index1 IN (${inList}) AND double1 >= ${Math.floor(fromMs)} AND double1 <= ${Math.floor(toMs)}
         GROUP BY program_id, day`,
        signal,
      );
    }),
  );

  for (const rows of rowSets) {
    for (const r of rows) {
      const pid = String(r.program_id ?? "");
      const day = String(r.day ?? "");
      if (!pid || !day) continue;
      let byDay = out.get(pid);
      if (!byDay) {
        byDay = new Map<string, number>();
        out.set(pid, byDay);
      }
      byDay.set(day, Number(r.cost_cents ?? 0));
    }
  }
  return out;
}

/** Queries WAE for creative clicks & cost (grouping by creative_id or fallback traffic-source creative sub slot). */
export async function queryWaeCreativeClicks(
  env: Env,
  programId: string,
  creativeSubSlot: string | null,
  fromMs: number,
  toMs: number,
): Promise<Map<string, { clicks: number; bots: number; cost_cents: number }>> {
  const dataset = waeDatasetName(env);
  const where = `index1 = ${sqlLiteral(programId)} AND blob1 IN ('click', 'cost_adj') AND double1 >= ${Math.floor(fromMs)} AND double1 <= ${Math.floor(toMs)}`;
  let slotExpr = "''";
  let packedIdx: number | null = null;
  if (creativeSubSlot && DIRECT_BLOB_DIM[creativeSubSlot]) {
    slotExpr = DIRECT_BLOB_DIM[creativeSubSlot];
  } else if (creativeSubSlot && creativeSubSlot in PACKED_SUB_INDEX) {
    slotExpr = "blob18";
    packedIdx = PACKED_SUB_INDEX[creativeSubSlot];
  }
  const rows = await queryWaeSql<Record<string, unknown>>(
    env,
    `SELECT blob7 AS creative_id, ${slotExpr} AS slot_val,
       SUM(double2 * _sample_interval) AS clicks,
       SUM(double4 * _sample_interval) AS bots,
       SUM(double6 * _sample_interval) AS cost_cents
     FROM ${dataset} WHERE ${where} GROUP BY creative_id, slot_val`,
  );
  const out = new Map<string, { clicks: number; bots: number; cost_cents: number }>();
  for (const r of rows) {
    const explicit = String(r.creative_id ?? "").trim();
    const fallbackRaw = String(r.slot_val ?? "");
    const fallback = (packedIdx != null ? unpackSubs6To10(fallbackRaw)[packedIdx] : fallbackRaw).trim();
    const key = explicit || fallback;
    const prev = out.get(key) ?? { clicks: 0, bots: 0, cost_cents: 0 };
    prev.clicks += Math.round(Number(r.clicks ?? 0));
    prev.bots += Math.round(Number(r.bots ?? 0));
    prev.cost_cents += Number(r.cost_cents ?? 0);
    out.set(key, prev);
  }
  return out;
}

/** Best-effort WAE point lookup to enrich a signed `clk_w_...` conversion with full sub/geo/device context. */
export async function queryWaeClickById(
  env: Env,
  programId: string,
  clickId: string,
  approxCreatedAtMs: number,
): Promise<WaeClickRecord | null> {
  if (!isWaeReadReady(env)) return null;
  const dataset = waeDatasetName(env);
  const lo = Math.floor(approxCreatedAtMs - 120_000);
  const hi = Math.floor(approxCreatedAtMs + 120_000);
  const rows = await queryWaeSql<Record<string, unknown>>(
    env,
    `SELECT blob2, blob3, blob4, blob5, blob6, blob7, blob8, blob9, blob10, blob11,
            blob12, blob13, blob14, blob15, blob16, blob17, blob18, blob19, blob20,
            double1, double3, double4, double6, double7, double9
     FROM ${dataset}
     WHERE index1 = ${sqlLiteral(programId)}
       AND blob1 = 'click'
       AND blob17 = ${sqlLiteral(clickId)}
       AND double1 >= ${lo} AND double1 <= ${hi}
     LIMIT 1`,
  );
  const r = rows[0];
  if (!r) return null;
  const subs = unpackSubs6To10(String(r.blob18 ?? ""));
  const geo = unpackGeoNet(String(r.blob19 ?? ""));
  const meta = unpackRawMeta(String(r.blob20 ?? ""));
  return {
    id: clickId,
    program_id: programId,
    affiliate_id: String(r.blob2 ?? ""),
    offer_id: String(r.blob3 ?? "") || null,
    lander_id: String(r.blob4 ?? "") || null,
    path_id: String(r.blob5 ?? "") || null,
    traffic_source_id: String(r.blob6 ?? "") || null,
    creative_id: String(r.blob7 ?? "") || null,
    country: String(r.blob8 ?? "") || null,
    device_type: String(r.blob9 ?? "") || null,
    os: String(r.blob10 ?? "") || null,
    browser: String(r.blob11 ?? "") || null,
    sub1: String(r.blob12 ?? "") || null,
    sub2: String(r.blob13 ?? "") || null,
    sub3: String(r.blob14 ?? "") || null,
    sub4: String(r.blob15 ?? "") || null,
    sub5: String(r.blob16 ?? "") || null,
    sub6: subs[0] || null,
    sub7: subs[1] || null,
    sub8: subs[2] || null,
    sub9: subs[3] || null,
    sub10: subs[4] || null,
    continent: geo.continent,
    region: geo.region,
    city: geo.city,
    isp: geo.isp,
    language: geo.language,
    connection: geo.connection,
    referrer_domain: geo.referrer_domain,
    ip: meta.ip,
    user_agent: meta.user_agent,
    external_id: meta.external_id,
    cpa_cost_cents: meta.cpa_cost_cents,
    cost_cents: Number(r.double9 ?? 0) > 0 ? null : Number(r.double6 ?? 0),
    asn: Number(r.double7 ?? 0) || null,
    is_unique: Number(r.double3 ?? 1) > 0,
    is_bot: Number(r.double4 ?? 0) > 0,
    created_at: Math.round(Number(r.double1 ?? approxCreatedAtMs)),
  };
}

/** Queries recent raw click log rows from WAE (last 90d) for one campaign. */
export async function queryWaeClickLog(
  env: Env,
  programId: string,
  opts: { from?: number; to?: number; limit: number; offset: number },
): Promise<Array<Pick<ClickLogRow, "id" | "program_id" | "affiliate_id" | "ip" | "user_agent" | "created_at"> & {
  lander_id: string | null;
  offer_id: string | null;
  path_id: string | null;
}>> {
  const dataset = waeDatasetName(env);
  const conds = [`index1 = ${sqlLiteral(programId)}`, `blob1 = 'click'`];
  if (opts.from != null) conds.push(`double1 >= ${Math.floor(opts.from)}`);
  if (opts.to != null) conds.push(`double1 <= ${Math.floor(opts.to)}`);
  const limit = Math.max(1, Math.min(2000, Math.floor(opts.limit)));
  const offset = Math.max(0, Math.floor(opts.offset));
  const rows = await queryWaeSql<Record<string, unknown>>(
    env,
    `SELECT blob17 AS id, blob2 AS affiliate_id, blob3 AS offer_id, blob4 AS lander_id,
            blob5 AS path_id, blob20 AS raw_meta, double1 AS created_at
     FROM ${dataset}
     WHERE ${conds.join(" AND ")}
     ORDER BY created_at DESC, id DESC
     LIMIT ${limit} OFFSET ${offset}`,
  );
  return rows
    .filter((r) => Boolean(r.id))
    .map((r) => {
      const meta = unpackRawMeta(String(r.raw_meta ?? ""));
      return {
        id: String(r.id),
        program_id: programId,
        affiliate_id: String(r.affiliate_id ?? ""),
        offer_id: String(r.offer_id ?? "") || null,
        lander_id: String(r.lander_id ?? "") || null,
        path_id: String(r.path_id ?? "") || null,
        ip: meta.ip,
        user_agent: meta.user_agent,
        created_at: Math.round(Number(r.created_at ?? 0)),
      };
    });
}

/** Counts raw WAE click datapoints for one campaign in `[fromMs, toMs]` (for deep click-log pagination). */
export async function queryWaeClickCount(
  env: Env,
  programId: string,
  fromMs?: number,
  toMs?: number,
): Promise<number> {
  if (!isWaeReadReady(env)) return 0;
  const dataset = waeDatasetName(env);
  const conds = [`index1 = ${sqlLiteral(programId)}`, `blob1 = 'click'`];
  if (fromMs != null) conds.push(`double1 >= ${Math.floor(fromMs)}`);
  if (toMs != null) conds.push(`double1 <= ${Math.floor(toMs)}`);
  const rows = await queryWaeSql<Record<string, unknown>>(
    env,
    `SELECT COUNT() AS n FROM ${dataset} WHERE ${conds.join(" AND ")}`,
  );
  return Math.max(0, Math.round(Number(rows[0]?.n ?? 0)));
}

/** Returns program IDs from `programIds` that have at least one real (non-bot, non-sample) WAE click. */
export async function queryWaeProgramsWithRealClicks(
  env: Env,
  programIds: string[],
): Promise<Set<string>> {
  const out = new Set<string>();
  if (!isWaeReadReady(env) || programIds.length === 0) return out;
  const dataset = waeDatasetName(env);
  for (let i = 0; i < programIds.length; i += 50) {
    const chunk = programIds.slice(i, i + 50);
    const inList = chunk.map(sqlLiteral).join(", ");
    const rows = await queryWaeSql<Record<string, unknown>>(
      env,
      `SELECT index1 AS program_id FROM ${dataset}
       WHERE index1 IN (${inList}) AND double8 > 0
       GROUP BY program_id`,
    );
    for (const r of rows) {
      const pid = String(r.program_id ?? "");
      if (pid) out.add(pid);
    }
  }
  return out;
}

/** Queries WAE for monthly billable real-click counts per program (for periodic billing_usage sync). */
export async function queryWaeMonthlyBillingClicks(
  env: Env,
  monthStartMs: number,
  monthEndMs: number,
): Promise<Map<string, number>> {
  const dataset = waeDatasetName(env);
  const rows = await queryWaeSql<Record<string, unknown>>(
    env,
    `SELECT index1 AS program_id, SUM(double8 * _sample_interval) AS real_clicks
     FROM ${dataset}
     WHERE double1 >= ${Math.floor(monthStartMs)} AND double1 < ${Math.floor(monthEndMs)}
     GROUP BY program_id`,
  );
  const out = new Map<string, number>();
  for (const r of rows) {
    const pid = String(r.program_id ?? "");
    const count = Math.round(Number(r.real_clicks ?? 0));
    if (pid && !pid.startsWith("d1:") && count >= 0) out.set(pid, count);
  }
  return out;
}

/**
 * Lists all `(program_id, UTC day)` partitions that have WAE click/LP/cost activity in
 * `[fromMs, toMs)`, ordered oldest day first so the archive cron drains any backlog cleanly.
 */
export async function listActiveWaeProgramDays(
  env: Env,
  fromMs: number,
  toMs: number,
): Promise<Array<{ program_id: string; day: string }>> {
  if (!isWaeReadReady(env) || toMs <= fromMs) return [];
  const dataset = waeDatasetName(env);
  const rows = await queryWaeSql<Record<string, unknown>>(
    env,
    `SELECT index1 AS program_id,
            formatDateTime(toDateTime(intDiv(double1, 1000)), '%Y-%m-%d') AS day
     FROM ${dataset}
     WHERE double1 >= ${Math.floor(fromMs)} AND double1 < ${Math.floor(toMs)}
     GROUP BY program_id, day
     ORDER BY day ASC, program_id ASC`,
  );
  const out: Array<{ program_id: string; day: string }> = [];
  for (const r of rows) {
    const pid = String(r.program_id ?? "");
    const day = String(r.day ?? "");
    if (pid && !pid.startsWith("d1:") && /^\d{4}-\d{2}-\d{2}$/.test(day)) {
      out.push({ program_id: pid, day });
    }
  }
  return out;
}

/**
 * Streams raw click pages for one `(programId, [startMs, endMs))` slice from WAE using
 * keyset pagination by `blob17` without buffering the entire day in memory.
 * Returns `{ totalExported, truncated }` so callers NEVER finalize an archive watermark
 * if pagination hit `maxPages` before exhausting the day's rows.
 */
export async function forEachWaeRawClicksPageForDay(
  env: Env,
  programId: string,
  startMs: number,
  endMs: number,
  onPage: (
    clicks: Array<WaeClickRecord & { lp_clicked_at: number | null; lp_weight?: number; lp_only?: boolean; sample_weight?: number }>,
  ) => Promise<void>,
  opts: { pageSize?: number; maxPages?: number; lateVisitDay?: string } = {},
): Promise<{ totalExported: number; truncated: boolean }> {
  if (!isWaeReadReady(env) || endMs <= startMs) return { totalExported: 0, truncated: false };
  const dataset = waeDatasetName(env);
  const pageSize = opts.pageSize ?? 5_000;
  const maxPages = opts.maxPages ?? Number.POSITIVE_INFINITY;

  type LpObservation = { at: number; weight: number };
  function decode(r: Record<string, unknown>, clickId: string, createdAt: number, lp?: LpObservation) {
    const subs6 = unpackSubs6To10(String(r.blob18 ?? ""));
    const geo = unpackGeoNet(String(r.blob19 ?? ""));
    const meta = unpackRawMeta(String(r.blob20 ?? ""));
    const asnVal = Math.round(Number(r.double7 ?? 0));
    const rawSample = Number(r.sample_interval ?? 1);
    const sampleWeight = Number.isFinite(rawSample) && rawSample > 1 ? rawSample : undefined;

    return {
      id: clickId,
      program_id: programId,
      affiliate_id: String(r.blob2 ?? ""),
      offer_id: String(r.blob3 ?? "") || null,
      lander_id: String(r.blob4 ?? "") || null,
      path_id: String(r.blob5 ?? "") || null,
      traffic_source_id: String(r.blob6 ?? "") || null,
      creative_id: String(r.blob7 ?? "") || null,
      country: String(r.blob8 ?? "") || null,
      device_type: String(r.blob9 ?? "") || null,
      os: String(r.blob10 ?? "") || null,
      browser: String(r.blob11 ?? "") || null,
      sub1: String(r.blob12 ?? "") || null,
      sub2: String(r.blob13 ?? "") || null,
      sub3: String(r.blob14 ?? "") || null,
      sub4: String(r.blob15 ?? "") || null,
      sub5: String(r.blob16 ?? "") || null,
      sub6: subs6[0] || null,
      sub7: subs6[1] || null,
      sub8: subs6[2] || null,
      sub9: subs6[3] || null,
      sub10: subs6[4] || null,
      continent: geo.continent,
      region: geo.region,
      city: geo.city,
      isp: geo.isp,
      language: geo.language,
      connection: geo.connection,
      referrer_domain: geo.referrer_domain,
      ip: meta.ip,
      user_agent: meta.user_agent,
      external_id: meta.external_id,
      cpa_cost_cents: meta.cpa_cost_cents,
      asn: asnVal > 0 ? asnVal : null,
      cost_cents: Number(r.double9 ?? 0) > 0 ? null : Number(r.double6 ?? 0),
      is_unique: Number(r.double3 ?? 0) > 0,
      is_bot: Number(r.double4 ?? 0) > 0,
      created_at: createdAt,
      lp_clicked_at: lp?.at ?? null,
      lp_weight: lp?.weight,
      ...(sampleWeight !== undefined ? { sample_weight: sampleWeight } : {}),
    };
  }

  let totalExported = 0;
  let cursorId = "";
  let pages = 0;

  while (true) {
    if (pages >= maxPages) {
      return { totalExported, truncated: true };
    }
    pages++;
    // Older tokenless LP events use second precision. Page both streams by
    // click ID so a fractional-second boundary cannot split a matched pair.
    const cursorClause = cursorId ? ` AND blob17 > ${sqlLiteral(cursorId)}` : "";
    const rows = await queryWaeSql<Record<string, unknown>>(
      env,
      `SELECT blob2, blob3, blob4, blob5, blob6, blob7, blob8, blob9, blob10, blob11,
              blob12, blob13, blob14, blob15, blob16, blob17, blob18, blob19, blob20,
              double1, double3, double4, double6, double7, double9, _sample_interval AS sample_interval
       FROM ${dataset}
       WHERE index1 = ${sqlLiteral(programId)}
         AND blob1 = 'click'
         AND double1 >= ${Math.floor(startMs)} AND double1 < ${Math.floor(endMs)}${cursorClause}
       ORDER BY blob17 ASC
       LIMIT ${pageSize}`,
    );
    const last = rows.at(-1);
    const end = last && rows.length === pageSize ? ` AND blob17 <= ${sqlLiteral(String(last.blob17))}` : "";
    const clickIds = new Set(rows.map(r => String(r.blob17)));
    const lpMap = new Map<string, LpObservation>();
    const lpLimit = 2000;
    let after = cursorId;
    for (;;) {
      const lpRows = await queryWaeSql<Record<string, unknown>>(env,
        `SELECT blob17 AS click_id, MIN(double1) AS lp_at, AVG(double5 * _sample_interval) AS lp_weight,
                blob2, blob3, blob4, blob5, blob6, blob7, blob8, blob9, blob10, blob11,
                blob12, blob13, blob14, blob15, blob16, blob18, blob19, blob20, double7, double10
         FROM ${dataset}
         WHERE index1 = ${sqlLiteral(programId)} AND blob1 = 'lp'
           AND double1 >= ${Math.floor(startMs / 1000) * 1000} AND double1 < ${Math.floor(endMs)}${end}
           AND blob17 > ${sqlLiteral(after)}
         GROUP BY click_id, blob2, blob3, blob4, blob5, blob6, blob7, blob8, blob9, blob10, blob11,
                  blob12, blob13, blob14, blob15, blob16, blob18, blob19, blob20, double7, double10
         ORDER BY click_id ASC LIMIT ${lpLimit}`);
      const unmatched = new Map<string, ReturnType<typeof decode> & { lp_only: true }>();
      const previous = after;
      for (const row of lpRows) {
        const id = String(row.click_id ?? "");
        const at = Math.round(Number(row.lp_at ?? 0));
        const weight = Number(row.lp_weight ?? 1);
        if (!id || id === after) continue;
        after = id;
        // Tokenless signed LP visits can carry only whole seconds when the
        // originating click was sampled out. Legacy IDs still use exact cutover.
        const signedBoundary = at === Math.floor(startMs / 1000) * 1000 && isSignedClickId(id);
        if ((at < startMs && !clickIds.has(id) && !signedBoundary) || at >= endMs || !(weight > 0)) continue;

        if (clickIds.has(id)) lpMap.set(id, { at, weight });
        else {
          // Keep the supplemental record's effective created_at inside [startMs, endMs) so
          // post-cutover raw-archive queries do not drop a boundary-admitted LP event, while
          // preserving the exact observation timestamp on lp_clicked_at.
          const effectiveCreatedAt = signedBoundary && at < startMs ? startMs : at;
          unmatched.set(id, { ...decode(row, id, effectiveCreatedAt, { at, weight }), lp_only: true, is_unique: Number(row.double10) > 0 });
        }
      }
      if (opts.lateVisitDay) {
        // Cover exactly this LP page's ID interval, including the gap after
        // its last observation. Each retained late visit is an exact count,
        // so its sampled event must not additionally represent other visits.
        const upper = lpRows.length === lpLimit ? after
          : last && rows.length === pageSize ? String(last.blob17) : null;
        let lower = previous;
        for (;;) {
          const visits = await env.DB.prepare(`SELECT click_id, created_at, visited_at, attribution
            FROM pending_lp_repairs WHERE snapshot_day = ? AND program_id = ?
              AND click_id > ? AND (? IS NULL OR click_id <= ?)
              AND created_at >= ? AND created_at < ? ORDER BY click_id LIMIT 500`)
            .bind(opts.lateVisitDay, programId, lower, upper, upper, Math.floor(startMs / 1000) * 1000, endMs)
            .all<{ click_id: string; created_at: number; visited_at: number; attribution: string | null }>();
          const supplemental: Array<WaeClickRecord & { lp_only: true; lp_clicked_at: number; lp_weight: number }> = [];
          for (const visit of visits.results) {
            const id = visit.click_id;
            lower = id;
            const event = unmatched.get(id);
            if (event && !visit.attribution) {
              event.lp_weight = 1;
              event.lp_clicked_at = visit.visited_at;
              continue;
            }
            if (clickIds.has(id)) lpMap.set(id, { at: visit.visited_at, weight: 1 });
            else if (visit.attribution) {
              const visitSignedBoundary = visit.created_at === Math.floor(startMs / 1000) * 1000 && isSignedClickId(id);
              if (visit.created_at < startMs && !visitSignedBoundary) continue;
              unmatched.delete(id);
              supplemental.push({
                ...JSON.parse(visit.attribution), id, program_id: programId,
                created_at: visitSignedBoundary && visit.created_at < startMs ? startMs : visit.created_at,
                lp_clicked_at: visit.visited_at, lp_weight: 1, lp_only: true,
              });
            }
          }
          if (supplemental.length) await onPage(supplemental);
          if (visits.results.length < 500) break;
        }
      }
      if (unmatched.size) await onPage([...unmatched.values()]);
      if (lpRows.length < lpLimit) break;
      if (after <= previous) throw new Error("LP archive cursor did not advance");
    }
    if (!rows.length) break;

    const batch: Array<WaeClickRecord & { lp_clicked_at: number | null; lp_weight?: number; lp_only?: boolean; sample_weight?: number }> = [];
    for (const r of rows) {
      const clickId = String(r.blob17 ?? "");
      if (!clickId) continue;
      const createdAt = Math.round(Number(r.double1 ?? 0));
      batch.push(decode(r, clickId, createdAt, lpMap.get(clickId)));
      cursorId = clickId;
    }

    if (batch.length > 0) {
      await onPage(batch);
      totalExported += batch.length;
    }

    if (rows.length < pageSize) break;
  }

  return { totalExported, truncated: false };
}

/** Entity IDs are globally unique. A single lookup covers all of an owner's campaigns. */
export async function liveEntityHasClicks(env: Env, kind: "offer" | "lander", id: string) {
  if (!isWaeReadReady(env)) return null;
  const rows = await queryWaeSql(env, `SELECT index1 FROM ${waeDatasetName(env)}
    WHERE blob1 = 'click' AND ${kind === "offer" ? "blob3" : "blob4"} = ${sqlLiteral(id)} LIMIT 1`);
  return rows.length > 0;
}
