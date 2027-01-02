import type { EventMetrics } from "./lib/metrics";
export type EmailBinding = {
  send: (message: {
    to: string;
    from: string;
    subject: string;
    html?: string;
    text?: string;
  }) => Promise<{ messageId: string }>;
};

export type Env = {
  /** Optional Workers AI binding. Never called without campaign opt-in. */
  AI?: { run: (model: string, input: Record<string, unknown>) => Promise<unknown> };
  BILLING_ENABLED?: string;
  ONBOARDING_EMAILS_ENABLED?: string;
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  STRIPE_PRICE_TEST?: string;
  STRIPE_PRICE_STARTER?: string;
  STRIPE_PRICE_PRO?: string;
  STRIPE_PRICE_STARTER_ANNUAL?: string;
  STRIPE_PRICE_PRO_ANNUAL?: string;
  /** Optional grandfathered Stripe Price IDs mapped to plans in webhooks. */
  STRIPE_PRICE_STARTER_LEGACY?: string;
  STRIPE_PRICE_PRO_LEGACY?: string;
  STRIPE_PORTAL_CONFIGURATION?: string;
  STRIPE_AUTOMATIC_TAX?: string;
  BENTO_SITE_UUID?: string;
  BENTO_PUBLISHABLE_KEY?: string;
  BENTO_SECRET_KEY?: string;
  DB: D1Database;
  /** Workers Analytics Engine dataset for hot 90-day click analytics. */
  CLICKS_AE?: AnalyticsEngineDataset;
  COST_WORK?: Queue<"drain">;
  /** R2 bucket for lossless >90-day daily rollups and compressed raw click archives. */
  CLICKS_ARCHIVE?: R2Bucket;
  /** Cloudflare account ID for querying Workers Analytics Engine SQL API. */
  CF_ACCOUNT_ID?: string;
  /** Secret: Cloudflare API token with Account Analytics: Read permission for WAE SQL API. */
  CF_ANALYTICS_API_TOKEN?: string;
  /** WAE dataset name used in SQL queries; defaults to 'capve_clicks'. */
  CLICKS_AE_DATASET?: string;
  /** Days kept in the hot WAE tier before preferring R2 archives (default 90). */
  CLICK_HOT_DAYS?: string;
  /** Local dev & Vitest only: set to 'true' to run the in-memory WAE emulator when CF_ANALYTICS_API_TOKEN is unset. Never set in production. */
  LOCAL_WAE_EMULATOR?: string;
  ASSETS?: Fetcher;
  APP_URL: string;
  AUTH_SECRET: string;
  /** Optional dedicated HMAC secret for signed click IDs and LP tokens; falls back to AUTH_SECRET. */
  CLICK_SIGNING_SECRET?: string;
  /** Optional comma-separated retired click-signing secrets kept for verifying outstanding click IDs during key rotation. */
  CLICK_SIGNING_PREVIOUS_SECRETS?: string;
  EMAIL?: EmailBinding;
  EMAIL_FROM?: string;
  PLATFORM_ADMIN_EMAILS?: string;
  /** Workers Rate Limiting bindings for /api/auth; missing = no limit (tests, old installs). */
  AUTH_IP_LIMITER?: RateLimit;
  AUTH_EMAIL_LIMITER?: RateLimit;
  /** Seconds to cache read-only analytics/report responses per account; unset/0 = disabled. */
  REPORT_CACHE_TTL_SECONDS?: string;
  /** Max D1 calls per report request; defaults to 850 (Workers Paid). Set e.g. 35 on Workers Free (50-query limit). */
  REPORT_MAX_D1_QUERIES?: string;
  /**
   * Automatic tracking domain setup (Cloudflare for SaaS custom hostnames); all three are needed,
   * otherwise domains are set up by hand. See docs/tracking-domains.md.
   */
  TRACKING_DOMAIN_ZONE_ID?: string;
  /** Secret: API token with SSL and Certificates Edit on that zone. */
  TRACKING_DOMAIN_API_TOKEN?: string;
  /** Hostname customers point their CNAME at (the zone's fallback origin), e.g. domains.capve.app. */
  TRACKING_DOMAIN_CNAME_TARGET?: string;
};

export type User = {
  id: string;
  email: string;
  name: string | null;
  email_verified: number;
  is_platform_admin: number;
  session_version: number;
  created_at: number;
};

export type Program = {
  id: string;
  user_id: string;
  name: string;
  slug: string;
  api_key: string;
  destination_url: string | null;
  /** Offer whose brand deal prices direct-link conversions. Null when unset. */
  offer_id: string | null;
  /** 1 when the offer was chosen on the campaign. 0 follows the destination URL. */
  offer_locked: number;
  /** Brand for list/filter; inferred unless brand_locked. */
  brand_id: string | null;
  /** 1 when the user set brand_id (including explicit none). Auto-link skips these. */
  brand_locked: number;
  /** Display name of brand_id when joined; null when unbranded or not selected. */
  brand_name?: string | null;
  campaign_key: string | null;
  group_id: string | null;
  traffic_source_id: string | null;
  tags: string | null;
  status: string;
  lenient_postbacks: number;
  created_at: number;
  /**
   * Present on GET /api/programs only. External advertising-platform campaign ids
   * linked for this Capve campaign (traffic_source_campaign_mapping). Empty when none.
   */
  linked_external_campaign_ids?: string[];
  /** Present on GET /api/programs only. Cost/status API provider id when configured. */
  source_api_provider?: string | null;
  /** Present on GET /api/programs only. Human-readable provider name, or null. */
  source_api_provider_name?: string | null;
};

export type Click = {
  id: string;
  program_id: string;
  affiliate_id: string;
  ip: string | null;
  user_agent: string | null;
  created_at: number;
};

export type ClickLogRow = Click & {
  affiliate_name: string;
  affiliate_code: string;
  converted: boolean;
};

export type Conversion = {
  id: string;
  program_id: string;
  affiliate_id: string;
  click_id: string | null;
  order_id: string;
  amount_cents: number;
  status: string;
  status2: string | null;
  event: string | null;
  currency: string;
  warning_flags: string | null;
  created_at: number;
};

export type ConversionLogRow = Conversion & {
  affiliate_name: string;
  affiliate_code: string;
  /** Report revenue: postback payout when it is greater than zero, otherwise the offer deal. */
  revenue_cents: number;
  revenue_currency: string;
};

export type Affiliate = {
  id: string;
  program_id: string;
  name: string;
  code: string;
  created_at: number;
};

export type AffiliateStats = Affiliate & {
  /** All clicks, bots included. */
  clicks: number;
  /** Bot clicks (excluded from CR). */
  bots: number;
  /** Distinct converted clicks + click-less conversions (events do not add up). */
  conversions: number;
  /** Revenue in `currency` only. */
  revenue_cents: number;
  /** Percent, capped at 100. */
  conversion_rate: number;
  /** Approved conversions per event (registration, ftd, ...). */
  events: Record<string, number>;
  event_metrics: Record<string, EventMetrics>;
  revenue_by_currency: Record<string, number>;
};

export type ProgramStats = {
  program: Program;
  totals: {
    /** All clicks, bots included. */
    clicks: number;
    /** Bot clicks (excluded from CR). */
    bots: number;
    conversions: number;
    revenue_cents: number;
    conversion_rate: number;
    events: Record<string, number>;
    event_metrics: Record<string, EventMetrics>;
    revenue_by_currency: Record<string, number>;
  };
  /** Currency of every `revenue_cents` field (most used currency). */
  currency: string;
  affiliates: AffiliateStats[];
};
