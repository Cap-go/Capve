import type { GroupedReportRow } from "../db/reports";
import type { SourceToken } from "./source-templates";

/** Clicks each creative needs before the two-proportion z-test is applied. */
export const CREATIVE_MIN_CLICKS = 100;
/** Two-sided 95% critical value for a standard normal. */
export const CREATIVE_Z_THRESHOLD = 1.96;
/** Normal approximation wants about this many expected events in each creative. */
const MIN_EXPECTED = 5;

export type CreativeVerdictStatus =
  | "no_token"
  | "no_creatives"
  | "need_second_creative"
  | "not_enough_clicks"
  | "not_enough_events"
  | "not_significant"
  | "significant";

export type CreativeCompared = "ftd_per_click" | "reg_per_click";

/**
 * Grouped row plus the cost fields from the traffic-source currency work.
 * Those fields are optional here so this file typechecks before that change
 * is on main. When they are present, cost is the traffic-source currency.
 */
export type GroupedCreativeRow = GroupedReportRow & {
  cost_currency?: string | null;
  cost_by_currency?: Record<string, number>;
};

export type CreativeStat = {
  key: string | null;
  clicks: number;
  bot_clicks: number;
  registrations: number;
  ftds: number;
  cost_cents: number;
  /** Traffic-source currency of `cost_cents`. Null when this creative mixes currencies. */
  cost_currency: string | null;
  /** Set only when this creative's cost must stay split. Never sum the values. */
  cost_by_currency: Record<string, number> | null;
  /** Approved conversion revenue. Zero when `revenue_by_currency` splits currencies. */
  revenue_cents?: number;
  revenue_currency?: string | null;
  /** Approved revenue by currency, including offer deals. Never sum the values. */
  revenue_by_currency?: Record<string, number> | null;
  /** Campaign creative name. Absent for a network creative id. */
  name?: string | null;
  /** active, off, archived, or null for a network creative id. */
  status?: "active" | "off" | "archived" | null;
};

export type CreativeReportRow = {
  creative: string | null;
  label: string;
  clicks: number;
  bot_clicks: number;
  registrations: number;
  ftds: number;
  /** Registrations / clicks, in percent. Null when there are no clicks. */
  reg_cr: number | null;
  /** FTDs / registrations, in percent. Null when there are no registrations. */
  ftd_cr: number | null;
  cost_cents: number;
  /** Traffic-source currency of `cost_cents`. Null when `cost_by_currency` is set. */
  currency: string | null;
  /** Click cost by currency when this creative mixes them. Null when `currency` is set. */
  cost_by_currency: Record<string, number> | null;
  revenue_cents: number;
  /** Currency of `revenue_cents`. Null when `revenue_by_currency` is set or there is no revenue. */
  revenue_currency: string | null;
  /** Approved revenue by currency, including offer deals. Null when `revenue_currency` is set. Do not sum the values. */
  revenue_by_currency: Record<string, number> | null;
  /** Campaign creative name, or null when the row is a network creative id. */
  name: string | null;
  /** active, off or archived for a campaign creative. Null for a network creative id. */
  status: "active" | "off" | "archived" | null;
  leader: boolean;
};

export type CreativeReport = {
  campaign_id: string;
  slot: string | null;
  param: string | null;
  macro: string | null;
  /** Query param accepted when the network does not replace its creative macro. */
  manual_param: "creative";
  /**
   * Traffic-source currency when every creative shares one code.
   * Null when costs are in more than one currency and must not be labeled as one total.
   */
  currency: string | null;
  compared: CreativeCompared | null;
  verdict: {
    leader: string | null;
    status: CreativeVerdictStatus;
    z: number | null;
    min_clicks: number;
    threshold: number;
    label: string;
  };
  rows: CreativeReportRow[];
};

function pct(numerator: number, denominator: number): number | null {
  if (denominator <= 0) return null;
  return (numerator / denominator) * 100;
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

/** Two-proportion z for (x1/n1) − (x2/n2). Null when a sample is empty or the pooled rate has no variance. */
export function twoProportionZ(x1: number, n1: number, x2: number, n2: number): number | null {
  if (n1 <= 0 || n2 <= 0) return null;
  const p1 = x1 / n1;
  const p2 = x2 / n2;
  const p = (x1 + x2) / (n1 + n2);
  const variance = p * (1 - p) * (1 / n1 + 1 / n2);
  if (variance <= 0) return p1 === p2 ? 0 : null;
  return (p1 - p2) / Math.sqrt(variance);
}

function rate(stat: CreativeStat, compared: CreativeCompared): number {
  if (stat.clicks <= 0) return 0;
  return (compared === "ftd_per_click" ? stat.ftds : stat.registrations) / stat.clicks;
}

function successes(stat: CreativeStat, compared: CreativeCompared): number {
  return compared === "ftd_per_click" ? stat.ftds : stat.registrations;
}

function comparedLabel(compared: CreativeCompared): string {
  return compared === "ftd_per_click" ? "FTD / clicks" : "registrations / clicks";
}

function eventWord(compared: CreativeCompared): string {
  return compared === "ftd_per_click" ? "FTDs" : "registrations";
}

/**
 * Picks a leader and a plain-language z-test hint.
 * The rate is FTD / clicks when any creative has an FTD, otherwise registrations / clicks.
 * Clicks with no creative id are shown and left out of the comparison.
 */
export function judgeCreatives(stats: CreativeStat[]): {
  compared: CreativeCompared | null;
  status: CreativeVerdictStatus;
  leader: string | null;
  z: number | null;
  label: string;
} {
  const named = stats.filter((stat) => stat.key && stat.clicks > 0);
  const compared: CreativeCompared = named.some((stat) => stat.ftds > 0) ? "ftd_per_click" : "reg_per_click";
  if (named.length === 0) {
    return {
      compared: null,
      status: "no_creatives",
      leader: null,
      z: null,
      label:
        "No creative id on these clicks. Use the tracking link so the network fills creativeid, or give each creative its own URL with creative=A, creative=B or creative=C.",
    };
  }
  const ranked = [...named].sort((a, b) => {
    const byRate = rate(b, compared) - rate(a, compared);
    if (byRate !== 0) return byRate;
    if (b.clicks !== a.clicks) return b.clicks - a.clicks;
    return (a.key ?? "").localeCompare(b.key ?? "");
  });
  const leader = ranked[0]!;
  const basis = comparedLabel(compared);
  if (ranked.length < 2) {
    return {
      compared,
      status: "need_second_creative",
      leader: leader.key,
      z: null,
      label: `Leader on ${basis}. A second creative with clicks is needed before the z-test can compare them.`,
    };
  }
  const next = ranked[1]!;
  if (leader.clicks < CREATIVE_MIN_CLICKS || next.clicks < CREATIVE_MIN_CLICKS) {
    return {
      compared,
      status: "not_enough_clicks",
      leader: leader.key,
      z: null,
      label: `Leader on ${basis}. The z-test waits until both creatives have at least ${CREATIVE_MIN_CLICKS} clicks (now ${leader.clicks} and ${next.clicks}).`,
    };
  }
  const x1 = successes(leader, compared);
  const x2 = successes(next, compared);
  const p = (x1 + x2) / (leader.clicks + next.clicks);
  const expectedOk =
    leader.clicks * p >= MIN_EXPECTED &&
    next.clicks * p >= MIN_EXPECTED &&
    leader.clicks * (1 - p) >= MIN_EXPECTED &&
    next.clicks * (1 - p) >= MIN_EXPECTED;
  if (!expectedOk) {
    return {
      compared,
      status: "not_enough_events",
      leader: leader.key,
      z: null,
      label: `Leader on ${basis}. Both creatives have at least ${CREATIVE_MIN_CLICKS} clicks. The z-test waits until each has about ${MIN_EXPECTED} expected ${eventWord(compared)}.`,
    };
  }
  const z = twoProportionZ(x1, leader.clicks, x2, next.clicks);
  if (z == null) {
    return {
      compared,
      status: "not_enough_events",
      leader: leader.key,
      z: null,
      label: `Leader on ${basis}. Both creatives have at least ${CREATIVE_MIN_CLICKS} clicks. The z-test waits until the rates differ enough to measure.`,
    };
  }
  const shown = round4(z);
  if (z >= CREATIVE_Z_THRESHOLD) {
    return {
      compared,
      status: "significant",
      leader: leader.key,
      z: shown,
      label: `Leader on ${basis}. Two-proportion z-test versus the next creative is ${shown.toFixed(2)}, above ${CREATIVE_Z_THRESHOLD} (95% confidence).`,
    };
  }
  return {
    compared,
    status: "not_significant",
    leader: leader.key,
    z: shown,
    label: `Leader on ${basis}. Two-proportion z-test versus the next creative is ${shown.toFixed(2)}, below ${CREATIVE_Z_THRESHOLD}, so the lead is too close to call.`,
  };
}

function revenueFields(stat: CreativeStat): Pick<CreativeReportRow, "revenue_cents" | "revenue_currency" | "revenue_by_currency"> {
  const by = stat.revenue_by_currency ?? null;
  const parts = by ? Object.entries(by).filter(([, cents]) => cents !== 0) : [];
  if (parts.length > 1) {
    return { revenue_cents: 0, revenue_currency: null, revenue_by_currency: Object.fromEntries(parts) };
  }
  if (parts.length === 1) {
    return { revenue_cents: parts[0][1], revenue_currency: parts[0][0], revenue_by_currency: null };
  }
  return {
    revenue_cents: stat.revenue_cents ?? 0,
    revenue_currency: stat.revenue_currency ?? null,
    revenue_by_currency: null,
  };
}

function statRow(stat: CreativeStat, leader: string | null): CreativeReportRow {
  const creative = stat.key;
  return {
    creative,
    label: stat.name || (creative ? creative : "No creative id"),
    clicks: stat.clicks,
    bot_clicks: stat.bot_clicks,
    registrations: stat.registrations,
    ftds: stat.ftds,
    reg_cr: pct(stat.registrations, stat.clicks),
    ftd_cr: pct(stat.ftds, stat.registrations),
    cost_cents: stat.cost_cents,
    currency: stat.cost_currency,
    cost_by_currency: stat.cost_by_currency,
    ...revenueFields(stat),
    name: stat.name ?? null,
    status: stat.status ?? null,
    leader: creative != null && creative === leader,
  };
}

function nonzeroCosts(byCurrency: Record<string, number>): Array<[string, number]> {
  return Object.entries(byCurrency).filter(([, cents]) => cents !== 0);
}

/**
 * Cost label for one grouped creative.
 * `cost_currency` is the traffic-source currency. A missing field means that
 * column is not on this build yet, so the row keeps its current currency.
 * Several cost currencies stay split: the cents are not added and not converted.
 */
export function costFromGrouped(row: GroupedCreativeRow): {
  cost_cents: number;
  cost_currency: string | null;
  cost_by_currency: Record<string, number> | null;
} {
  const hasCostField = Object.prototype.hasOwnProperty.call(row, "cost_currency")
    || Object.prototype.hasOwnProperty.call(row, "cost_by_currency");
  if (!hasCostField) {
    return {
      cost_cents: row.metrics.cost_cents,
      cost_currency: row.currency || "USD",
      cost_by_currency: null,
    };
  }
  const code = typeof row.cost_currency === "string" ? row.cost_currency.trim().toUpperCase() : "";
  if (code) {
    return { cost_cents: row.metrics.cost_cents, cost_currency: code, cost_by_currency: null };
  }
  const by = row.cost_by_currency ?? {};
  const nonzero = nonzeroCosts(by);
  if (nonzero.length === 1) {
    return { cost_cents: nonzero[0][1], cost_currency: nonzero[0][0], cost_by_currency: null };
  }
  if (nonzero.length > 1) {
    return { cost_cents: 0, cost_currency: null, cost_by_currency: Object.fromEntries(nonzero) };
  }
  const codes = Object.keys(by);
  if (codes.length === 1) {
    return { cost_cents: by[codes[0]] ?? 0, cost_currency: codes[0], cost_by_currency: null };
  }
  return { cost_cents: 0, cost_currency: null, cost_by_currency: null };
}

/** One code when every creative shares it. Null when the costs must not share a label. */
export function sharedCostCurrency(stats: CreativeStat[]): string | null {
  if (stats.length === 0) return "USD";
  const codes = new Set(stats.map((stat) => stat.cost_currency));
  if (codes.size !== 1) return null;
  return [...codes][0] ?? null;
}

export function statsFromGrouped(rows: GroupedCreativeRow[]): { stats: CreativeStat[]; currency: string | null } {
  const stats = rows.map((row) => ({
    key: row.key,
    clicks: Math.max(0, row.metrics.clicks - row.bot_clicks),
    bot_clicks: row.bot_clicks,
    registrations: row.events.registration ?? 0,
    ftds: row.events.ftd ?? 0,
    ...costFromGrouped(row),
    revenue_by_currency: row.revenue_by_currency ?? {},
  }));
  return { stats, currency: sharedCostCurrency(stats) };
}

export function buildCreativeReport(input: {
  campaignId: string;
  token: SourceToken | undefined;
  stats: CreativeStat[];
  currency: string | null;
}): CreativeReport {
  if (!input.token && input.stats.length === 0) {
    return {
      campaign_id: input.campaignId,
      slot: null,
      param: null,
      macro: null,
      manual_param: "creative",
      currency: input.currency,
      compared: null,
      verdict: {
        leader: null,
        status: "no_token",
        z: null,
        min_clicks: CREATIVE_MIN_CLICKS,
        threshold: CREATIVE_Z_THRESHOLD,
        label:
          "This traffic source has no Creative parameter on a free sub id (sub1–sub10). Add a parameter named Creative, stored as creativeid. For a manual A/B test, set each creative's landing URL to creative=A, creative=B or creative=C.",
      },
      rows: [],
    };
  }
  const judged = judgeCreatives(input.stats);
  if (judged.status === "no_creatives" && input.stats.some((stat) => stat.name)) {
    judged.label = "No clicks on these creatives in this period. Paste each creative's tracking link into the traffic source.";
  }
  const rows = input.stats
    .map((stat) => statRow(stat, judged.leader))
    .sort((a, b) => Number(b.leader) - Number(a.leader) || b.clicks - a.clicks || a.label.localeCompare(b.label));
  return {
    campaign_id: input.campaignId,
    slot: input.token?.slot ?? null,
    param: input.token?.param ?? null,
    macro: input.token?.macro ?? null,
    manual_param: "creative",
    currency: input.stats.length > 0 ? sharedCostCurrency(input.stats) : input.currency,
    compared: judged.compared,
    verdict: {
      leader: judged.leader,
      status: judged.status,
      z: judged.z,
      min_clicks: CREATIVE_MIN_CLICKS,
      threshold: CREATIVE_Z_THRESHOLD,
      label: judged.label,
    },
    rows,
  };
}
