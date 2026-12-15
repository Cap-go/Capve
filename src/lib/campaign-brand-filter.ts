/** Campaigns list brand filter. Prefer per-account localStorage keys. */
export const CAMPAIGN_BRAND_FILTER_KEY = "capve_campaigns_brand";

/** Sentinel for campaigns with no brand. Stored alongside real brand ids. */
export const NO_BRAND_FILTER = "__none__";

export type CampaignBrandFilter = string[];

/** Storage key for one account. Falls back to the legacy global key when accountId is missing. */
export function campaignBrandFilterStorageKey(accountId: string | null | undefined): string {
  const id = accountId?.trim();
  return id ? `${CAMPAIGN_BRAND_FILTER_KEY}:${id}` : CAMPAIGN_BRAND_FILTER_KEY;
}

/**
 * Empty array means All (no filter). Unknown values are dropped.
 * `__none__` means include unbranded campaigns.
 */
export function campaignBrandFromStorage(raw: string | null): CampaignBrandFilter {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((value): value is string => typeof value === "string" && value.length > 0);
  } catch {
    return [];
  }
}

export function campaignBrandFilterPayload(selected: CampaignBrandFilter): string {
  return JSON.stringify(selected);
}

/**
 * Keep `__none__` and brand ids that exist for this account. Drops deleted / other-account ids
 * so the filter button never shows a raw id and the list does not hide every campaign.
 */
export function sanitizeCampaignBrandFilter(
  selected: CampaignBrandFilter,
  brandIds: Iterable<string>,
): CampaignBrandFilter {
  const known = brandIds instanceof Set ? brandIds : new Set(brandIds);
  return selected.filter((id) => id === NO_BRAND_FILTER || known.has(id));
}

/** True when the campaign matches the active brand filter (empty = All). */
export function campaignMatchesBrandFilter(
  program: { brand_id: string | null },
  selected: CampaignBrandFilter,
): boolean {
  if (selected.length === 0) return true;
  if (!program.brand_id) return selected.includes(NO_BRAND_FILTER);
  return selected.includes(program.brand_id);
}
