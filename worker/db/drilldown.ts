import {
  D1QueryBudget,
  TIME_DIMENSIONS,
  applyGroupedCrossCurrencyProfit,
  getGroupedReport,
  prepareGroupedReportContext,
  withProfit,
  type GroupDimension,
  type GroupedReportOptions,
  type GroupedReportRow,
} from "./reports";
import { computeEventMetrics, computeMetrics } from "../lib/metrics";
import { finalizeCost } from "../../shared/currency";

export const MAX_DRILLDOWN_LEVELS = 4;

export type DrilldownNode = GroupedReportRow & {
  dimension: GroupDimension;
  /** Keys from the first level down to this node. */
  path: Array<string | null>;
  children: DrilldownNode[];
};

/** Parses a composite key/label (JSON array) produced by `then_by`. */
function parseTuple(value: string | null, size: number): Array<string | null> {
  if (size === 1) return [value];
  try {
    const parsed = JSON.parse(value ?? "[]") as unknown[];
    return Array.from({ length: size }, (_, i) =>
      parsed[i] == null ? null : String(parsed[i]),
    );
  } catch {
    return Array.from({ length: size }, () => null);
  }
}

function serializeTuple(values: Array<string | null>): string | null {
  return values.length === 1 ? (values[0] ?? null) : JSON.stringify(values);
}

/**
 * Rolls up deepest-level grouped rows into an ancestor level (`size < dimensions.length`)
 * in memory so multi-level drilldowns scan the clicks table ONCE instead of N times.
 */
function rollUpLevel(
  deepRows: GroupedReportRow[],
  rawCostTotals: ReadonlyMap<string, Record<string, number>>,
  deepSize: number,
  targetSize: number,
  rootDimension: GroupDimension,
): GroupedReportRow[] {
  type Acc = {
    key: string | null;
    label: string | null;
    clicks: number;
    unique_clicks: number;
    bot_clicks: number;
    lp_clicks: number;
    leads: number;
    currency: string;
    revenue_by_currency: Record<string, number>;
    cost_by_currency: Record<string, number>;
    events: Record<string, { count: number; revenue_cents: number }>;
  };
  const groups = new Map<string, Acc>();
  for (const row of deepRows) {
    const keys = parseTuple(row.key, deepSize).slice(0, targetSize);
    const labels = parseTuple(row.label, deepSize).slice(0, targetSize);
    const key = serializeTuple(keys);
    const label = serializeTuple(labels);
    const mapKey = key ?? "\u0000";
    let acc = groups.get(mapKey);
    if (!acc) {
      acc = {
        key,
        label,
        clicks: 0,
        unique_clicks: 0,
        bot_clicks: 0,
        lp_clicks: 0,
        leads: 0,
        currency: row.currency,
        revenue_by_currency: {},
        cost_by_currency: {},
        events: {},
      };
      groups.set(mapKey, acc);
    }
    acc.clicks += row.metrics.clicks;
    acc.unique_clicks += row.unique_clicks;
    acc.bot_clicks += row.bot_clicks;
    acc.lp_clicks += row.metrics.lp_clicks;
    acc.leads += row.metrics.leads;
    for (const [cur, cents] of Object.entries(row.revenue_by_currency)) {
      acc.revenue_by_currency[cur] = (acc.revenue_by_currency[cur] ?? 0) + cents;
    }
    for (const [cur, cents] of Object.entries(rawCostTotals.get(row.key ?? "\u0000") ?? row.cost_by_currency)) {
      acc.cost_by_currency[cur] = (acc.cost_by_currency[cur] ?? 0) + cents;
    }
    for (const [ev, em] of Object.entries(row.event_metrics)) {
      const target = (acc.events[ev] ??= { count: 0, revenue_cents: 0 });
      target.count += em.count;
      target.revenue_cents += em.revenue_cents;
    }
  }
  const rows: GroupedReportRow[] = [...groups.values()].map((acc) => {
    const cost = finalizeCost(acc.cost_by_currency);
    const base = computeMetrics({
      clicks: acc.clicks,
      bot_clicks: acc.bot_clicks,
      lp_clicks: acc.lp_clicks,
      leads: acc.leads,
      revenue_cents: acc.revenue_by_currency[acc.currency] ?? 0,
      cost_cents: cost.cost_cents,
    });
    const profit = withProfit(
      base,
      acc.revenue_by_currency,
      cost.cost_by_currency,
      cost.cost_currency ?? "USD",
    );
    return {
      key: acc.key,
      label: acc.label ?? acc.key ?? "(none)",
      unique_clicks: acc.unique_clicks,
      bot_clicks: acc.bot_clicks,
      metrics: profit.metrics,
      events: Object.fromEntries(Object.entries(acc.events).map(([ev, e]) => [ev, e.count])),
      event_metrics: computeEventMetrics(acc.events, acc.clicks - acc.bot_clicks, cost.cost_cents),
      currency: acc.currency,
      revenue_by_currency: acc.revenue_by_currency,
      cost_currency: cost.cost_currency,
      cost_by_currency: cost.cost_by_currency,
      profit_by_currency: profit.profit_by_currency,
    };
  });
  if (TIME_DIMENSIONS.has(rootDimension)) {
    return rows.sort((a, b) => (a.key ?? "").localeCompare(b.key ?? ""));
  }
  return rows.sort((a, b) => b.metrics.clicks - a.metrics.clicks || b.metrics.leads - a.metrics.leads);
}

/**
 * Multi-level report (campaign → sub1 → country → offer). Executes ONE grouped scan at the
 * deepest dimension tuple and rolls up parent levels in memory so D1 only scans clicks once
 * regardless of drilldown depth. `limit` caps children per parent (sorted like grouped reports).
 */
export async function getDrilldownReport(
  db: D1Database,
  userId: string,
  dimensions: GroupDimension[],
  options: GroupedReportOptions,
  limit = 50,
): Promise<DrilldownNode[]> {
  if (dimensions.length === 0) return [];

  // Share one D1QueryBudget across the click scan(s) and per-level FX queries so combined
  // calls stay strictly under Cloudflare D1's 1,000-query invocation limit.
  // When a secondary level is a time dimension (e.g. `date,hour`), one click's postbacks can
  // span multiple child buckets so DISTINCT conversion counts cannot be summed across children;
  // fall back to exact per-level SQL queries for those rare time-split drilldowns.
  const canRollUp = !dimensions.slice(1).some((d) => TIME_DIMENSIONS.has(d));
  const budget = options.query_budget ?? new D1QueryBudget();
  const deepOptions: GroupedReportOptions = {
    ...options,
    then_by: dimensions.slice(1),
  };
  const ctx = await prepareGroupedReportContext(db, userId, deepOptions, budget, dimensions[0]);
  if (ctx.programIds.length === 0) return [];
  budget.assertAvailable((canRollUp ? 1 : dimensions.length) * ctx.perLevelCalls);

  const levels: GroupedReportRow[][] = [];
  if (canRollUp) {
    const rawCostTotals = new Map<string, Record<string, number>>();
    const deepRows = await getGroupedReport(db, userId, dimensions[0], {
      ...deepOptions,
      preloaded_program_ids: ctx.programIds,
      preloaded_click_bounds: ctx.bounds,
      preloaded_click_plan: ctx.clickPlan,
      preloaded_cost_currencies: ctx.costCurrencies,
      query_budget: budget,
      raw_cost_totals: rawCostTotals,
      defer_cross_currency_profit: true,
    });

    for (let depth = 0; depth < dimensions.length; depth++) {
      const levelRows =
        depth === dimensions.length - 1
          ? deepRows
          : rollUpLevel(deepRows, rawCostTotals, dimensions.length, depth + 1, dimensions[0]);
      if (!options.defer_cross_currency_profit) {
        await applyGroupedCrossCurrencyProfit(
          db,
          userId,
          dimensions[0],
          levelRows,
          { ...options, then_by: dimensions.slice(1, depth + 1) },
          budget,
        );
      }
      levels.push(levelRows);
    }
  } else {
    for (let depth = 0; depth < dimensions.length; depth++) {
      levels.push(
        await getGroupedReport(db, userId, dimensions[0], {
          ...options,
          then_by: dimensions.slice(1, depth + 1),
          preloaded_program_ids: ctx.programIds,
          preloaded_click_bounds: ctx.bounds,
          preloaded_click_plan: ctx.clickPlan,
          preloaded_cost_currencies: ctx.costCurrencies,
          query_budget: budget,
        }),
      );
    }
  }

  const roots: DrilldownNode[] = [];
  let parents = new Map<string, DrilldownNode[]>([["[]", roots]]);

  levels.forEach((rows, depth) => {
    const size = depth + 1;
    const next = new Map<string, DrilldownNode[]>();
    for (const row of rows) {
      const keys = parseTuple(row.key, size);
      const siblings = parents.get(JSON.stringify(keys.slice(0, depth)));
      if (!siblings || siblings.length >= limit) continue;
      const key = keys[depth];
      const label = size === 1 ? row.label : parseTuple(row.label, size)[depth];
      const node: DrilldownNode = {
        ...row,
        key,
        label: label ?? key ?? "(none)",
        dimension: dimensions[depth],
        path: keys,
        children: [],
      };
      siblings.push(node);
      next.set(JSON.stringify(keys), node.children);
    }
    parents = next;
  });

  sortTimeLevels(roots);
  return roots;
}

/** Time levels (hour, weekday…) read in order; other levels keep the by-clicks order. */
function sortTimeLevels(nodes: DrilldownNode[]): void {
  if (nodes.length && TIME_DIMENSIONS.has(nodes[0].dimension)) {
    nodes.sort((a, b) => (a.key ?? "").localeCompare(b.key ?? ""));
  }
  for (const node of nodes) sortTimeLevels(node.children);
}
