import type { TrackedClick } from "./queries";

/** Single-query lookups for the public tracking hot path (/r, /lp). */

export type AffiliateLinkTarget = {
  affiliate_id: string;
  affiliate_code: string;
  id: string;
  user_id: string;
  destination_url: string | null;
  campaign_key: string | null;
  status: string;
  traffic_source_id: string | null;
  /** traffic_sources.cost_type ('cpc' | 'cpm' | 'cpa' | null), for zero-D1-write click cost snapshotting. */
  source_cost_type: string | null;
  /** traffic_sources.default_cost_cents (null when no source). */
  source_default_cost_cents: number | null;
  /** traffic_source_settings.tokens JSON of the campaign's source (null = none). */
  source_tokens: string | null;
  /** traffic_source_settings.template, so only PropellerAds tokens are rewritten. */
  source_template: string | null;
  /** Campaign's custom tracking domain hostname (null = APP_URL). */
  tracking_hostname: string | null;
  /** Brand click-id query key (null when unbranded or unset). */
  brand_click_id_param: string | null;
};

/** Affiliate link code → affiliate + campaign in one round trip. */
export async function getAffiliateLinkTarget(db: D1Database, code: string) {
  return db
    .prepare(
      `SELECT a.id AS affiliate_id, a.code AS affiliate_code,
        p.id, p.user_id, p.destination_url, p.campaign_key, p.status,
        p.traffic_source_id,
        ts.cost_type AS source_cost_type, ts.default_cost_cents AS source_default_cost_cents,
        tss.tokens AS source_tokens, tss.template AS source_template,
        td.hostname AS tracking_hostname,
        b.click_id_param AS brand_click_id_param
       FROM affiliates a
       JOIN programs p ON p.id = a.program_id
       LEFT JOIN traffic_sources ts ON ts.id = p.traffic_source_id
       LEFT JOIN traffic_source_settings tss ON tss.traffic_source_id = p.traffic_source_id
       LEFT JOIN tracking_domains td ON td.id = p.tracking_domain_id AND td.user_id = p.user_id
       LEFT JOIN brands b ON b.id = p.brand_id
       WHERE a.code = ?`,
    )
    .bind(code)
    .first<AffiliateLinkTarget>();
}

/** Campaign key → campaign + its "c_{key}" traffic affiliate (null before the first click). */
export async function getCampaignLinkTarget(db: D1Database, campaignKey: string) {
  return db
    .prepare(
      `SELECT p.id, p.user_id, p.destination_url, p.campaign_key, p.status,
        p.traffic_source_id,
        ts.cost_type AS source_cost_type, ts.default_cost_cents AS source_default_cost_cents,
        tss.tokens AS source_tokens, tss.template AS source_template,
        td.hostname AS tracking_hostname,
        b.click_id_param AS brand_click_id_param,
        a.id AS affiliate_id, a.code AS affiliate_code
       FROM programs p
       LEFT JOIN traffic_sources ts ON ts.id = p.traffic_source_id
       LEFT JOIN traffic_source_settings tss ON tss.traffic_source_id = p.traffic_source_id
       LEFT JOIN tracking_domains td ON td.id = p.tracking_domain_id AND td.user_id = p.user_id
       LEFT JOIN brands b ON b.id = p.brand_id
       LEFT JOIN affiliates a ON a.program_id = p.id AND a.code = 'c_' || ?
       WHERE p.campaign_key = ?`,
    )
    .bind(campaignKey, campaignKey)
    .first<{
      id: string;
      user_id: string;
      destination_url: string | null;
      campaign_key: string | null;
      status: string;
      traffic_source_id: string | null;
      source_cost_type: string | null;
      source_default_cost_cents: number | null;
      source_tokens: string | null;
      source_template: string | null;
      tracking_hostname: string | null;
      brand_click_id_param: string | null;
      affiliate_id: string | null;
      affiliate_code: string | null;
    }>();
}

export type LpClickTarget = TrackedClick & {
  ip: string | null;
  user_agent: string | null;
  continent: string | null;
  region: string | null;
  city: string | null;
  isp: string | null;
  language: string | null;
  connection: string | null;
  referrer_domain: string | null;
  creative_id: string | null;
  device_type: string | null;
  os: string | null;
  browser: string | null;
  asn: number | null;
  is_unique: number;
  is_bot: number;
  traffic_source_id: string | null;
  program_user_id: string;
  program_status: string;
  campaign_key: string | null;
  affiliate_code: string | null;
  offer_url: string | null;
  brand_click_id_param: string | null;
};

/**
 * Click + campaign + affiliate code + offer URL in one round trip. The offer must
 * belong to the campaign owner, so only configured offer URLs are ever targets.
 */
export async function getLpClickTarget(db: D1Database, clickId: string) {
  return db
    .prepare(
      `SELECT c.id, c.program_id, c.affiliate_id, c.path_id, c.lander_id, c.offer_id,
        c.ip, c.user_agent, c.external_id, c.country, c.continent, c.region, c.city, c.isp, c.language, c.connection,
        c.referrer_domain, c.asn, c.device_type, c.os, c.browser, c.creative_id,
        c.sub1, c.sub2, c.sub3, c.sub4, c.sub5, c.sub6, c.sub7, c.sub8, c.sub9, c.sub10,
        c.is_unique, c.is_bot, c.lp_clicked_at, c.created_at,
        p.user_id AS program_user_id, p.status AS program_status, p.campaign_key, c.traffic_source_id,
        a.code AS affiliate_code,
        o.url AS offer_url,
        b.click_id_param AS brand_click_id_param
       FROM converted_clicks c
       JOIN programs p ON p.id = c.program_id
       LEFT JOIN affiliates a ON a.id = c.affiliate_id
       LEFT JOIN offers o ON o.id = c.offer_id AND o.user_id = p.user_id
       LEFT JOIN brands b ON b.id = p.brand_id
       WHERE c.id = ?`,
    )
    .bind(clickId)
    .first<LpClickTarget>();
}

export type SignedLpTarget = {
  program_id: string;
  program_status: string;
  campaign_key: string | null;
  traffic_source_id: string | null;
  affiliate_code: string | null;
  offer_url: string | null;
  brand_click_id_param: string | null;
};

/**
 * Resolves campaign, affiliate code, and owner-scoped offer URL for a tokenless `/lp/{click_id}`
 * request carrying a verified signed `clk_w_...` ID in WAE mode (no `clicks` row in D1).
 */
export async function getSignedLpTarget(
  db: D1Database,
  programId: string,
  affiliateId: string,
  offerId: string,
) {
  return db
    .prepare(
      `SELECT p.id AS program_id, p.status AS program_status, p.campaign_key, p.traffic_source_id,
        a.code AS affiliate_code,
        o.url AS offer_url,
        b.click_id_param AS brand_click_id_param
       FROM programs p
       JOIN affiliates a ON a.id = ? AND a.program_id = p.id
       JOIN offers o ON o.id = ? AND o.user_id = p.user_id
       LEFT JOIN brands b ON b.id = p.brand_id
       WHERE p.id = ?`,
    )
    .bind(affiliateId, offerId, programId)
    .first<SignedLpTarget>();
}
