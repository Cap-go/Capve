/** Campaigns list status filter. Same browser storage as the column layout, not an account setting. */
export const CAMPAIGN_STATUS_FILTER_KEY = "capve_campaigns_status";

const SAVED_STATUSES = new Set(["active", "paused"]);

/** Empty string is All. Unknown values fall back to All so a bad write cannot hide every row. */
export type CampaignStatusFilter = "" | "active" | "paused";

export function campaignStatusFromStorage(raw: string | null): CampaignStatusFilter {
  if (raw && SAVED_STATUSES.has(raw)) return raw as CampaignStatusFilter;
  return "";
}
