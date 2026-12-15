/** Campaigns list brand filter. Same browser storage pattern as the status filter. */
export const CAMPAIGN_BRAND_FILTER_KEY = "capve_campaigns_brand";

/** Sentinel for campaigns with no brand. Stored alongside real brand ids. */
export const NO_BRAND_FILTER = "__none__";

export type CampaignBrandFilter = string[];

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

/** True when the campaign matches the active brand filter (empty = All). */
export function campaignMatchesBrandFilter(
  program: { brand_id: string | null },
  selected: CampaignBrandFilter,
): boolean {
  if (selected.length === 0) return true;
  if (!program.brand_id) return selected.includes(NO_BRAND_FILTER);
  return selected.includes(program.brand_id);
}
