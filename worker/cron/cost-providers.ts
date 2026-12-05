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

export interface CostProvider extends CostProviderInfo {
  /** Spend for each day in [from, to] (YYYY-MM-DD, inclusive, UTC). Throws on API errors. */
  fetchSpend(apiKey: string, range: { from: string; to: string }, fetchFn?: FetchFn): Promise<SpendRow[]>;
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
 * Adcash advertiser statistics.
 *
 * TODO(adcash-api): confirm the endpoint, auth header and field names against the Adcash
 * advertiser API docs (https://adcash.com) with a real key. The parser below accepts the common
 * shapes (`data` / `rows` / `items` / top-level array, `spend` / `cost` / `expenses` in
 * currency units) so only `ADCASH_STATS_URL` and the query params should need adjusting.
 */
export const ADCASH_STATS_URL = "https://api.adcash.com/v2/advertiser/statistics";

export const adcashProvider: CostProvider = {
  id: "adcash",
  name: "Adcash",
  key_label: "Reporting API token",
  key_help:
    "Paste the Reporting API token from Adcash → Settings → API Tokens. Client API creates campaigns. Capve does not use it for spend.",
  docs_url: "https://support.adcash.com/en/",
  async fetchSpend(apiKey, range, fetchFn = fetch) {
    const url = new URL(ADCASH_STATS_URL);
    url.searchParams.set("date_from", range.from);
    url.searchParams.set("date_to", range.to);
    url.searchParams.set("group_by", "date,campaign,zone");
    const res = await fetchFn(url.toString(), {
      headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
    });
    if (!res.ok) {
      const text = await res.text();
      // Don't include response body in error to avoid leaking sensitive data
      throw new Error(`Adcash API ${res.status}`);
    }
    const body = (await res.json()) as unknown;
    const list = Array.isArray(body)
      ? body
      : ((body as Record<string, unknown>)?.data ??
        (body as Record<string, unknown>)?.rows ??
        (body as Record<string, unknown>)?.items);
    if (!Array.isArray(list)) throw new Error("Adcash API: unexpected response shape");

    const rows: SpendRow[] = [];
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const row = item as Record<string, unknown>;
      const date = firstString(row, ["date", "day"])?.slice(0, 10);
      const spend = firstNumber(row, ["spend", "cost", "expenses", "amount"]);
      if (!date || spend === undefined || spend < 0) continue;
      const impressions = firstNumber(row, ["impressions", "impression", "imps", "imp"]);
      rows.push({
        date,
        campaign_id: firstString(row, ["campaign_id", "campaignId", "campaign"]),
        zone_id: firstString(row, ["zone_id", "zoneId", "zone"]),
        // Major units in the advertiser wallet currency (EUR or USD at Adcash signup).
        // No FX conversion: cents here match [redirection_cost], not the report's revenue currency.
        spend_cents: Math.round(spend * 100),
        impressions: impressions !== undefined && impressions >= 0 ? Math.round(impressions) : undefined,
      });
    }
    return rows;
  },
};

/**
 * PropellerAds advertiser statistics (SSP API v5).
 * POST /adv/statistics — https://ssp-api.propellerads.com/v5/docs
 * `day_from` / `day_to` are calendar bounds; `tz: "+0000"` makes those days UTC, matching Capve.
 * `spent` / `money` are the PropellerAds wallet (USD). Stored as cents with no FX conversion.
 * Reports label those cents with the traffic source's account currency. Set that source to USD.
 */
export const PROPELLER_STATS_URL = "https://ssp-api.propellerads.com/v5/adv/statistics";

function utcDay(value: string | undefined): string | undefined {
  const day = value?.slice(0, 10);
  if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return undefined;
  const parsed = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== day) return undefined;
  return day;
}

function statList(body: unknown): unknown[] | null {
  if (Array.isArray(body)) return body;
  if (!body || typeof body !== "object") return null;
  const record = body as Record<string, unknown>;
  const list = record.data ?? record.rows ?? record.items;
  return Array.isArray(list) ? list : null;
}

export const propellerProvider: CostProvider = {
  id: "propellerads",
  name: "PropellerAds",
  key_label: "API token",
  key_help: "PropellerAds API token (Profile > API Access).",
  docs_url: "https://ssp-api.propellerads.com/v5/docs",
  async fetchSpend(apiKey, range, fetchFn = fetch) {
    let res: Response;
    try {
      res = await fetchFn(PROPELLER_STATS_URL, {
        method: "POST",
        redirect: "manual",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          group_by: ["date_time", "campaign_id", "zone_id"],
          day_from: `${range.from} 00:00:00`,
          day_to: `${range.to} 23:59:59`,
          tz: "+0000",
        }),
      });
    } catch {
      throw new Error("PropellerAds API request failed");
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
    const list = statList(body);
    if (!list) throw new Error("PropellerAds API: unexpected response shape");

    const rows: SpendRow[] = [];
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const row = item as Record<string, unknown>;
      const date = utcDay(firstString(row, ["date_time", "date", "day"]));
      if (!date) continue;
      const spend = firstNumber(row, ["spent", "money"]);
      if (spend === undefined || spend < 0) continue;
      const impressions = firstNumber(row, ["impressions", "impression", "imps", "imp"]);
      rows.push({
        date,
        campaign_id: firstString(row, ["campaign_id", "campaignId", "campaign"]),
        zone_id: firstString(row, ["zone_id", "zoneId", "zone"]),
        spend_cents: Math.round(spend * 100),
        impressions: impressions !== undefined && impressions >= 0 ? Math.round(impressions) : undefined,
      });
    }
    return rows;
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
