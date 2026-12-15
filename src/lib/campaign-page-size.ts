/** Campaigns list page size preference in browser storage, alongside status and column prefs. */
export const CAMPAIGN_PAGE_SIZES = [25, 50, 100] as const;

export type CampaignPageSize = (typeof CAMPAIGN_PAGE_SIZES)[number];

export const DEFAULT_CAMPAIGN_PAGE_SIZE: CampaignPageSize = 25;
export const CAMPAIGN_PAGE_SIZE_KEY = "capve_campaigns_page_size";

export function campaignPageSizeFromStorage(raw: string | null): CampaignPageSize {
  if (!raw) return DEFAULT_CAMPAIGN_PAGE_SIZE;
  const parsed = Number(raw);
  return (CAMPAIGN_PAGE_SIZES as readonly number[]).includes(parsed)
    ? (parsed as CampaignPageSize)
    : DEFAULT_CAMPAIGN_PAGE_SIZE;
}
