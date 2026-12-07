/** Dash used when a count was never imported (impressions). */
export const BLANK_COUNT = "–";

export type CountReport = {
  metrics: { clicks: number; leads: number };
  events?: { registration?: number; ftd?: number } | null;
  impressions?: number | null;
};

export type CampaignCountTotals = {
  clicks: number;
  registrations: number;
  ftd: number;
  conversions: number;
  /** Null when no campaign in the set imported impressions. */
  impressions: number | null;
};

/**
 * Sum count columns for the campaigns in the current view.
 * Pass the campaigns that remain after status and search filters, not one page.
 * Each report is already limited to the selected date range.
 * Campaigns with no report yet are skipped. Money is not summed here.
 */
export function campaignCountTotals(
  campaigns: ReadonlyArray<{ id: string }>,
  reports: ReadonlyMap<string, CountReport>,
): CampaignCountTotals {
  let clicks = 0;
  let registrations = 0;
  let ftd = 0;
  let conversions = 0;
  let impressions: number | null = null;
  for (const campaign of campaigns) {
    const report = reports.get(campaign.id);
    if (!report) continue;
    clicks += report.metrics.clicks;
    registrations += report.events?.registration ?? 0;
    ftd += report.events?.ftd ?? 0;
    conversions += report.metrics.leads;
    if (report.impressions != null) impressions = (impressions ?? 0) + report.impressions;
  }
  return { clicks, registrations, ftd, conversions, impressions };
}

export type ReportCountRow = {
  clicks: number;
  lpClicks: number;
  conversions: number;
  uniqueClicks?: number;
  botClicks?: number;
  events?: Record<string, number> | null;
};

export type ReportCountTotals = {
  clicks: number;
  lpClicks: number;
  conversions: number;
  uniqueClicks: number;
  botClicks: number;
  events: Record<string, number>;
};

/** Sum count columns on a campaign or grouped report. Rates (CR, CTR, EPC, CPC) are not added. */
export function sumReportCounts(rows: readonly ReportCountRow[]): ReportCountTotals {
  const events: Record<string, number> = {};
  let clicks = 0;
  let lpClicks = 0;
  let conversions = 0;
  let uniqueClicks = 0;
  let botClicks = 0;
  for (const row of rows) {
    clicks += row.clicks;
    lpClicks += row.lpClicks;
    conversions += row.conversions;
    uniqueClicks += row.uniqueClicks ?? 0;
    botClicks += row.botClicks ?? 0;
    for (const [name, count] of Object.entries(row.events ?? {})) {
      events[name] = (events[name] ?? 0) + count;
    }
  }
  return { clicks, lpClicks, conversions, uniqueClicks, botClicks, events };
}

/** Integer counts with thousands separators, matching the campaign table. */
export function formatCount(value: number): string {
  return Math.trunc(value).toLocaleString("en-US");
}

export function formatImportedCount(value: number | null): string {
  return value == null ? BLANK_COUNT : formatCount(value);
}
