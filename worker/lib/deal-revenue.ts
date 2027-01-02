/**
 * Revenue for one conversion.
 *
 * CPA (FTD or registration, no RS %): a postback payout greater than zero is
 * the revenue, in the postback currency. When that payout is missing or zero,
 * revenue is the brand deal for that event whose period covers the conversion's
 * account-timezone day, in the deal currency.
 *
 * Revenue Share % (event_type revshare, or RS % on an FTD deal): apply RS % to
 * the postback amount (deposit / NGR) in the postback currency. A pure RS deal
 * covers any event that is not priced by CPA rules above. Hybrid FTD + RS %
 * stores the fixed FTD and the RS % on the ftd deal: on an ftd conversion,
 * revenue is the fixed FTD plus RS % of the postback amount when the amount is
 * greater than zero and the currencies match (omitted postback currency is
 * USD). When the amount is missing or zero, or the currencies differ, only the
 * fixed FTD counts, in the deal currency. On other events with an amount,
 * hybrid RS % behaves like a pure RS deal.
 *
 * The brand is the click's offer when a path recorded one, otherwise the
 * campaign's selected offer. A destination-URL token matches only when the
 * campaign offer is unlocked (`offer_locked = 0`). A locked empty offer skips
 * the token match. When none of those resolve, the campaign's explicit brand
 * (`programs.brand_id`, including a locked brand) is the final fallback. A
 * token shared by two brands matches neither.
 *
 * Days use the same fixed UTC offset as report date buckets
 * (worker/lib/timezone.ts): the offset at the start of the report range, or
 * at "now" when the range is open. EUR and USD are never added together.
 *
 * Covering deals are read in one correlated subquery (at most one open row per
 * event type for a day) so report SQL stays small enough for workerd.
 */

function tzModifier(offsetMinutes: number | undefined): string {
  const minutes = Math.trunc(Number(offsetMinutes) || 0);
  return minutes ? `, '${minutes > 0 ? "+" : "-"}${Math.abs(minutes)} minutes'` : "";
}

/** Account-timezone calendar day of a conversion, as YYYY-MM-DD. */
export function conversionDaySql(offsetMinutes: number | undefined, alias = "cv"): string {
  const tz = tzModifier(offsetMinutes);
  return `strftime('%Y-%m-%d', ${alias}.created_at / 1000, 'unixepoch'${tz})`;
}

/**
 * One brand when every offer sharing this campaign's destination token belongs to it.
 * Skipped when the campaign offer is locked, including an explicit "None".
 */
function unlockedDestinationBrandByIdSql(programIdExpr: string): string {
  return `(SELECT CASE WHEN COUNT(DISTINCT o.brand_id) = 1 THEN MIN(o.brand_id) END
     FROM programs pr
     JOIN offers o ON o.user_id = pr.user_id
      AND o.brand_id IS NOT NULL
      AND o.url_token IS NOT NULL
      AND o.url_token = pr.destination_token
    WHERE pr.id = ${programIdExpr}
      AND pr.offer_locked = 0
      AND pr.destination_token IS NOT NULL)`;
}

/** Same match when the campaign row is already in the query. */
function unlockedDestinationBrandSql(programAlias: string): string {
  return `(SELECT CASE WHEN COUNT(DISTINCT o.brand_id) = 1 THEN MIN(o.brand_id) END
     FROM offers o
    WHERE ${programAlias}.offer_locked = 0
      AND ${programAlias}.destination_token IS NOT NULL
      AND o.user_id = ${programAlias}.user_id
      AND o.brand_id IS NOT NULL
      AND o.url_token IS NOT NULL
      AND o.url_token = ${programAlias}.destination_token)`;
}

/** Explicit campaign brand (`programs.brand_id`), used only after offer/token resolution. */
function programBrandByIdSql(programIdExpr: string): string {
  return `(SELECT pr.brand_id FROM programs pr WHERE pr.id = ${programIdExpr} AND pr.brand_id IS NOT NULL)`;
}

/**
 * Brand of a click's offer (primary key on converted_clicks.id), then the campaign offer,
 * then an unlocked destination-URL match, then the campaign's explicit brand.
 */
export function conversionBrandIdSql(alias = "cv"): string {
  return `COALESCE(
    (SELECT o.brand_id FROM converted_clicks cl
       JOIN offers o ON o.id = cl.offer_id
      WHERE cl.id = ${alias}.click_id AND o.brand_id IS NOT NULL),
    (SELECT o.brand_id FROM programs pr
       JOIN offers o ON o.id = pr.offer_id
      WHERE pr.id = ${alias}.program_id AND o.brand_id IS NOT NULL),
    ${unlockedDestinationBrandByIdSql(`${alias}.program_id`)},
    ${programBrandByIdSql(`${alias}.program_id`)}
  )`;
}

/**
 * Brand for a conversion query that already joins its click, without scanning clicks again.
 * The click offer wins; otherwise the campaign offer, unlocked destination token, then brand_id.
 */
export function joinedConversionBrandIdSql(clickAlias: string, conversionAlias: string): string {
  return `COALESCE(
    (SELECT o.brand_id FROM offers o WHERE o.id = ${clickAlias}.offer_id AND o.brand_id IS NOT NULL),
    (SELECT o.brand_id FROM programs pr
       JOIN offers o ON o.id = pr.offer_id
      WHERE pr.id = ${conversionAlias}.program_id AND o.brand_id IS NOT NULL),
    ${unlockedDestinationBrandByIdSql(`${conversionAlias}.program_id`)},
    ${programBrandByIdSql(`${conversionAlias}.program_id`)}
  )`;
}

/**
 * Same resolution when the conversion query already joins clicks and programs.
 * The click offer wins; a direct campaign then uses its selected offer or, when unlocked, its URL token,
 * then the campaign's explicit brand.
 */
export function joinedBrandIdSql(clickAlias = "c", programAlias = "p"): string {
  return `COALESCE(
    (SELECT o.brand_id FROM offers o WHERE o.id = ${clickAlias}.offer_id AND o.brand_id IS NOT NULL),
    (SELECT o.brand_id FROM offers o WHERE o.id = ${programAlias}.offer_id AND o.brand_id IS NOT NULL),
    ${unlockedDestinationBrandSql(programAlias)},
    ${programAlias}.brand_id
  )`;
}

/**
 * Brand hint for one campaigns-list row. Path revenue is priced from the click offer
 * in the report query, so this does not read clicks or conversions. Explicit brand_id is last.
 */
export function campaignListBrandIdSql(programAlias = "p"): string {
  return `COALESCE(
    (SELECT o.brand_id FROM offers o WHERE o.id = ${programAlias}.offer_id AND o.brand_id IS NOT NULL),
    ${unlockedDestinationBrandSql(programAlias)},
    ${programAlias}.brand_id
  )`;
}

/** Share of postback cents: integer basis points (2500 = 25%). */
export function revshareCentsSql(amountExpr: string, bpsExpr: string): string {
  return `((${amountExpr}) * (${bpsExpr})) / 10000`;
}

/**
 * One covering-deal scan for the conversion day. At most one open deal exists per
 * event type, so MAX(CASE …) picks that row's fields without nested brand lookups.
 */
function coveringDealsSelectSql(
  daySql: string,
  brandIdSql: string,
  selectExpr: string,
): string {
  return `(
    SELECT ${selectExpr}
    FROM deals d2
    WHERE d2.brand_id = ${brandIdSql}
      AND d2.event_type IN ('ftd', 'registration', 'revshare')
      AND d2.effective_from <= ${daySql}
      AND (d2.effective_to IS NULL OR d2.effective_to >= ${daySql})
  )`;
}

function dealFieldMaxSql(eventType: "ftd" | "registration" | "revshare", field: string): string {
  return `MAX(CASE WHEN d2.event_type = '${eventType}' THEN d2.${field} END)`;
}

/**
 * Cents of report revenue for one conversion.
 * See file header for CPA, RS %, and hybrid FTD + RS % precedence.
 */
export function effectiveRevenueCentsSql(
  offsetMinutes: number | undefined,
  alias = "cv",
  brandIdSql = conversionBrandIdSql(alias),
): string {
  const day = conversionDaySql(offsetMinutes, alias);
  const posted = `${alias}.amount_cents`;
  const postedCur = `UPPER(COALESCE(NULLIF(TRIM(${alias}.currency), ''), 'USD'))`;
  const ftdAmount = dealFieldMaxSql("ftd", "amount_cents");
  const ftdCurrency = dealFieldMaxSql("ftd", "currency");
  const ftdRs = dealFieldMaxSql("ftd", "revshare_bps");
  const regAmount = dealFieldMaxSql("registration", "amount_cents");
  const pureRs = dealFieldMaxSql("revshare", "revshare_bps");
  const rsBps = `COALESCE(${pureRs}, ${ftdRs})`;
  const share = revshareCentsSql(posted, ftdRs);
  const anyShare = revshareCentsSql(posted, rsBps);

  return `COALESCE(${coveringDealsSelectSql(day, brandIdSql, `CASE
    WHEN ${alias}.event = 'ftd' AND ${ftdRs} IS NOT NULL THEN
      CASE
        WHEN ${posted} > 0 AND ${postedCur} = UPPER(${ftdCurrency}) THEN ${ftdAmount} + ${share}
        ELSE COALESCE(${ftdAmount}, 0)
      END
    WHEN ${alias}.event = 'registration' THEN
      CASE
        WHEN ${posted} > 0 THEN ${posted}
        ELSE COALESCE(${regAmount}, ${posted})
      END
    WHEN ${alias}.event = 'ftd' AND ${ftdAmount} IS NOT NULL THEN
      CASE
        WHEN ${posted} > 0 THEN ${posted}
        ELSE ${ftdAmount}
      END
    WHEN ${posted} > 0 AND ${rsBps} IS NOT NULL THEN ${anyShare}
    ELSE ${posted}
  END`)}, ${posted})`;
}

/** Currency of effectiveRevenueCentsSql. */
export function effectiveRevenueCurrencySql(
  offsetMinutes: number | undefined,
  alias = "cv",
  brandIdSql = conversionBrandIdSql(alias),
): string {
  const day = conversionDaySql(offsetMinutes, alias);
  const posted = `${alias}.amount_cents`;
  const postedCur = `UPPER(COALESCE(NULLIF(TRIM(${alias}.currency), ''), 'USD'))`;
  const ftdAmount = dealFieldMaxSql("ftd", "amount_cents");
  const ftdCurrency = dealFieldMaxSql("ftd", "currency");
  const ftdRs = dealFieldMaxSql("ftd", "revshare_bps");
  const regCurrency = dealFieldMaxSql("registration", "currency");
  const pureRs = dealFieldMaxSql("revshare", "revshare_bps");
  const rsBps = `COALESCE(${pureRs}, ${ftdRs})`;

  return `COALESCE(${coveringDealsSelectSql(day, brandIdSql, `CASE
    WHEN ${alias}.event = 'ftd' AND ${ftdRs} IS NOT NULL THEN
      COALESCE(UPPER(${ftdCurrency}), ${postedCur})
    WHEN ${alias}.event = 'registration' THEN
      CASE
        WHEN ${posted} > 0 THEN ${postedCur}
        ELSE COALESCE(UPPER(${regCurrency}), ${postedCur})
      END
    WHEN ${alias}.event = 'ftd' AND ${ftdAmount} IS NOT NULL THEN
      CASE
        WHEN ${posted} > 0 THEN ${postedCur}
        ELSE COALESCE(UPPER(${ftdCurrency}), ${postedCur})
      END
    WHEN ${posted} > 0 AND ${rsBps} IS NOT NULL THEN ${postedCur}
    ELSE ${postedCur}
  END`)}, ${postedCur})`;
}
