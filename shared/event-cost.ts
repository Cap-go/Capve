/** Shown when Spend € is missing or the event count is 0. */
export const MISSING_EVENT_COST = "–";

export const REG_COST_FORMULA =
  "Reg cost = Spend € ÷ registrations. A dash means Spend € is missing or registrations are 0. The total row is total Spend € ÷ total registrations, not the average of the rows.";

export const FTD_COST_FORMULA =
  "FTD cost = Spend € ÷ FTD. A dash means Spend € is missing or FTD is 0. The total row is total Spend € ÷ total FTD, not the average of the rows.";

/**
 * Spend € per event, in euro cents.
 * Null when Spend € is missing or the count is 0. A reported zero spend stays €0.00.
 */
export function eventCostCents(spendEurCents: number | null | undefined, count: number): number | null {
  if (spendEurCents == null || !Number.isFinite(spendEurCents) || !Number.isFinite(count) || count <= 0) {
    return null;
  }
  return Math.round(spendEurCents / count);
}

export type SpendCount = {
  spendEurCents: number | null;
  count: number;
};

/**
 * Total row. Sum Spend € (rows with no import stay out of the numerator) and divide by
 * the sum of counts (those rows still count). Not the average of each row's cost.
 */
export function totalEventCostCents(rows: SpendCount[]): number | null {
  let spend: number | null = null;
  let count = 0;
  for (const row of rows) {
    count += row.count;
    if (row.spendEurCents != null) spend = (spend ?? 0) + row.spendEurCents;
  }
  return eventCostCents(spend, count);
}

/** CSV cell: euros with 2 decimals, or empty when the cost is a dash. */
export function formatEventCostAmount(cents: number | null): string {
  return cents == null ? "" : (cents / 100).toFixed(2);
}
