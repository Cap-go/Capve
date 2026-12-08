/**
 * Revenue for one conversion.
 *
 * Precedence (one rule): a postback payout greater than zero is the revenue,
 * in the postback currency. When that payout is missing or zero, revenue is
 * the offer deal for the conversion's event (ftd or registration) whose period
 * covers the conversion's account-timezone day, in the deal currency. With no
 * covering deal, revenue stays zero in the postback currency.
 *
 * Days use the same fixed UTC offset as report date buckets
 * (worker/lib/timezone.ts): the offset at the start of the report range, or
 * at "now" when the range is open. EUR and USD are never added together.
 */

const DEAL_EVENTS_SQL = "'ftd', 'registration'";

function tzModifier(offsetMinutes: number | undefined): string {
  const minutes = Math.trunc(Number(offsetMinutes) || 0);
  return minutes ? `, '${minutes > 0 ? "+" : "-"}${Math.abs(minutes)} minutes'` : "";
}

/** Account-timezone calendar day of a conversion, as YYYY-MM-DD. */
export function conversionDaySql(offsetMinutes: number | undefined, alias = "cv"): string {
  const tz = tzModifier(offsetMinutes);
  return `strftime('%Y-%m-%d', ${alias}.created_at / 1000, 'unixepoch'${tz})`;
}

function dealMatchSql(daySql: string, alias: string, offerIdSql: string): string {
  return `d2.offer_id = ${offerIdSql}
    AND d2.event_type = ${alias}.event
    AND ${alias}.event IN (${DEAL_EVENTS_SQL})
    AND d2.effective_from <= ${daySql}
    AND (d2.effective_to IS NULL OR d2.effective_to >= ${daySql})`;
}

/** Cents: postback payout when it is greater than zero, otherwise the covering deal. */
export function effectiveRevenueCentsSql(
  offsetMinutes: number | undefined,
  alias = "cv",
  offerIdSql = `(SELECT offer_id FROM clicks WHERE id = ${alias}.click_id)`,
): string {
  const day = conversionDaySql(offsetMinutes, alias);
  return `CASE
    WHEN ${alias}.amount_cents > 0 THEN ${alias}.amount_cents
    ELSE COALESCE((
      SELECT d2.amount_cents FROM deals d2
      WHERE ${dealMatchSql(day, alias, offerIdSql)}
      ORDER BY d2.effective_from DESC
      LIMIT 1
    ), ${alias}.amount_cents)
  END`;
}

/** Currency of effectiveRevenueCentsSql. Deal currency only when the deal fills a zero payout. */
export function effectiveRevenueCurrencySql(
  offsetMinutes: number | undefined,
  alias = "cv",
  offerIdSql = `(SELECT offer_id FROM clicks WHERE id = ${alias}.click_id)`,
): string {
  const day = conversionDaySql(offsetMinutes, alias);
  const posted = `UPPER(COALESCE(NULLIF(TRIM(${alias}.currency), ''), 'USD'))`;
  return `CASE
    WHEN ${alias}.amount_cents > 0 THEN ${posted}
    ELSE COALESCE((
      SELECT UPPER(d2.currency) FROM deals d2
      WHERE ${dealMatchSql(day, alias, offerIdSql)}
      ORDER BY d2.effective_from DESC
      LIMIT 1
    ), ${posted})
  END`;
}
