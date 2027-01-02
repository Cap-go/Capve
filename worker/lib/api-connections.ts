import { COST_PROVIDERS } from "../cron/cost-providers";
import type { SourceSettingsRow } from "../db/sources";
import { publicSettings } from "../db/sources";
import type { Deal } from "../db/deals";
import { buildPostbackUrl } from "./urls";

export type ConnectionCredential = {
  id: "api_key" | "status_api_key";
  label: string;
  /** Plain-language description of what this credential powers. */
  powers: string;
  status: "saved" | "missing";
  /** When true, a missing value blocks spend or status sync for this source. */
  required: boolean;
};

export type ConnectionWarning = {
  source_id: string;
  source_name: string;
  message: string;
};

export type SourceConnection = {
  id: string;
  name: string;
  template: string | null;
  api_provider: string | null;
  provider_name: string | null;
  has_api_integration: boolean;
  linked_campaign_ids: number;
  credentials: ConnectionCredential[];
  spend_sync: { last_at: number | null; last_error: string | null };
  status_sync: { last_at: number | null; last_error: string | null };
  traffic_source_href: string;
};

export type BrandConnection = {
  id: string;
  name: string;
  click_id_param: string | null;
  postback_url: string;
  last_postback_at: number | null;
  received_recently: boolean;
  deals_in_effect: Array<{
    event_type: string;
    amount_cents: number;
    currency: string;
    revshare_bps: number | null;
  }>;
};

export type ApiConnectionsSummary = {
  missing_required: boolean;
  warnings: ConnectionWarning[];
  sources: SourceConnection[];
  brands: BrandConnection[];
  postback_url: string;
};

const RECENT_MS = 7 * 24 * 60 * 60 * 1000;

/** Brand last-postback lookup only scans conversions in this window (index-friendly). */
export const BRAND_POSTBACK_LOOKBACK_MS = 30 * 24 * 60 * 60 * 1000;

/** Earliest `conversions.created_at` included in brand last-postback aggregation. */
export function brandPostbackSince(now = Date.now()): number {
  return now - BRAND_POSTBACK_LOOKBACK_MS;
}

/**
 * Latest conversion per brand for an account, limited to recent rows so the
 * `idx_conversions_program_created (program_id, created_at)` path stays selective.
 */
export const BRAND_LAST_POSTBACK_SQL = `SELECT COALESCE(p.brand_id, o.brand_id) AS brand_id, MAX(cv.created_at) AS last_at
         FROM conversions cv
         JOIN programs p ON p.id = cv.program_id
         LEFT JOIN offers o ON o.id = p.offer_id
         WHERE p.user_id = ?
           AND cv.created_at >= ?
           AND COALESCE(p.brand_id, o.brand_id) IS NOT NULL
         GROUP BY COALESCE(p.brand_id, o.brand_id)`;

function providerName(provider: string | null): string | null {
  if (!provider) return null;
  return COST_PROVIDERS[provider]?.name ?? provider;
}

export function credentialsForSource(input: {
  api_provider: string | null;
  has_api_key: boolean;
  has_status_api_key: boolean;
  linked_campaign_ids: number;
}): ConnectionCredential[] {
  const provider = input.api_provider;
  if (!provider || !COST_PROVIDERS[provider]) return [];

  const info = COST_PROVIDERS[provider];
  const creds: ConnectionCredential[] = [
    {
      id: "api_key",
      label: info.key_label,
      powers:
        provider === "propellerads"
          ? "Imports spend; keeps campaign Active/Paused in sync"
          : "Imports spend",
      status: input.has_api_key ? "saved" : "missing",
      required: true,
    },
  ];

  if (provider === "adcash") {
    creds.push({
      id: "status_api_key",
      label: "Client API token",
      powers: "Keeps campaign Active/Paused in sync",
      status: input.has_status_api_key ? "saved" : "missing",
      // Status sync only applies when external campaign ids are linked.
      required: input.linked_campaign_ids > 0,
    });
  }

  return creds;
}

export function warningsForSource(
  source: { id: string; name: string },
  credentials: ConnectionCredential[],
): ConnectionWarning[] {
  const warnings: ConnectionWarning[] = [];
  for (const credential of credentials) {
    if (!credential.required || credential.status !== "missing") continue;
    if (credential.id === "status_api_key") {
      warnings.push({
        source_id: source.id,
        source_name: source.name,
        message: `${source.name}: Client API token missing, so campaign status won't sync`,
      });
      continue;
    }
    warnings.push({
      source_id: source.id,
      source_name: source.name,
      message: `${source.name}: ${credential.label} missing, so spend won't import`,
    });
  }
  return warnings;
}

export function buildSourceConnection(input: {
  id: string;
  name: string;
  settings: SourceSettingsRow | null;
  linked_campaign_ids: number;
}): SourceConnection {
  const publicView = publicSettings(input.settings, input.id);
  const credentials = credentialsForSource({
    api_provider: publicView.api_provider,
    has_api_key: publicView.has_api_key,
    has_status_api_key: publicView.has_status_api_key,
    linked_campaign_ids: input.linked_campaign_ids,
  });
  return {
    id: input.id,
    name: input.name,
    template: publicView.template,
    api_provider: publicView.api_provider,
    provider_name: providerName(publicView.api_provider),
    has_api_integration: credentials.length > 0,
    linked_campaign_ids: input.linked_campaign_ids,
    credentials,
    spend_sync: {
      last_at: publicView.last_sync_at,
      last_error: publicView.last_sync_error,
    },
    status_sync: {
      last_at: publicView.last_status_sync_at,
      last_error: publicView.last_status_sync_error,
    },
    traffic_source_href: `/app/traffic-sources?source=${encodeURIComponent(input.id)}`,
  };
}

export function buildBrandConnection(input: {
  id: string;
  name: string;
  click_id_param: string | null;
  postback_url: string;
  last_postback_at: number | null;
  deals: Deal[];
  now?: number;
}): BrandConnection {
  const now = input.now ?? Date.now();
  const open = input.deals.filter((deal) => deal.effective_to == null);
  return {
    id: input.id,
    name: input.name,
    click_id_param: input.click_id_param,
    postback_url: input.postback_url,
    last_postback_at: input.last_postback_at,
    received_recently: input.last_postback_at != null && now - input.last_postback_at <= RECENT_MS,
    deals_in_effect: open.map((deal) => ({
      event_type: deal.event_type,
      amount_cents: deal.amount_cents,
      currency: deal.currency,
      revshare_bps: deal.revshare_bps,
    })),
  };
}

export function accountPostbackUrl(appUrl: string, postbackKey: string | null | undefined): string {
  return buildPostbackUrl(appUrl, postbackKey ? { postbackKey } : undefined);
}
