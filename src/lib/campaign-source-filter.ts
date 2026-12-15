/** Campaigns list traffic-source filter. Prefer per-account localStorage keys. */
import {
  accountScopedStorageKey,
  idListFilterPayload,
  idListFromStorage,
  matchesIdListFilter,
  sanitizeIdListFilter,
} from "./campaign-checkbox-filter";

export const CAMPAIGN_SOURCE_FILTER_KEY = "capve_campaigns_source";

/** Sentinel for campaigns with no traffic source. Stored alongside real source ids. */
export const NO_SOURCE_FILTER = "__none__";

export type CampaignSourceFilter = string[];

/** Storage key for one account. Falls back to the base key when accountId is missing. */
export function campaignSourceFilterStorageKey(accountId: string | null | undefined): string {
  return accountScopedStorageKey(CAMPAIGN_SOURCE_FILTER_KEY, accountId);
}

/**
 * Empty array means All (no filter). Unknown values are dropped.
 * `__none__` means include campaigns without a traffic source.
 */
export function campaignSourceFromStorage(raw: string | null): CampaignSourceFilter {
  return idListFromStorage(raw);
}

export function campaignSourceFilterPayload(selected: CampaignSourceFilter): string {
  return idListFilterPayload(selected);
}

/**
 * Keep `__none__` and source ids that exist for this account. Drops deleted / other-account ids
 * so the filter button never shows a raw id and the list does not hide every campaign.
 */
export function sanitizeCampaignSourceFilter(
  selected: CampaignSourceFilter,
  sourceIds: Iterable<string>,
): CampaignSourceFilter {
  return sanitizeIdListFilter(selected, sourceIds, NO_SOURCE_FILTER);
}

/** True when the campaign matches the active source filter (empty = All). */
export function campaignMatchesSourceFilter(
  program: { traffic_source_id: string | null },
  selected: CampaignSourceFilter,
): boolean {
  return matchesIdListFilter(program.traffic_source_id, selected, NO_SOURCE_FILTER);
}
