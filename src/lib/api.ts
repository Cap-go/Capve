import {
  isSetupGuideSettled,
  resumeGettingStartedOnEntry,
  type OnboardingStatus,
  type OnboardingPreferences,
} from "../../shared/onboarding";
import type { StripeSetupStatus } from "../../shared/stripe-setup";
import type { BillingStatus, PlanId } from "../../shared/billing";
import { moneyEntries } from "../../shared/currency";
import {
  cacheGeneration,
  dedupeInFlight,
  invalidateAccountCache,
  markOnboardingDoneCached,
  markSetupGuideSettledCached,
  readCached,
  writeCached,
  writeCachedUser,
} from "./cache";
import { installPerfInspector, recordApiPerf } from "./perf";
export type TeamRole = "owner" | "admin" | "viewer";

installPerfInspector();

export type User = {
  id: string;
  email: string;
  role?: TeamRole;
  account_id?: string;
  account_email?: string;
  impersonating?: boolean;
  is_platform_admin?: boolean;
  email_verified?: boolean;
};

export type PostbackKey = {
  key: string;
  required: boolean;
  postback_url: string;
};

export type PlatformOverview = {
  users: number;
  programs: number;
  affiliates: number;
  clicks: number | null;
  conversions: number;
  revenue_cents: number;
};

export type PlatformUserRow = {
  id: string;
  email: string;
  name: string | null;
  is_platform_admin: number;
  program_count: number;
  created_at: number;
};

export type TeamMember = {
  id: string;
  owner_user_id: string;
  email: string;
  role: "owner" | "admin" | "viewer";
  created_at: number;
  accepted_at: number | null;
};

export type AuditEntry = {
  id: string;
  actor_email: string;
  action: string;
  created_at: number;
};

export type PendingInvite = {
  id: string;
  owner_user_id: string;
  owner_email: string | null;
  role: "admin" | "viewer";
  created_at: number;
};

export type AppNotification = {
  id: string;
  type: string;
  title: string;
  body: string;
  href: string;
  created_at: number;
  locked: boolean;
  role?: "admin" | "viewer";
  invite_id?: string;
};

export type EntityNote = {
  id: string;
  user_id: string;
  entity_type: "program" | "traffic_source" | "network" | "offer" | "lander" | "group";
  entity_id: string;
  body: string;
  created_at: number;
  updated_at: number;
};

export type Trigger = {
  id: string;
  user_id: string;
  program_id: string | null;
  name: string;
  event: "conversion" | "click";
  action_type: "webhook";
  action_url: string;
  enabled: boolean;
  created_at: number;
};

export type Program = {
  id: string;
  user_id: string;
  name: string;
  slug: string;
  api_key: string;
  destination_url: string | null;
  /** Offer selected for a direct link. Null when unset. */
  offer_id: string | null;
  /** 1 keeps offer_id. 0 matches the destination URL. */
  offer_locked: number;
  /** Brand shown on the campaigns list. Null when unbranded. */
  brand_id: string | null;
  /** 1 when the user set the brand (including none). Auto-link skips these. */
  brand_locked: number;
  /** Display name for brand_id. */
  brand_name: string | null;
  campaign_key: string | null;
  group_id: string | null;
  traffic_source_id: string | null;
  tags: string | null;
  status: string;
  lenient_postbacks: number;
  created_at: number;
  /** External advertising-platform campaign ids linked for this campaign. List endpoint only. */
  linked_external_campaign_ids?: string[];
  /** Cost/status API provider id when the traffic source has one. List endpoint only. */
  source_api_provider?: string | null;
  /** Human-readable advertising platform name. List endpoint only. */
  source_api_provider_name?: string | null;
};

export type TrafficSource = {
  id: string;
  user_id: string;
  name: string;
  cost_type: "cpc" | "cpm" | "cpa";
  default_cost_cents: number;
  postback_percent: number;
  /** ISO code of this source's click cost and imported API spend. */
  currency: string;
  created_at: number;
};

export type AffiliateNetwork = {
  id: string;
  user_id: string;
  name: string;
  created_at: number;
};

/** Outgoing postback on exactly one campaign, traffic source or network. */
export type Postback = {
  id: string;
  user_id: string;
  program_id: string | null;
  traffic_source_id: string | null;
  network_id: string | null;
  /** Conversion event it fires for; null = every conversion. */
  event: string | null;
  url: string;
  created_at: number;
};

/** One outgoing postback attempt (1 = first try, 2 = retry). */
export type PostbackDelivery = {
  id: string;
  postback_id: string;
  conversion_id: string | null;
  url: string;
  status_code: number | null;
  error: string | null;
  attempt: number;
  ok: boolean;
  created_at: number;
};

export type PostbackOwner =
  | { campaign_id: string }
  | { traffic_source_id: string }
  | { network_id: string };

/** Approved conversions per event (registration, ftd, ...). */
export type EventCounts = Record<string, number>;

export type Lander = {
  id: string;
  user_id: string;
  name: string;
  url: string;
  created_at: number;
};

export type Offer = {
  id: string;
  user_id: string;
  network_id: string | null;
  brand_id: string | null;
  brand_name: string | null;
  name: string;
  url: string;
  payout_cents: number;
  created_at: number;
};

export type Brand = {
  id: string;
  user_id: string;
  name: string;
  created_at: number;
  /** Query key Capve appends on redirect when the destination has no click-id macro. */
  click_id_param: string | null;
  deals: Deal[];
};

export type Deal = {
  id: string;
  brand_id: string;
  event_type: "ftd" | "registration" | "revshare" | string;
  amount_cents: number;
  currency: string;
  /** Basis points of revenue share (2500 = 25%). Null on CPA-only deals. */
  revshare_bps: number | null;
  effective_from: string;
  effective_to: string | null;
  note: string | null;
  created_at: number;
  created_by: string;
  created_by_label: string;
};

export type DealChangeInput = {
  event_type: "ftd" | "registration" | "revshare";
  amount_cents: number;
  currency: "USD" | "EUR";
  effective_from: string;
  note?: string;
  revshare_bps?: number | null;
};

export type Group = {
  id: string;
  user_id: string;
  name: string;
  created_at: number;
};

export type ClickLogRow = {
  id: string;
  program_id: string;
  affiliate_id: string;
  ip: string | null;
  user_agent: string | null;
  created_at: number;
  affiliate_name: string;
  affiliate_code: string;
  converted: boolean;
};

export type ConversionLogRow = {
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
  /** Report revenue. Postback payout when it is above zero, otherwise the brand deal. */
  revenue_cents: number;
  revenue_currency: string;
  warning_flags: string | null;
  created_at: number;
  affiliate_name: string;
  affiliate_code: string;
};

export type ProgramTracking = {
  postback_url: string;
  postback_key_required?: boolean;
  campaign_url: string | null;
  offer_url_macro: string;
  redirect_params: string[];
  /** Custom tracking domain used for this campaign's links, if any. */
  tracking_domain?: { id: string; hostname: string } | null;
  /** Inferred network from destination domain (yesplay, tonybet, etc). */
  inferred_network?: string | null;
};

export type RotationMode = "normal" | "smart" | "fix_on" | "top_to_bottom";
export type FlowType = "direct" | "lander" | "lander_offer" | "offer";

export type Path = {
  id: string;
  rotation_id: string;
  name: string;
  flow_type: FlowType;
  weight: number;
  sort_order: number;
  direct_url: string | null;
  lander_id: string | null;
  offer_id: string | null;
  enabled: boolean;
  created_at: number;
  lander_url: string | null;
  lander_name: string | null;
  offer_url: string | null;
  offer_name: string | null;
  rule_id?: string | null;
  landers?: PathItem[];
  offers?: PathItem[];
};

export type PathItem = { id: string; weight: number; url: string; name: string };

export type RuleOperator = "in" | "not_in";

export type RuleCondition = { field: string; op: RuleOperator; values: string[] };

export type RoutingRule = {
  id: string;
  program_id: string;
  name: string;
  sort_order: number;
  conditions: RuleCondition[];
  timezone: string;
  enabled: boolean;
  created_at: number;
  paths: Path[];
};

export type TrafficFilter = {
  program_id: string;
  bot_action: "route" | "safe_page";
  safe_page_url: string | null;
  block_datacenter: boolean;
};

export type BlocklistKind = "ip" | "asn" | "ua";

export type BlocklistEntry = { id: string; kind: BlocklistKind; value: string; created_at: number };

export type PathInput = {
  name: string;
  flow_type: FlowType;
  weight?: number;
  sort_order?: number;
  direct_url?: string | null;
  lander_id?: string | null;
  offer_id?: string | null;
  rule_id?: string | null;
  landers?: { lander_id: string; weight: number }[];
  offers?: { offer_id: string; weight: number }[];
};

export type Rotation = {
  id: string;
  program_id: string;
  mode: RotationMode;
  fixed_path_id: string | null;
  created_at: number;
};

export type RotationConfig = {
  rotation: Rotation;
  paths: Path[];
  rules?: RoutingRule[];
};

export type CampaignMetrics = {
  /** All clicks, bots included. */
  clicks: number;
  /** Bot clicks: no cost, left out of CR / EPC / CPC. */
  bot_clicks: number;
  lp_clicks: number;
  leads: number;
  revenue_cents: number;
  /** Click-based cost. Not replaced by imported API spend. */
  cost_cents: number;
  /**
   * Profit in euro cents. USD revenue and USD cost are converted at the ECB rate
   * first. Null when a non-EUR amount has no rate (see profit_by_currency).
   */
  profit_cents: number | null;
  lp_ctr: number;
  cr: number;
  epc_cents: number;
  /** Accounting cost per non-bot click. Imported spend replaces click cost only on imported days. */
  cpc_cents: number;
  /** null when the accounting cost is zero. Imported spend replaces click cost only on imported days. */
  roi: number | null;
};

/** Per-event metrics: count, revenue, CR (count / clicks) and cost per event. */
export type EventMetrics = {
  count: number;
  revenue_cents: number;
  cr: number;
  cpa_cents: number | null;
};

type CurrencyFields = {
  event_metrics: Record<string, EventMetrics>;
  /** Currency of `revenue_cents` (most-used conversion currency). */
  currency: string;
  revenue_by_currency: Record<string, number>;
  /** Traffic-source currency of click cost and API spend. Null when the row mixes sources. */
  cost_currency: string | null;
  /** Click cost in cents by traffic-source currency. Never add these together. */
  cost_by_currency: Record<string, number>;
  /**
   * Profit in euro cents under EUR. USD revenue and USD cost are converted per day.
   * Null when a non-EUR amount has no ECB rate; the cell is an em dash, not n/a.
   */
  profit_by_currency: Record<string, number> | null;
};

export type CampaignReportRow = Program & {
  group_name: string | null;
  traffic_source_name: string | null;
  cost_type: "cpc" | "cpm" | "cpa" | null;
  default_cost_cents: number;
  metrics: CampaignMetrics;
  events: EventCounts;
  /** API spend for the range, or null when nothing was imported. */
  imported_spend_cents: number | null;
  /** Euro cents of API spend. Original when the source is EUR, converted otherwise. */
  spend_eur_cents: number | null;
  /** Dollar cents of API spend. Original when the source is USD, converted otherwise. */
  spend_usd_cents: number | null;
  /** Currency the network sent, when it is EUR or USD. */
  spend_native: "EUR" | "USD" | null;
  /** ECB rates used to fill the converted column. */
  spend_rates: { date: string; source_date: string; rate: number }[];
  /** Imported impressions, or null when nothing was imported. */
  impressions: number | null;
  cost_source: "daily_stats" | "clicks";
  /** Why revenue is zero: no brand, no deal, or pure RS with a zero postback amount. */
  revenue_hint?: "no_brand" | "no_deal" | "rs_needs_amount" | null;
  revenue_brand_name?: string | null;
} & CurrencyFields;

export type TrendPoint = {
  date: string;
  clicks: number;
  lp_clicks: number;
  leads: number;
  revenue_cents: number;
  /** Revenue by currency for this day. Absent on locally padded empty days. */
  revenue_by_currency?: Record<string, number>;
  /** Chart cost for this day. Imported spend when the day has a row, otherwise click cost. */
  cost_cents: number;
  events: EventCounts;
  click_cost_cents?: number;
  imported_spend_cents?: number | null;
  spend_eur_cents: number | null;
  spend_usd_cents: number | null;
  spend_native: "EUR" | "USD" | null;
  spend_rates: { date: string; source_date: string; rate: number }[];
  impressions?: number | null;
  cost_source?: "daily_stats" | "clicks";
  /** This day's profit in euro cents. */
  profit_by_currency?: Record<string, number> | null;
};

export type CreativeReport = {
  campaign_id: string;
  slot: string | null;
  param: string | null;
  macro: string | null;
  manual_param: "creative";
  /** Traffic-source currency shared by every row. Null when costs must not share one label. */
  currency: string | null;
  compared: "ftd_per_click" | "reg_per_click" | null;
  verdict: {
    leader: string | null;
    status: string;
    z: number | null;
    min_clicks: number;
    threshold: number;
    label: string;
  };
  rows: Array<{
    creative: string | null;
    label: string;
    clicks: number;
    bot_clicks: number;
    registrations: number;
    ftds: number;
    reg_cr: number | null;
    ftd_cr: number | null;
    cost_cents: number;
    /** Traffic-source currency of cost_cents. Null when cost_by_currency is set. */
    currency: string | null;
    /** Click cost by currency. Null when this row has one currency. Do not sum the values. */
    cost_by_currency: Record<string, number> | null;
    revenue_cents: number;
    revenue_currency: string | null;
    revenue_by_currency: Record<string, number> | null;
    name: string | null;
    status: "active" | "off" | "archived" | null;
    leader: boolean;
  }>;
};

export type CampaignCreative = {
  id: string;
  program_id: string;
  name: string;
  destination_url: string;
  status: "active" | "off" | "archived";
  created_at: number;
  updated_at: number;
  has_clicks: boolean;
  history_unavailable?: boolean;
  tracking_url: string | null;
  history?: Array<{
    id: string;
    creative_id: string;
    action: "created" | "name" | "url" | "status";
    name: string;
    destination_url: string;
    status: string;
    created_at: number;
  }>;
};

export type GroupedReportRow = {
  key: string | null;
  label: string;
  unique_clicks: number;
  bot_clicks: number;
  metrics: CampaignMetrics;
  events: EventCounts;
} & CurrencyFields;

export type ReportFilters = {
  from?: number | string;
  to?: number | string;
  group_id?: string;
  traffic_source_id?: string;
  status?: string;
};

export type Affiliate = {
  id: string;
  program_id: string;
  name: string;
  code: string;
  created_at: number;
};

export type AffiliateStats = Affiliate & {
  clicks: number;
  bots: number;
  conversions: number;
  revenue_cents: number;
  conversion_rate: number;
  events: EventCounts;
  event_metrics: Record<string, EventMetrics>;
  revenue_by_currency: Record<string, number>;
};

export type ProgramStats = {
  program: Program;
  totals: {
    clicks: number;
    bots: number;
    conversions: number;
    revenue_cents: number;
    conversion_rate: number;
    events: EventCounts;
    event_metrics: Record<string, EventMetrics>;
    revenue_by_currency: Record<string, number>;
  };
  currency: string;
  affiliates: AffiliateStats[];
};

let requestAccount: string | null = null;
let sessionGeneration = 0;
export function setRequestAccount(accountId: string | null) {
  if (requestAccount !== accountId) {
    requestAccount = accountId;
    sessionGeneration += 1;
  }
}
export function getRequestAccount(): string | null {
  return requestAccount;
}

export type AccessibleAccount = { account_id: string; email: string; name: string | null; role: TeamRole };

export async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const method = (init?.method ?? "GET").toUpperCase();
  const reqSessionGen = sessionGeneration;
  const startedAt = typeof performance !== "undefined" ? performance.now() : Date.now();
  const res = await fetch(path, {
    credentials: "include",
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(requestAccount && !path.startsWith("/api/auth/") ? { "X-Capve-Account": requestAccount } : {}),
      ...(init?.headers ?? {}),
    },
  });

  const elapsed = (typeof performance !== "undefined" ? performance.now() : Date.now()) - startedAt;
  recordApiPerf({
    path,
    method,
    durationMs: elapsed,
    status: res.status,
    serverTiming: res.headers.get("Server-Timing"),
    cacheHeader: res.headers.get("X-Capve-Cache"),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && sessionGeneration === reqSessionGen) {
      sessionGeneration += 1;
      writeCachedUser(null);
      invalidateAccountCache(undefined, "auth");
      if (typeof window !== "undefined" && path !== "/api/auth/me") {
        window.dispatchEvent(new Event("capve:auth-expired"));
      }
    }
    if (res.status === 402) {
      invalidateAccountCache(requestAccount, "clear");
      window.dispatchEvent(new Event("capve:billing-changed"));
    }
    if (res.status === 409 && data && typeof data === "object" && "code" in data && data.code === "account_changed") {
      writeCachedUser(null);
      invalidateAccountCache(undefined, "clear");
      window.location.assign("/app");
    }
    const error = new Error((data as { error?: string }).error ?? "Request failed") as Error & { status: number };
    error.status = res.status;
    throw error;
  }
  // Any successful write invalidates cached dashboard reads for the current account.
  if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
    invalidateAccountCache(requestAccount, "mutation");
  }
  return data as T;
}

/** Shown instead of /login when GET /api/auth/me cannot be reached. */
export const SESSION_RETRYING_LABEL = "Couldn't reach Capve, retrying";

/** A 5xx or a network failure (status 0). A 401 is an answer, so it is not unreachable. */
export function sessionUnreachable(status: number | null): boolean {
  return status === 0 || (status != null && status >= 500);
}

/**
 * `status` null means the request succeeded and `next` is the session (or null).
 * A 5xx or a network error keeps `current`. 401 clears it.
 */
export function sessionUserAfterMe<T>(current: T | null, status: number | null, next: T | null): T | null {
  if (sessionUnreachable(status)) return current;
  if (status != null) return null;
  return next;
}

export type SessionView = "retrying" | "loading" | "login" | "ready";

/** First load with no session answer stays on the retry screen. `{ user: null }` goes to /login. */
export function sessionView(loading: boolean, unreachable: boolean, user: unknown): SessionView {
  if (unreachable && user == null) return "retrying";
  if (loading) return "loading";
  if (user == null) return "login";
  return "ready";
}

/**
 * GET helper backed by the account-scoped client SWR cache + in-flight deduplication.
 * When `fresh` is false and a fresh cache hit exists, returns in 0ms without hitting the network.
 */
export async function cachedRequest<T>(
  path: string,
  options: { fresh?: boolean; freshMs?: number; swrMs?: number; cacheKey?: string } = {},
): Promise<T> {
  const accountId = requestAccount;
  const key = options.cacheKey ?? path;
  if (!options.fresh) {
    const hit = readCached<T>(accountId, key, options);
    if (hit?.fresh) {
      recordApiPerf({ path, method: "GET", durationMs: 0, status: 200, source: "client-cache" });
      return hit.data;
    }
  }
  const fetchPath = options.fresh
    ? `${path}${path.includes("?") ? "&" : "?"}fresh=1`
    : path;
  return dedupeInFlight(accountId, fetchPath, async () => {
    const gen = cacheGeneration(accountId);
    const data = await request<T>(fetchPath);
    writeCached(accountId, key, data, Date.now(), gen);
    return data;
  });
}

/** Paging and created_at window (Unix ms) for click/conversion logs. */
export type LogPage = { limit?: number; offset?: number; from?: number; to?: number };

function logQuery(page: LogPage): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(page)) {
    if (value != null) params.set(key, String(value));
  }
  const qs = params.toString();
  return qs ? `?${qs}` : "";
}

export type ApiToken = {
  id: string;
  name: string;
  prefix: string;
  last_used_at: number | null;
  created_at: number;
};

export const api = {
  onboarding: () => request<OnboardingStatus>("/api/onboarding"),
  updateOnboarding: async (body: OnboardingPreferences) => {
    const status = await request<OnboardingStatus>("/api/onboarding", { method: "PUT", body: JSON.stringify(body) });
    markOnboardingDoneCached(requestAccount, !resumeGettingStartedOnEntry(status));
    markSetupGuideSettledCached(requestAccount, isSetupGuideSettled(status));
    return status;
  },
  billing: () => request<BillingStatus>("/api/billing"),
  billingCheckout: (plan: PlanId) =>
    request<{ url: string }>("/api/billing/checkout", { method: "POST", body: JSON.stringify({ plan }) }),
  billingPortal: () => request<{ url: string }>("/api/billing/portal", { method: "POST" }),
  sendTestFunnel: (programId: string) =>
    request<{ ok: boolean; click_id: string; conversion_id: string }>(`/api/programs/${programId}/test-funnel`, { method: "POST" }),
  clearTestFunnel: (programId: string) =>
    request<{ ok: boolean; cleared_clicks: number; cleared_conversions: number }>(`/api/programs/${programId}/test-funnel`, { method: "DELETE" }),
  accounts: () => request<{ accounts: AccessibleAccount[] }>("/api/auth/accounts"),
  switchAccount: (account_id: string) => request<{ ok: boolean }>("/api/auth/switch-account", { method: "POST", body: JSON.stringify({ account_id }) }),
  impersonate: (account_id: string) => request<{ ok: boolean }>("/api/auth/impersonate", { method: "POST", body: JSON.stringify({ account_id }) }),
  stopImpersonation: () => request<{ ok: boolean }>("/api/auth/stop-impersonation", { method: "POST", body: "{}" }),
  me: () => request<{ user: User | null }>("/api/auth/me"),
  register: (body: { email: string; password: string; name?: string; plan?: PlanId; emailTips?: boolean }) =>
    request<{ user: User }>("/api/auth/register", { method: "POST", body: JSON.stringify(body) }),
  login: (email: string, password: string) =>
    request<{ user: User }>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ email, password }),
    }),
  logout: () => request<{ ok: boolean }>("/api/auth/logout", { method: "POST" }),
  forgotPassword: (email: string) =>
    request<{ ok: boolean; message: string }>("/api/auth/forgot-password", {
      method: "POST",
      body: JSON.stringify({ email }),
    }),
  resetPassword: (token: string, password: string) =>
    request<{ user: User }>("/api/auth/reset-password", {
      method: "POST",
      body: JSON.stringify({ token, password }),
    }),
  verifyEmail: (token: string) =>
    request<{ ok: boolean }>("/api/auth/verify-email", {
      method: "POST",
      body: JSON.stringify({ token }),
    }),
  resendVerification: () =>
    request<{ ok: boolean; already_verified?: boolean }>("/api/auth/resend-verification", {
      method: "POST",
    }),
  logoutAll: () => request<{ ok: boolean }>("/api/auth/logout-all", { method: "POST" }),
  postbackKey: () => request<{ postback_key: PostbackKey }>("/api/ops/postback-key"),
  setPostbackKeyRequired: (required: boolean) =>
    request<{ postback_key: PostbackKey }>("/api/ops/postback-key", {
      method: "PUT",
      body: JSON.stringify({ required }),
    }),
  rotatePostbackKey: () =>
    request<{ postback_key: PostbackKey }>("/api/ops/postback-key/rotate", { method: "POST" }),
  programs: () => request<{ programs: Program[] }>("/api/programs"),
  pausedHits: () =>
    request<{ paused_hits: Array<{ program_id: string; hits_7d: number; hits_today: number }> }>(
      "/api/programs/paused-hits",
    ),
  pausedHitsFor: (programId: string) =>
    request<{ paused_hits: { program_id: string; hits_7d: number; hits_today: number } }>(
      `/api/programs/${programId}/paused-hits`,
    ),
  unlinkedSpend: () =>
    request<{
      suggestions: Array<{
        id: string;
        traffic_source_id: string;
        traffic_source_name: string | null;
        external_campaign_id: string;
        suggested_program_id: string | null;
        suggested_program_name: string | null;
        match_kind: "landing_url" | "name_guess" | "unmatched" | "external" | "unread";
        match_detail: string | null;
        external_name: string | null;
        spend_cents: number;
        ignored: number;
      }>;
    }>("/api/programs/unlinked-spend"),
  createProgram: (data: {
    name: string;
    destination_url?: string;
    traffic_source_id?: string;
    group_id?: string;
    offer_id?: string | null;
    offer_locked?: number;
    brand_id?: string | null;
    brand_locked?: number;
  }) =>
    request<{ program: Program; convert_secret: string }>("/api/programs", {
      method: "POST",
      body: JSON.stringify({
        name: data.name,
        destination_url: data.destination_url || undefined,
        traffic_source_id: data.traffic_source_id || undefined,
        group_id: data.group_id || undefined,
        offer_id: data.offer_id,
        offer_locked: data.offer_locked,
        brand_id: data.brand_id,
        brand_locked: data.brand_locked,
      }),
    }),
  updateProgram: (
    programId: string,
    data: {
      name?: string;
      destination_url?: string | null;
      traffic_source_id?: string | null;
      group_id?: string | null;
      status?: "active" | "paused";
      lenient_postbacks?: number;
      offer_id?: string | null;
      offer_locked?: number;
      brand_id?: string | null;
      brand_locked?: number;
    },
  ) =>
    request<{ program: Program }>(`/api/programs/${programId}`, {
      method: "PATCH",
      body: JSON.stringify(data),
    }),
  deleteProgram: (programId: string) =>
    request<{ ok: boolean }>(`/api/programs/${programId}`, { method: "DELETE" }),
  tracking: (programId: string) =>
    request<{ tracking: ProgramTracking }>(`/api/programs/${programId}/tracking`),
  clicks: (programId: string, page: LogPage = {}) =>
    request<{ clicks: ClickLogRow[] }>(`/api/programs/${programId}/clicks${logQuery(page)}`),
  conversions: (programId: string, page: LogPage = {}) =>
    request<{ conversions: ConversionLogRow[] }>(
      `/api/programs/${programId}/conversions${logQuery(page)}`,
    ),
  affiliates: (programId: string) => request<{ affiliates: Affiliate[] }>(`/api/programs/${programId}/affiliates`),
  stats: (programId: string, options?: { fresh?: boolean }) =>
    request<ProgramStats>(`/api/programs/${programId}/stats${options?.fresh ? "?fresh=1" : ""}`),
  createAffiliate: (programId: string, name: string) =>
    request<{ affiliate: Affiliate; tracking_url: string }>(
      `/api/programs/${programId}/affiliates`,
      {
        method: "POST",
        body: JSON.stringify({ name }),
      },
    ),
  trafficSources: () => request<{ traffic_sources: TrafficSource[] }>("/api/entities/traffic-sources"),
  createTrafficSource: (data: {
    name: string;
    cost_type?: "cpc" | "cpm" | "cpa";
    default_cost_cents?: number;
    currency?: string;
  }) =>
    request<{ traffic_source: TrafficSource }>("/api/entities/traffic-sources", {
      method: "POST",
      body: JSON.stringify(data),
    }),
  updateTrafficSource: (
    sourceId: string,
    data: Partial<Pick<TrafficSource, "name" | "cost_type" | "default_cost_cents" | "postback_percent" | "currency">>,
  ) =>
    request<{ traffic_source: TrafficSource }>(`/api/entities/traffic-sources/${sourceId}`, {
      method: "PATCH",
      body: JSON.stringify(data),
    }),
  deleteTrafficSource: (sourceId: string) =>
    request<{ ok: boolean }>(`/api/entities/traffic-sources/${sourceId}`, { method: "DELETE" }),
  networks: () => request<{ networks: AffiliateNetwork[] }>("/api/entities/networks"),
  updateNetwork: (networkId: string, data: { name?: string }) =>
    request<{ network: AffiliateNetwork }>(`/api/entities/networks/${networkId}`, {
      method: "PATCH",
      body: JSON.stringify(data),
    }),
  deleteNetwork: (networkId: string) =>
    request<{ ok: boolean }>(`/api/entities/networks/${networkId}`, { method: "DELETE" }),
  createNetwork: (data: { name: string }) =>
    request<{ network: AffiliateNetwork }>("/api/entities/networks", {
      method: "POST",
      body: JSON.stringify(data),
    }),
  landers: () => request<{ landers: Lander[] }>("/api/entities/landers"),
  createLander: (data: { name: string; url: string }) =>
    request<{ lander: Lander }>("/api/entities/landers", {
      method: "POST",
      body: JSON.stringify(data),
    }),
  updateLander: (landerId: string, data: { name?: string; url?: string }) =>
    request<{ lander: Lander }>(`/api/entities/landers/${landerId}`, {
      method: "PATCH",
      body: JSON.stringify(data),
    }),
  deleteLander: (landerId: string) =>
    request<{ ok: boolean }>(`/api/entities/landers/${landerId}`, { method: "DELETE" }),
  offers: () => request<{ offers: Offer[] }>("/api/entities/offers"),
  brands: () => request<{ timezone: string; brands: Brand[] }>("/api/entities/brands"),
  createBrand: (name: string, clickIdParam?: string | null) =>
    request<{ brand: Brand }>("/api/entities/brands", {
      method: "POST",
      body: JSON.stringify({
        name,
        ...(clickIdParam !== undefined ? { click_id_param: clickIdParam } : {}),
      }),
    }),
  updateBrand: (
    brandId: string,
    data: string | { name?: string; click_id_param?: string | null },
  ) =>
    request<{ brand: Brand }>(`/api/entities/brands/${brandId}`, {
      method: "PATCH",
      body: JSON.stringify(typeof data === "string" ? { name: data } : data),
    }),
  deleteBrand: (brandId: string) =>
    request<{ ok: boolean }>(`/api/entities/brands/${brandId}`, { method: "DELETE" }),
  brandDeals: (brandId: string) =>
    request<{ timezone: string; deals: Deal[] }>(`/api/entities/brands/${brandId}/deals`),
  changeBrandDeal: (brandId: string, data: DealChangeInput) =>
    request<{ deal: Deal; closed: Deal | null }>(`/api/entities/brands/${brandId}/deals`, {
      method: "POST",
      body: JSON.stringify(data),
    }),
  updateOffer: (
    offerId: string,
    data: { name?: string; url?: string; network_id?: string | null; brand_id?: string | null; payout_cents?: number },
  ) =>
    request<{ offer: Offer }>(`/api/entities/offers/${offerId}`, {
      method: "PATCH",
      body: JSON.stringify(data),
    }),
  deleteOffer: (offerId: string) =>
    request<{ ok: boolean }>(`/api/entities/offers/${offerId}`, { method: "DELETE" }),
  deals: (offerId: string) =>
    request<{ timezone: string; deals: Deal[] }>(`/api/entities/offers/${offerId}/deals`),
  changeDeal: (offerId: string, data: DealChangeInput) =>
    request<{ deal: Deal; closed: Deal | null }>(`/api/entities/offers/${offerId}/deals`, {
      method: "POST",
      body: JSON.stringify(data),
    }),
  createOffer: (data: {
    name: string;
    url: string;
    network_id?: string | null;
    brand_id?: string | null;
    payout_cents?: number;
  }) =>
    request<{ offer: Offer }>("/api/entities/offers", {
      method: "POST",
      body: JSON.stringify(data),
    }),
  postbacks: (owner?: PostbackOwner) =>
    request<{ postbacks: Postback[] }>(
      `/api/postbacks${owner ? `?${new URLSearchParams(owner as Record<string, string>)}` : ""}`,
    ),
  createPostback: (owner: PostbackOwner, data: { event: string | null; url: string }) =>
    request<{ postback: Postback }>("/api/postbacks", {
      method: "POST",
      body: JSON.stringify({ ...owner, ...data }),
    }),
  updatePostback: (postbackId: string, data: { event?: string | null; url?: string }) =>
    request<{ postback: Postback }>(`/api/postbacks/${postbackId}`, {
      method: "PATCH",
      body: JSON.stringify(data),
    }),
  deletePostback: (postbackId: string) =>
    request<{ ok: boolean }>(`/api/postbacks/${postbackId}`, { method: "DELETE" }),
  postbackDeliveries: (postbackId: string) =>
    request<{ deliveries: PostbackDelivery[] }>(`/api/postbacks/${postbackId}/deliveries?limit=10`),
  groups: () => request<{ groups: Group[] }>("/api/entities/groups"),
  createGroup: (name: string) =>
    request<{ group: Group }>("/api/entities/groups", {
      method: "POST",
      body: JSON.stringify({ name }),
    }),
  deleteGroup: (groupId: string) =>
    request<{ ok: boolean }>(`/api/entities/groups/${groupId}`, { method: "DELETE" }),
  rotation: (programId: string) =>
    request<RotationConfig>(`/api/programs/${programId}/rotation`),
  updateRotation: (programId: string, data: { mode?: RotationMode; fixed_path_id?: string | null }) =>
    request<RotationConfig>(`/api/programs/${programId}/rotation`, {
      method: "PUT",
      body: JSON.stringify(data),
    }),
  createPath: (
    programId: string,
    data: {
      name: string;
      flow_type: FlowType;
      weight?: number;
      sort_order?: number;
      direct_url?: string | null;
      lander_id?: string | null;
      offer_id?: string | null;
    },
  ) =>
    request<{ path: Path }>(`/api/programs/${programId}/paths`, {
      method: "POST",
      body: JSON.stringify(data),
    }),
  updatePath: (
    programId: string,
    pathId: string,
    data: Partial<{
      name: string;
      flow_type: FlowType;
      weight: number;
      sort_order: number;
      direct_url: string | null;
      lander_id: string | null;
      offer_id: string | null;
      enabled: boolean;
      landers: { lander_id: string; weight: number }[];
      offers: { offer_id: string; weight: number }[];
    }>,
  ) =>
    request<{ path: Path }>(`/api/programs/${programId}/paths/${pathId}`, {
      method: "PATCH",
      body: JSON.stringify(data),
    }),
  deletePath: (programId: string, pathId: string) =>
    request<{ ok: boolean }>(`/api/programs/${programId}/paths/${pathId}`, {
      method: "DELETE",
    }),
  createPathWithItems: (programId: string, data: PathInput) =>
    request<{ path: Path }>(`/api/programs/${programId}/paths`, {
      method: "POST",
      body: JSON.stringify(data),
    }),
  rules: (programId: string) =>
    request<{ rules: RoutingRule[] }>(`/api/programs/${programId}/rules`),
  createRule: (
    programId: string,
    data: { name: string; conditions: RuleCondition[]; timezone?: string },
  ) =>
    request<{ rule: RoutingRule }>(`/api/programs/${programId}/rules`, {
      method: "POST",
      body: JSON.stringify(data),
    }),
  updateRule: (
    programId: string,
    ruleId: string,
    data: Partial<{
      name: string;
      conditions: RuleCondition[];
      timezone: string;
      sort_order: number;
      enabled: boolean;
    }>,
  ) =>
    request<{ rule: RoutingRule }>(`/api/programs/${programId}/rules/${ruleId}`, {
      method: "PATCH",
      body: JSON.stringify(data),
    }),
  deleteRule: (programId: string, ruleId: string) =>
    request<{ ok: boolean }>(`/api/programs/${programId}/rules/${ruleId}`, { method: "DELETE" }),
  trafficFilter: (programId: string) =>
    request<{ filter: TrafficFilter }>(`/api/programs/${programId}/traffic-filter`),
  updateTrafficFilter: (programId: string, data: Partial<Omit<TrafficFilter, "program_id">>) =>
    request<{ filter: TrafficFilter }>(`/api/programs/${programId}/traffic-filter`, {
      method: "PUT",
      body: JSON.stringify(data),
    }),
  blocklist: () =>
    request<{ entries: BlocklistEntry[]; datacenter_asns: number[] }>("/api/antifraud/blocklist"),
  addToBlocklist: (kind: BlocklistKind, values: string[]) =>
    request<{ entries: BlocklistEntry[] }>("/api/antifraud/blocklist", {
      method: "POST",
      body: JSON.stringify({ kind, values }),
    }),
  removeFromBlocklist: (entryId: string) =>
    request<{ ok: boolean }>(`/api/antifraud/blocklist/${entryId}`, { method: "DELETE" }),
  campaignReports: (filters: ReportFilters & { fresh?: boolean } = {}, signal?: AbortSignal) => {
    const params = new URLSearchParams();
    if (filters.from != null) params.set("from", String(filters.from));
    if (filters.to != null) params.set("to", String(filters.to));
    if (filters.group_id) params.set("group_id", filters.group_id);
    if (filters.traffic_source_id) params.set("traffic_source_id", filters.traffic_source_id);
    if (filters.status) params.set("status", filters.status);
    if (filters.fresh) params.set("fresh", "1");
    const qs = params.toString();
    return request<{ campaigns: CampaignReportRow[] }>(
      `/api/reports/campaigns${qs ? `?${qs}` : ""}`,
      signal ? { signal } : undefined,
    );
  },
  campaignTrends: (programId: string, filters: Pick<ReportFilters, "from" | "to"> & { fresh?: boolean } = {}) => {
    const params = new URLSearchParams();
    if (filters.from != null) params.set("from", String(filters.from));
    if (filters.to != null) params.set("to", String(filters.to));
    if (filters.fresh) params.set("fresh", "1");
    const qs = params.toString();
    return request<{ trends: TrendPoint[]; cost_currency: string; revenue_currency?: string }>(
      `/api/reports/campaigns/${programId}/trends${qs ? `?${qs}` : ""}`,
    );
  },
  groupedReport: (
    by: string,
    filters: ReportFilters & { campaign_id?: string; fresh?: boolean } = {},
  ) => {
    const params = new URLSearchParams({ by });
    for (const [key, value] of Object.entries(filters)) {
      if (key === "fresh") {
        if (value) params.set("fresh", "1");
        continue;
      }
      if (value != null && value !== "") params.set(key, String(value));
    }
    return request<{ by: string; rows: GroupedReportRow[] }>(`/api/reports/grouped?${params}`);
  },
  campaignCreatives: (campaignId: string) =>
    request<{ creatives: CampaignCreative[]; can_write: boolean }>(`/api/campaigns/${campaignId}/creatives`),
  createCampaignCreative: (campaignId: string, body: { name: string; destination_url: string }) =>
    request<{ creative: CampaignCreative }>(`/api/campaigns/${campaignId}/creatives`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  updateCampaignCreative: (
    campaignId: string,
    creativeId: string,
    body: { name?: string; destination_url?: string; status?: CampaignCreative["status"] },
  ) =>
    request<{ creative: CampaignCreative }>(`/api/campaigns/${campaignId}/creatives/${creativeId}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  deleteCampaignCreative: (campaignId: string, creativeId: string) =>
    request<{ ok: boolean; archived: boolean }>(`/api/campaigns/${campaignId}/creatives/${creativeId}`, {
      method: "DELETE",
    }),
  creativeReport: (campaignId: string, filters: Pick<ReportFilters, "from" | "to"> = {}) => {
    const params = new URLSearchParams({ campaign_id: campaignId });
    if (filters.from != null) params.set("from", String(filters.from));
    if (filters.to != null) params.set("to", String(filters.to));
    return request<CreativeReport>(`/api/reports/creatives?${params}`);
  },
  team: () =>
    request<{ members: TeamMember[]; role: TeamRole; account_id: string }>("/api/ops/team"),
  auditLog: () => request<{ entries: AuditEntry[] }>("/api/ops/audit"),
  inviteMember: (email: string, role: "admin" | "viewer") =>
    request<{ member: TeamMember }>("/api/ops/team", {
      method: "POST",
      body: JSON.stringify({ email, role }),
    }),
  removeMember: (memberId: string) =>
    request<{ ok: boolean }>(`/api/ops/team/${memberId}`, { method: "DELETE" }),
  apiTokens: () => request<{ tokens: ApiToken[] }>("/api/tokens"),
  createApiToken: (name: string) =>
    request<{ token: string; api_token: ApiToken }>("/api/tokens", {
      method: "POST",
      body: JSON.stringify({ name }),
    }),
  deleteApiToken: (tokenId: string) =>
    request<{ ok: boolean }>(`/api/tokens/${tokenId}`, { method: "DELETE" }),
  invites: () =>
    request<{ invites: PendingInvite[]; verification_required?: boolean }>("/api/ops/invites"),
  notifications: () => request<{ unread: number; items: AppNotification[] }>("/api/notifications"),
  resendInvite: (memberId: string) =>
    request<{ ok: boolean }>(`/api/ops/team/${memberId}/resend`, { method: "POST" }),
  acceptInvite: (inviteId: string) =>
    request<{ ok: boolean }>(`/api/ops/invites/${inviteId}/accept`, { method: "POST" }),
  declineInvite: (inviteId: string) =>
    request<{ ok: boolean }>(`/api/ops/invites/${inviteId}/decline`, { method: "POST" }),
  notes: (entityType: EntityNote["entity_type"], entityId: string) =>
    request<{ notes: EntityNote[] }>(
      `/api/ops/notes?entity_type=${encodeURIComponent(entityType)}&entity_id=${encodeURIComponent(entityId)}`,
    ),
  createNote: (data: { entity_type: EntityNote["entity_type"]; entity_id: string; body: string }) =>
    request<{ note: EntityNote }>("/api/ops/notes", {
      method: "POST",
      body: JSON.stringify(data),
    }),
  triggers: (programId?: string) =>
    request<{ triggers: Trigger[] }>(
      `/api/ops/triggers${programId ? `?program_id=${programId}` : ""}`,
    ),
  createTrigger: (data: {
    name: string;
    event: "conversion" | "click";
    action_url: string;
    program_id?: string | null;
  }) =>
    request<{ trigger: Trigger }>("/api/ops/triggers", {
      method: "POST",
      body: JSON.stringify(data),
    }),
  deleteTrigger: (triggerId: string) =>
    request<{ ok: boolean }>(`/api/ops/triggers/${triggerId}`, { method: "DELETE" }),
  bulkUpdatePrograms: (programIds: string[], updates: { status?: "active" | "paused" }) =>
    request<{ updated: number }>("/api/ops/programs/bulk", {
      method: "POST",
      body: JSON.stringify({ program_ids: programIds, ...updates }),
    }),
  cloneProgram: (programId: string, name?: string) =>
    request<{ program: Program }>(`/api/ops/programs/${programId}/clone`, {
      method: "POST",
      body: JSON.stringify(name ? { name } : {}),
    }),
  adminStripeSetup: () => request<StripeSetupStatus>("/api/admin/stripe"),
  adminOverview: () => request<{ overview: PlatformOverview }>("/api/admin/overview"),
  adminUsers: (limit = 50, offset = 0) =>
    request<{ users: PlatformUserRow[]; total: number }>(
      `/api/admin/users?limit=${limit}&offset=${offset}`,
    ),
};

export function formatMoney(cents: number, currency = "USD"): string {
  try {
    return new Intl.NumberFormat(undefined, { style: "currency", currency }).format(cents / 100);
  } catch {
    return `${(cents / 100).toFixed(2)} ${currency}`;
  }
}

/** Other currencies than `currency`, e.g. "+ €12.00" (revenue is never summed across currencies). */
export function otherCurrencies(byCurrency: Record<string, number>, currency: string): string {
  return Object.entries(byCurrency)
    .filter(([cur, cents]) => cur !== currency && cents !== 0)
    .map(([cur, cents]) => `+ ${formatMoney(cents, cur)}`)
    .join(" ");
}

/** Every non-zero currency, e.g. "€22.75 + $77.71". Never adds the amounts together. */
export function formatMoneyTotals(byCurrency: Record<string, number> | null | undefined, fallback = "USD"): string {
  if (!byCurrency) return "n/a";
  const entries = moneyEntries(byCurrency);
  if (entries.length === 0) {
    const code = Object.keys(byCurrency)[0] ?? fallback;
    return formatMoney(0, code);
  }
  return entries.map(([code, cents]) => formatMoney(cents, code)).join(" + ");
}

/** Profit for a row, always EUR. An em dash when conversion was impossible. A zero euro profit stays €0.00. */
export function formatProfit(profitBy: Record<string, number> | null | undefined, _fallback = "EUR"): string {
  if (profitBy == null) return "—";
  if ("EUR" in profitBy && moneyEntries(profitBy).length === 0) return formatMoney(0, "EUR");
  if (Object.keys(profitBy).length === 0) return "—";
  return formatMoneyTotals(profitBy, "EUR");
}

export function formatPercent(value: number | null): string {
  return value == null ? "—" : `${value.toFixed(1)}%`;
}
