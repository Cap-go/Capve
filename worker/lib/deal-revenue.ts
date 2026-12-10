/**
 * Revenue for one conversion.
 *
 * Precedence (one rule): a postback payout greater than zero is the revenue,
 * in the postback currency. When that payout is missing or zero, revenue is
 * the brand deal for the conversion's event (ftd or registration) whose period
 * covers the conversion's account-timezone day, in the deal currency. With no
 * covering deal, revenue stays zero in the postback currency.
 *
 * The brand is the click's offer when a path recorded one, otherwise the
 * campaign's selected offer, otherwise the single brand whose offer URL token
 * matches the campaign destination. A token shared by two brands matches neither.
 *
 * Days use the same fixed UTC offset as report date buckets
 * (worker/lib/timezone.ts): the offset at the start of the report range, or
 * at "now" when the range is open. EUR and USD are never added together.
 * revshare_bps is reserved and is not read here.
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

/** Brand of a click's offer, a campaign's offer, or a unique destination-URL match. */
export function conversionBrandIdSql(alias = "cv"): string {
  return `COALESCE(
    (SELECT o.brand_id FROM clicks cl
       JOIN offers o ON o.id = cl.offer_id
      WHERE cl.id = ${alias}.click_id AND o.brand_id IS NOT NULL),
    (SELECT o.brand_id FROM programs pr
       JOIN offers o ON o.id = pr.offer_id
      WHERE pr.id = ${alias}.program_id AND o.brand_id IS NOT NULL),
    (SELECT CASE WHEN COUNT(DISTINCT o.brand_id) = 1 THEN MIN(o.brand_id) END
       FROM programs pr
       JOIN offers o ON o.user_id = pr.user_id
        AND o.brand_id IS NOT NULL
        AND o.url_token IS NOT NULL
        AND o.url_token = pr.destination_token
      WHERE pr.id = ${alias}.program_id AND pr.destination_token IS NOT NULL)
  )`;
}

/**
 * Brand for a conversion query that already joins its click, without scanning clicks again.
 * The click offer wins; otherwise the campaign offer or a unique destination token.
 */
export function joinedConversionBrandIdSql(clickAlias: string, conversionAlias: string): string {
  return `COALESCE(
    (SELECT o.brand_id FROM offers o WHERE o.id = ${clickAlias}.offer_id AND o.brand_id IS NOT NULL),
    (SELECT o.brand_id FROM programs pr
       JOIN offers o ON o.id = pr.offer_id
      WHERE pr.id = ${conversionAlias}.program_id AND o.brand_id IS NOT NULL),
    (SELECT CASE WHEN COUNT(DISTINCT o.brand_id) = 1 THEN MIN(o.brand_id) END
       FROM programs pr
       JOIN offers o ON o.user_id = pr.user_id
        AND o.brand_id IS NOT NULL
        AND o.url_token IS NOT NULL
        AND o.url_token = pr.destination_token
      WHERE pr.id = ${conversionAlias}.program_id AND pr.destination_token IS NOT NULL)
  )`;
}

/**
 * Same resolution when the conversion query already joins clicks `c` and programs `p`.
 * The click offer wins; a direct campaign then uses its selected offer or URL token.
 */
export function joinedBrandIdSql(clickAlias = "c", programAlias = "p"): string {
  return `COALESCE(
    (SELECT o.brand_id FROM offers o WHERE o.id = ${clickAlias}.offer_id AND o.brand_id IS NOT NULL),
    (SELECT o.brand_id FROM offers o WHERE o.id = ${programAlias}.offer_id AND o.brand_id IS NOT NULL),
    (SELECT CASE WHEN COUNT(DISTINCT o.brand_id) = 1 THEN MIN(o.brand_id) END
       FROM offers o
      WHERE o.user_id = ${programAlias}.user_id
        AND o.brand_id IS NOT NULL
        AND o.url_token IS NOT NULL
        AND ${programAlias}.destination_token IS NOT NULL
        AND o.url_token = ${programAlias}.destination_token)
  )`;
}

function dealMatchSql(daySql: string, alias: string, brandIdSql: string): string {
  return `d2.brand_id = ${brandIdSql}
    AND d2.event_type = ${alias}.event
    AND ${alias}.event IN (${DEAL_EVENTS_SQL})
    AND d2.effective_from <= ${daySql}
    AND (d2.effective_to IS NULL OR d2.effective_to >= ${daySql})`;
}

/** Cents: postback payout when it is greater than zero, otherwise the covering brand deal. */
export function effectiveRevenueCentsSql(
  offsetMinutes: number | undefined,
  alias = "cv",
  brandIdSql = conversionBrandIdSql(alias),
): string {
  const day = conversionDaySql(offsetMinutes, alias);
  return `CASE
    WHEN ${alias}.amount_cents > 0 THEN ${alias}.amount_cents
    ELSE COALESCE((
      SELECT d2.amount_cents FROM deals d2
      WHERE ${dealMatchSql(day, alias, brandIdSql)}
      ORDER BY d2.effective_from DESC
      LIMIT 1
    ), ${alias}.amount_cents)
  END`;
}

/** Currency of effectiveRevenueCentsSql. Deal currency only when the deal fills a zero payout. */
export function effectiveRevenueCurrencySql(
  offsetMinutes: number | undefined,
  alias = "cv",
  brandIdSql = conversionBrandIdSql(alias),
): string {
  const day = conversionDaySql(offsetMinutes, alias);
  const posted = `UPPER(COALESCE(NULLIF(TRIM(${alias}.currency), ''), 'USD'))`;
  return `CASE
    WHEN ${alias}.amount_cents > 0 THEN ${posted}
    ELSE COALESCE((
      SELECT UPPER(d2.currency) FROM deals d2
      WHERE ${dealMatchSql(day, alias, brandIdSql)}
      ORDER BY d2.effective_from DESC
      LIMIT 1
    ), ${posted})
  END`;
}
