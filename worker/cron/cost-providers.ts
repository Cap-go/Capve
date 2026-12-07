/** One spend row reported by a traffic source API, for one UTC day. */
export type SpendRow = {
  /** YYYY-MM-DD (UTC). */
  date: string;
  /** The source's own campaign id, when the report is broken down by campaign. */
  campaign_id?: string;
  /** The source's zone / placement id, when broken down by zone. */
  zone_id?: string;
  spend_cents: number;
  impressions?: number;
};

export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * Fields the dashboard renders for every registered provider. Adding a network is this object
 * plus a `COST_PROVIDERS` entry: the UI does not branch on provider id.
 */
export type CostProviderInfo = {
  id: string;
  name: string;
  /** API key field label, e.g. "Reporting API token". */
  key_label: string;
  /** Help under the key field. Must not include a token or a response body. */
  key_help: string;
  /** Where the advertiser creates the token or reads the API. */
  docs_url: string;
};

export type SpendRange = {
  /** Inclusive UTC days, YYYY-MM-DD. */
  from: string;
  to: string;
  /**
   * External campaign ids to request. Omit to pull the whole account (sources with
   * no campaign link, whose spend is spread onto clicks). An empty list requests nothing.
   */
  campaignIds?: string[];
};

export interface CostProvider extends CostProviderInfo {
  /** Spend for each day in [from, to] (YYYY-MM-DD, inclusive, UTC). Throws on API errors. */
  fetchSpend(apiKey: string, range: SpendRange, fetchFn?: FetchFn): Promise<SpendRow[]>;
}

function firstString(row: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = row[key];
    if (typeof value === "string" && value.trim()) return value.trim();
    if (typeof value === "number") return String(value);
  }
  return undefined;
}

function firstNumber(row: Record<string, unknown>, keys: string[]): number | undefined {
  for (const key of keys) {
    const value = Number(row[key]);
    if (row[key] != null && row[key] !== "" && Number.isFinite(value)) return value;
  }
  return undefined;
}

/**
 * Adcash Advertiser Reporting API v2.
 * https://support.adcash.com/en/articles/38-advertiser-reporting-api-v-2
 * The saved key is the long-lived Reporting API token (Settings → API Tokens). It is exchanged
 * for a 15-minute Bearer access token. Spend (`spending`) is stored in the advertiser wallet currency.
 * `group_by` allows at most two dimensions, so rows are per day and campaign, not per zone.
 * A request covers at most 60 days. `meta.timezone` is the account zone (the published example
 * is Europe/Paris); the `date` value is that calendar day.
 */
export const ADCASH_API_BASE = "https://adcash.myadcash.com/api/v2";
export const ADCASH_TOKEN_URL = `${ADCASH_API_BASE}/auth/token`;
export const ADCASH_STATS_URL = `${ADCASH_API_BASE}/advertisers/reports`;
const ADCASH_PAGE = 200;
const ADCASH_MAX_DAYS = 60;
const ADCASH_MAX_PAGES = 50;

function redact(message: string, secrets: string[]): string {
  let out = message;
  for (const secret of secrets) {
    if (secret.length > 0) out = out.split(secret).join("[redacted]");
  }
  return out.replace(/\s+/g, " ").trim();
}

async function adcashFailure(res: Response, secrets: string[]): Promise<never> {
  const raw = await res.text().catch(() => "");
  let detail = "";
  try {
    const parsed = JSON.parse(raw) as { error?: { message?: unknown }; message?: unknown };
    const message = parsed?.error?.message ?? parsed?.message;
    if (typeof message === "string" && !message.trim().startsWith("<")) detail = message.trim();
  } catch {
    detail = "";
  }
  detail = redact(detail, secrets).slice(0, 180);
  if (res.status === 401) {
    const prefix = "Adcash rejected the Reporting API token (401)";
    throw new Error(
      detail ? `${prefix}: ${detail}` : `${prefix}. Paste the token from Adcash → Settings → API Tokens.`,
    );
  }
  if (res.status === 403) {
    throw new Error(detail ? `Adcash refused the request (403): ${detail}` : "Adcash refused the request (403).");
  }
  if (res.status === 429) throw new Error("Adcash API rate limit reached (429). Try again in a minute.");
  if (res.status >= 500) {
    throw new Error(`Adcash API host error (HTTP ${res.status}). The statistics service did not respond.`);
  }
  throw new Error(detail ? `Adcash API ${res.status}: ${detail}` : `Adcash API ${res.status}`);
}

async function adcashFetch(fetchFn: FetchFn, url: string, init: RequestInit, secrets: string[]): Promise<unknown> {
  let res: Response;
  try {
    res = await fetchFn(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(20_000) });
  } catch (err) {
    const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
    throw new Error(
      timedOut
        ? "Adcash API request timed out. Could not reach adcash.myadcash.com."
        : "Adcash API request failed. Could not reach adcash.myadcash.com.",
    );
  }
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`Adcash API redirected (HTTP ${res.status}).`);
  }
  if (!res.ok) await adcashFailure(res, secrets);
  try {
    return await res.json();
  } catch {
    throw new Error("Adcash API: unexpected response shape");
  }
}

function reportRows(body: unknown): { rows: unknown[]; total: number | null } | null {
  if (!body || typeof body !== "object") return null;
  const record = body as Record<string, unknown>;
  const data = record.data;
  let rows: unknown[] | null = null;
  if (Array.isArray(data)) rows = data;
  else if (data && typeof data === "object" && Array.isArray((data as Record<string, unknown>).rows)) {
    rows = (data as Record<string, unknown>).rows as unknown[];
  } else if (Array.isArray(record.rows)) rows = record.rows;
  if (!rows) return null;
  const pagination = (record.meta as Record<string, unknown> | undefined)?.pagination;
  const total = pagination && typeof pagination === "object" ? Number((pagination as Record<string, unknown>).total) : NaN;
  return { rows, total: Number.isFinite(total) ? total : null };
}

function addUtcDays(day: string, days: number): string {
  const ms = Date.parse(`${day}T00:00:00Z`) + days * 86_400_000;
  return new Date(ms).toISOString().slice(0, 10);
}

/** Inclusive UTC chunks of at most `maxDays` days. */
function chunkDates(from: string, to: string, maxDays: number): Array<{ from: string; to: string }> {
  const chunks: Array<{ from: string; to: string }> = [];
  let cursor = from;
  while (cursor <= to) {
    const end = addUtcDays(cursor, maxDays - 1);
    const chunkTo = end < to ? end : to;
    chunks.push({ from: cursor, to: chunkTo });
    cursor = addUtcDays(chunkTo, 1);
  }
  return chunks;
}

function parseAdcashRows(list: unknown[]): SpendRow[] {
  const rows: SpendRow[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    const date = utcDay(firstString(row, ["date", "day"]));
    const spend = firstNumber(row, ["spending", "spend", "cost", "expenses"]);
    if (!date || spend === undefined || spend < 0) continue;
    const impressions = firstNumber(row, ["impressions", "impression", "imps", "imp"]);
    rows.push({
      date,
      campaign_id: firstString(row, ["campaign", "campaign_id", "campaignId"]),
      zone_id: firstString(row, ["zone", "zone_id", "zoneId"]),
      // `spending` is major units in the advertiser wallet. Stored as cents; EUR/USD display conversion is separate.
      spend_cents: Math.round(spend * 100),
      impressions: impressions !== undefined && impressions >= 0 ? Math.round(impressions) : undefined,
    });
  }
  return rows;
}

export const adcashProvider: CostProvider = {
  id: "adcash",
  name: "Adcash",
  key_label: "Reporting API token",
  key_help:
    "Paste the Reporting API token from Adcash → Settings → API Tokens. Capve exchanges it for a short-lived access token. Client API creates campaigns and is not used for spend.",
  docs_url: "https://support.adcash.com/en/articles/38-advertiser-reporting-api-v-2",
  async fetchSpend(apiKey, range, fetchFn = fetch) {
    const token = apiKey.trim();
    if (!token) throw new Error("Adcash Reporting API token is empty.");
    const secrets = [token];
    const exchange = async () => {
      const exchanged = await adcashFetch(
        fetchFn,
        ADCASH_TOKEN_URL,
        {
          method: "POST",
          headers: { Accept: "application/json", "Content-Type": "application/json" },
          body: JSON.stringify({ api_token: token }),
        },
        secrets,
      );
      const access = (exchanged as { data?: { access_token?: unknown } } | null)?.data?.access_token;
      if (typeof access !== "string" || !access) throw new Error("Adcash API: token exchange did not return an access token");
      secrets.push(access);
      return access;
    };
    let access = await exchange();

    const loadReport = async (url: string) => {
      const headers = { Accept: "application/json", Authorization: `Bearer ${access}` };
      try {
        return await adcashFetch(fetchFn, url, { method: "GET", headers }, secrets);
      } catch (err) {
        // The access token lasts 15 minutes. Refresh once if a later page rejects it.
        if (!(err instanceof Error) || !err.message.includes("(401)")) throw err;
        access = await exchange();
        return adcashFetch(fetchFn, url, { method: "GET", headers: { ...headers, Authorization: `Bearer ${access}` } }, secrets);
      }
    };

    const rows: SpendRow[] = [];
    for (const chunk of chunkDates(range.from, range.to, ADCASH_MAX_DAYS)) {
      let offset = 0;
      for (let page = 0; page < ADCASH_MAX_PAGES; page++) {
        const url = new URL(ADCASH_STATS_URL);
        url.searchParams.set("start_date", chunk.from);
        url.searchParams.set("end_date", chunk.to);
        url.searchParams.set("group_by", "date,campaign");
        url.searchParams.set("limit", String(ADCASH_PAGE));
        url.searchParams.set("offset", String(offset));
        const body = await loadReport(url.toString());
        const parsed = reportRows(body);
        if (!parsed) throw new Error("Adcash API: unexpected response shape");
        rows.push(...parseAdcashRows(parsed.rows));
        offset += parsed.rows.length;
        if (parsed.rows.length === 0) break;
        if (parsed.rows.length < ADCASH_PAGE) break;
        if (parsed.total !== null && offset >= parsed.total) break;
      }
    }
    return rows;
  },
};

/**
 * PropellerAds advertiser statistics (SSP API v5).
 * GET /adv/statistics — https://ssp-api.propellerads.com/v5/docs (`adv-statistics-with-pagination`).
 * The POST returns one array and has no page parameter, so a zone breakdown can be cut off.
 * This client groups by `date_time` and `campaign_id` only and follows `total_pages`.
 * `day_from` / `day_to` with `tz: "+0000"` are UTC calendar bounds, matching Capve.
 *
 * The statistics row has no field named Cost. `spent` is the advertiser spend (schema
 * example 123.456, three decimals, the same figure as the dashboard Cost column).
 * `money` is a higher-precision companion (example 123.456789). `spent_with_vat` adds VAT.
 * Capve stores `spent` only, summed in dollars for the campaign-day, then rounded once to cents.
 */
export const PROPELLER_STATS_URL = "https://ssp-api.propellerads.com/v5/adv/statistics";
const PROPELLER_PAGE_SIZE = 10_000;
/** Stop before a truncated import. Above this, the sync throws and writes nothing. */
export const PROPELLER_MAX_PAGES = 50;

function utcDay(value: string | undefined): string | undefined {
  const day = value?.slice(0, 10);
  if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return undefined;
  const parsed = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== day) return undefined;
  return day;
}

function propellerPage(body: unknown): { rows: unknown[]; totalPages: number } | null {
  if (Array.isArray(body)) {
    const first = body.length === 1 && body[0] && typeof body[0] === "object" && !Array.isArray(body[0])
      ? (body[0] as Record<string, unknown>)
      : null;
    if (first && ["items", "result", "data", "rows"].some((key) => Array.isArray(first[key]))) {
      return propellerPage(first);
    }
    return { rows: body, totalPages: 1 };
  }
  if (!body || typeof body !== "object") return null;
  const record = body as Record<string, unknown>;
  let rows: unknown[] | null = null;
  for (const key of ["items", "result", "data", "rows"]) {
    if (Array.isArray(record[key])) {
      rows = record[key] as unknown[];
      break;
    }
  }
  if (!rows) return null;
  const total = Number(record.total_pages);
  const totalPages = Number.isFinite(total) && total >= 1 ? Math.floor(total) : 1;
  return { rows, totalPages };
}

function propellerStatsUrl(range: SpendRange, page: number): string {
  const url = new URL(PROPELLER_STATS_URL);
  url.searchParams.append("group_by[]", "date_time");
  url.searchParams.append("group_by[]", "campaign_id");
  url.searchParams.set("day_from", `${range.from} 00:00:00`);
  url.searchParams.set("day_to", `${range.to} 23:59:59`);
  url.searchParams.set("tz", "+0000");
  url.searchParams.set("page", String(page));
  url.searchParams.set("per_page", String(PROPELLER_PAGE_SIZE));
  for (const id of range.campaignIds ?? []) url.searchParams.append("campaign_id[]", id);
  return url.toString();
}

/** Sum `spent` dollars for one campaign-day (zones included), then round once to cents. */
function collapseSpent(raw: unknown[]): SpendRow[] {
  const buckets = new Map<string, { date: string; campaign_id?: string; dollars: number; impressions: number; sawImpressions: boolean }>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    const date = utcDay(firstString(row, ["date_time", "date", "day"]));
    if (!date) continue;
    const dollars = firstNumber(row, ["spent"]);
    if (dollars === undefined || dollars < 0) continue;
    const campaign_id = firstString(row, ["campaign_id", "campaignId", "campaign"]);
    const key = `${date}\0${campaign_id ?? ""}`;
    const bucket = buckets.get(key) ?? { date, campaign_id, dollars: 0, impressions: 0, sawImpressions: false };
    bucket.dollars += dollars;
    const impressions = firstNumber(row, ["impressions", "impression", "imps", "imp"]);
    if (impressions !== undefined && impressions >= 0) {
      bucket.impressions += impressions;
      bucket.sawImpressions = true;
    }
    buckets.set(key, bucket);
  }
  return [...buckets.values()]
    .sort((a, b) => a.date.localeCompare(b.date) || (a.campaign_id ?? "").localeCompare(b.campaign_id ?? ""))
    .map((bucket) => ({
      date: bucket.date,
      campaign_id: bucket.campaign_id,
      spend_cents: Math.round(bucket.dollars * 100),
      impressions: bucket.sawImpressions ? Math.round(bucket.impressions) : undefined,
    }));
}

export const propellerProvider: CostProvider = {
  id: "propellerads",
  name: "PropellerAds",
  key_label: "API token",
  key_help: "PropellerAds API token (Profile > API Access).",
  docs_url: "https://ssp-api.propellerads.com/v5/docs",
  async fetchSpend(apiKey, range, fetchFn = fetch) {
    if (range.campaignIds && range.campaignIds.length === 0) return [];
    const raw: unknown[] = [];
    let totalPages = 1;
    for (let page = 1; page <= totalPages && page <= PROPELLER_MAX_PAGES; page++) {
      let res: Response;
      try {
        res = await fetchFn(propellerStatsUrl(range, page), {
          method: "GET",
          redirect: "manual",
          signal: AbortSignal.timeout(20_000),
          headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
        });
      } catch (err) {
        const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
        throw new Error(timedOut ? "PropellerAds API request timed out." : "PropellerAds API request failed");
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        throw new Error(`PropellerAds API ${res.status}`);
      }
      let body: unknown;
      try {
        body = await res.json();
      } catch {
        throw new Error("PropellerAds API: unexpected response shape");
      }
      const parsed = propellerPage(body);
      if (!parsed) throw new Error("PropellerAds API: unexpected response shape");
      if (parsed.totalPages > PROPELLER_MAX_PAGES) {
        throw new Error(
          `PropellerAds API returned ${parsed.totalPages} pages, above the ${PROPELLER_MAX_PAGES} page limit. Spend was not imported.`,
        );
      }
      raw.push(...parsed.rows);
      totalPages = parsed.totalPages;
      if (parsed.rows.length === 0) break;
    }
    return collapseSpent(raw);
  },
};

export const COST_PROVIDERS: Record<string, CostProvider> = {
  [adcashProvider.id]: adcashProvider,
  [propellerProvider.id]: propellerProvider,
};

/** Dashboard/API view of every cost provider. Order is registration order. */
export function publicCostProviders(): CostProviderInfo[] {
  return Object.values(COST_PROVIDERS).map(({ id, name, key_label, key_help, docs_url }) => ({
    id,
    name,
    key_label,
    key_help,
    docs_url,
  }));
}
