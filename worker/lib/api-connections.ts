import { COST_PROVIDERS } from "../cron/cost-providers";
import type { SourceSettingsRow } from "../db/sources";
import { publicSettings } from "../db/sources";
import type { Deal } from "../db/deals";
import { inferNetworkId } from "./network-infer";
import { findNetworkTemplate } from "./source-templates";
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

export type BrandPostbackUrl = {
  event: string;
  label: string;
  url: string;
};

export type BrandNetworkApi = {
  /** Capve has no affiliate-network reporting API yet — always false. */
  supported: false;
  message: string;
};

export type BrandConnection = {
  id: string;
  name: string;
  click_id_param: string | null;
  /** Affiliate network display name when known, else null. */
  network_name: string | null;
  /** Always unsupported until Capve adds network API credentials. */
  network_api: BrandNetworkApi;
  postback_url: string;
  /** Ready-to-paste incoming postbacks (at least registration and FTD). */
  postback_urls: BrandPostbackUrl[];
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

export function brandEventLabel(event: string): string {
  if (event === "ftd") return "FTD";
  if (event === "registration") return "Registration";
  return event;
}

/** Pick the network click macro (and display name) for a brand's incoming postbacks. */
export function resolveBrandClickMacro(input: {
  click_id_param: string | null;
  network_names?: Array<string | null | undefined>;
  offer_urls?: Array<string | null | undefined>;
}): { click_macro: string; network_name: string | null; template_id: string | null } {
  const networkId = inferNetworkId({
    urls: input.offer_urls,
    names: input.network_names,
  });
  if (networkId) {
    const template = findNetworkTemplate(networkId);
    if (template) {
      return {
        click_macro: template.click_macro,
        network_name: template.name,
        template_id: template.id,
      };
    }
  }
  const names = [...new Set((input.network_names ?? []).map((name) => name?.trim()).filter(Boolean))] as string[];
  // Brand click_id_param is the offer query key; use it as `{param}` when no network template matched.
  const clickMacro =
    input.click_id_param && /^[A-Za-z0-9_.-]{1,64}$/.test(input.click_id_param)
      ? `{${input.click_id_param}}`
      : "{click_id}";
  return {
    click_macro: clickMacro,
    network_name: names.length === 1 ? names[0]! : names[0] ?? null,
    template_id: null,
  };
}

/** Events with a dedicated pasteable URL: registration + FTD, then other open deal events. */
export function brandPostbackEvents(deals: Array<{ event_type: string }>): string[] {
  const events = ["registration", "ftd"];
  for (const deal of deals) {
    if (deal.event_type === "revshare") continue;
    if (!events.includes(deal.event_type)) events.push(deal.event_type);
  }
  return events;
}

export function brandPostbackUrls(
  appUrl: string,
  opts: {
    postbackKey?: string | null;
    clickMacro: string;
    events?: string[];
    includePayout?: boolean;
    payoutMacro?: string;
    statusMacro?: string;
  },
): BrandPostbackUrl[] {
  const events = opts.events ?? ["registration", "ftd"];
  return events.map((event) => ({
    event,
    label: brandEventLabel(event),
    url: buildPostbackUrl(appUrl, {
      postbackKey: opts.postbackKey ?? undefined,
      clickMacro: opts.clickMacro,
      includePayout: opts.includePayout !== false,
      includeStatus: Boolean(opts.statusMacro),
      payoutMacro: opts.payoutMacro,
      statusMacro: opts.statusMacro,
      event,
    }),
  }));
}

export function buildBrandConnection(input: {
  id: string;
  name: string;
  click_id_param: string | null;
  appUrl: string;
  postbackKey?: string | null;
  last_postback_at: number | null;
  deals: Deal[];
  network_names?: Array<string | null | undefined>;
  offer_urls?: Array<string | null | undefined>;
  now?: number;
}): BrandConnection {
  const now = input.now ?? Date.now();
  const open = input.deals.filter((deal) => deal.effective_to == null);
  const resolved = resolveBrandClickMacro({
    click_id_param: input.click_id_param,
    network_names: input.network_names,
    offer_urls: input.offer_urls,
  });
  const template = resolved.template_id ? findNetworkTemplate(resolved.template_id) : undefined;
  const postback_url = accountPostbackUrl(input.appUrl, input.postbackKey);
  const postback_urls = brandPostbackUrls(input.appUrl, {
    postbackKey: input.postbackKey,
    clickMacro: resolved.click_macro,
    events: brandPostbackEvents(open),
    includePayout: template ? template.include_payout !== false : true,
    payoutMacro: template?.payout_macro,
    statusMacro: template?.status_macro,
  });
  const networkLabel =
    resolved.template_id === "generic" || !resolved.network_name ? null : resolved.network_name;
  return {
    id: input.id,
    name: input.name,
    click_id_param: input.click_id_param,
    network_name: networkLabel,
    network_api: {
      supported: false,
      message: networkLabel
        ? `Not supported yet for ${networkLabel}`
        : "Not supported yet for this affiliate network",
    },
    postback_url,
    postback_urls,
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

/** Always builds from APP_URL — never from the request Host. */
export function accountPostbackUrl(appUrl: string, postbackKey: string | null | undefined): string {
  return buildPostbackUrl(appUrl, postbackKey ? { postbackKey } : undefined);
}
