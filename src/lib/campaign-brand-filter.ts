/** Campaigns list brand filter. Prefer per-account localStorage keys. */
import {
  accountScopedStorageKey,
  idListFilterPayload,
  idListFromStorage,
  matchesIdListFilter,
  sanitizeIdListFilter,
} from "./campaign-checkbox-filter";

export const CAMPAIGN_BRAND_FILTER_KEY = "capve_campaigns_brand";

/** Sentinel for campaigns with no brand. Stored alongside real brand ids. */
export const NO_BRAND_FILTER = "__none__";

export type CampaignBrandFilter = string[];

/** Storage key for one account. Falls back to the legacy global key when accountId is missing. */
export function campaignBrandFilterStorageKey(accountId: string | null | undefined): string {
  return accountScopedStorageKey(CAMPAIGN_BRAND_FILTER_KEY, accountId);
}

/**
 * Empty array means All (no filter). Unknown values are dropped.
 * `__none__` means include unbranded campaigns.
 */
export function campaignBrandFromStorage(raw: string | null): CampaignBrandFilter {
  return idListFromStorage(raw);
}

export function campaignBrandFilterPayload(selected: CampaignBrandFilter): string {
  return idListFilterPayload(selected);
}

/**
 * Keep `__none__` and brand ids that exist for this account. Drops deleted / other-account ids
 * so the filter button never shows a raw id and the list does not hide every campaign.
 */
export function sanitizeCampaignBrandFilter(
  selected: CampaignBrandFilter,
  brandIds: Iterable<string>,
): CampaignBrandFilter {
  return sanitizeIdListFilter(selected, brandIds, NO_BRAND_FILTER);
}

/** True when the campaign matches the active brand filter (empty = All). */
export function campaignMatchesBrandFilter(
  program: { brand_id: string | null },
  selected: CampaignBrandFilter,
): boolean {
  return matchesIdListFilter(program.brand_id, selected, NO_BRAND_FILTER);
}
