import { eventCostCents } from "../../shared/event-cost";
import type { CampaignColumnKey } from "./campaign-columns";

export type SortDirection = "asc" | "desc";

/** One campaigns-table row, reduced to the values a header can sort. Null means the cell is empty or n/a. */
export type CampaignSortRow = {
  id: string;
  name: string;
  status: string;
  createdAt: number;
  brand: string;
  source: string;
  clicks: number | null;
  registrations: number | null;
  ftd: number | null;
  conversions: number | null;
  revenueCents: number | null;
  costCents: number | null;
  spendEurCents: number | null;
  spendUsdCents: number | null;
  impressions: number | null;
  profitCents: number | null;
  roi: number | null;
};

/**
 * Cost and profit that can be sorted as one number.
 * A mixed-currency cost has no single currency, so it sorts as missing.
 * Mixed-currency profit is already null on metrics.profit_cents.
 */
export function sortableCostAndProfit(
  report: {
    cost_currency: string | null;
    metrics: { cost_cents: number; profit_cents: number | null };
  } | null | undefined,
): { costCents: number | null; profitCents: number | null } {
  if (!report) return { costCents: null, profitCents: null };
  return {
    costCents: report.cost_currency == null ? null : report.metrics.cost_cents,
    profitCents: report.metrics.profit_cents,
  };
}

const NUMERIC = new Set<CampaignColumnKey>([
  "created",
  "clicks",
  "registrations",
  "ftd",
  "conversions",
  "revenue",
  "cost",
  "spendEur",
  "regCost",
  "ftdCost",
  "spendUsd",
  "impressions",
  "profit",
  "roi",
]);

/** Numbers open high-to-low. Names open A-to-Z. */
export function defaultSortDirection(key: CampaignColumnKey): SortDirection {
  return NUMERIC.has(key) ? "desc" : "asc";
}

export function compareCampaignRows(
  a: CampaignSortRow,
  b: CampaignSortRow,
  key: CampaignColumnKey,
  direction: SortDirection,
): number {
  const primary = NUMERIC.has(key)
    ? compareNumber(numericValue(a, key), numericValue(b, key), direction)
    : compareText(textValue(a, key), textValue(b, key), direction);
  if (primary !== 0) return primary;
  return a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
}

function numericValue(row: CampaignSortRow, key: CampaignColumnKey): number | null {
  switch (key) {
    case "created":
      return row.createdAt;
    case "clicks":
      return row.clicks;
    case "registrations":
      return row.registrations;
    case "ftd":
      return row.ftd;
    case "conversions":
      return row.conversions;
    case "revenue":
      return row.revenueCents;
    case "cost":
      return row.costCents;
    case "spendEur":
      return row.spendEurCents;
    case "spendUsd":
      return row.spendUsdCents;
    case "regCost":
      return eventCostCents(row.spendEurCents, row.registrations ?? 0);
    case "ftdCost":
      return eventCostCents(row.spendEurCents, row.ftd ?? 0);
    case "impressions":
      return row.impressions;
    case "profit":
      return row.profitCents;
    case "roi":
      return row.roi;
    default:
      return null;
  }
}

function textValue(row: CampaignSortRow, key: CampaignColumnKey): string {
  switch (key) {
    case "status":
      return row.status;
    case "campaign":
      return row.name;
    case "brand":
      return row.brand;
    case "id":
      return row.id;
    case "source":
      return row.source;
    default:
      return "";
  }
}

/** Missing numbers stay at the bottom in both directions. */
function compareNumber(a: number | null, b: number | null, direction: SortDirection): number {
  if (a == null && b == null) return 0;
  if (a == null) return 1;
  if (b == null) return -1;
  return direction === "asc" ? a - b : b - a;
}

/** Blank text stays at the bottom in both directions. */
function compareText(a: string, b: string, direction: SortDirection): number {
  const aEmpty = a.trim() === "";
  const bEmpty = b.trim() === "";
  if (aEmpty && bEmpty) return 0;
  if (aEmpty) return 1;
  if (bEmpty) return -1;
  const diff = a.localeCompare(b, undefined, { sensitivity: "base", numeric: true });
  return direction === "asc" ? diff : -diff;
}
