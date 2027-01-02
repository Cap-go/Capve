import { env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { syncSourceCost } from "../worker/cron/cost-sync";
import { getSourceSettingsRow } from "../worker/db/sources";
import {
  getDailyStats,
  upsertCampaignMapping,
  listCampaignMappings,
  deleteCampaignMapping,
} from "../worker/db/traffic-source-stats";
import { ADCASH_STATS_URL, ADCASH_TOKEN_URL } from "../worker/cron/cost-providers";
import { ADCASH_CLIENT_API, ADCASH_CLIENT_TOKEN_URL } from "../worker/cron/status-sync";
import { mockAdcashFetch } from "./adcash-fetch";
import { registerTestUser, BROWSER_HEADERS } from "./helpers";
import { initSql } from "./schema";
import { seedWaeClick } from "./wae-helpers";

const MERCHANT = "https://merchant.example.com/casino";
let authHeaders: Record<string, string>;

async function api<T>(method: string, path: string, body?: unknown, status = 200): Promise<T> {
  const res = await SELF.fetch(`http://localhost${path}`, {
    method,
    headers: authHeaders,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json();
  expect(res.status, JSON.stringify(data)).toBe(status);
  return data as T;
}

async function adcashCampaign() {
  const { traffic_source } = await api<{
    traffic_source: { id: string };
  }>("POST", "/api/sources/from-template", { template_id: "adcash", name: "Adcash pops" }, 201);
  const { program } = await api<{ program: { id: string; campaign_key: string } }>(
    "POST",
    "/api/programs",
    {
      name: `Casino ${crypto.randomUUID().slice(0, 6)}`,
      destination_url: MERCHANT,
      traffic_source_id: traffic_source.id,
    },
    201,
  );
  return { source: traffic_source, program };
}

async function click(campaignKey: string, query: string) {
  const res = await SELF.fetch(`http://localhost/c/${campaignKey}?${query}`, {
    redirect: "manual",
    headers: BROWSER_HEADERS,
  });
  expect(res.status).toBe(302);
  return new URL(res.headers.get("Location")!).searchParams.get("click_id")!;
}

const today = () => new Date().toISOString().slice(0, 10);

describe("traffic source daily stats and campaign mappings", () => {
  beforeAll(async () => {
    for (const statement of initSql.split(";").map((s) => s.trim()).filter(Boolean)) {
      await env.DB.prepare(statement).run();
    }
    ({ authHeaders } = await registerTestUser());
  });

  it("creates and lists campaign mappings", async () => {
    const { source, program } = await adcashCampaign();

    const { mapping: created } = await api<{ mapping: { external_campaign_id: string; program_id: string } }>(
      "POST",
      `/api/sources/${source.id}/campaign-mappings`,
      { program_id: program.id, external_campaign_id: "459729072" },
      201,
    );
    expect(created.external_campaign_id).toBe("459729072");
    expect(created.program_id).toBe(program.id);

    const { mappings } = await api<{ mappings: Array<{ external_campaign_id: string; program_id: string }> }>(
      "GET",
      `/api/sources/${source.id}/campaign-mappings`,
    );
    expect(mappings).toHaveLength(1);
    expect(mappings[0].external_campaign_id).toBe("459729072");
  });

  it("prevents mapping external campaign ID to wrong traffic source", async () => {
    const { source: source1, program: program1 } = await adcashCampaign();
    const { source: source2, program: program2 } = await adcashCampaign();

    await api<{ mapping: unknown }>(
      "POST",
      `/api/sources/${source1.id}/campaign-mappings`,
      { program_id: program1.id, external_campaign_id: "123" },
      201,
    );

    // Try to map source2's campaign to source1
    await api(
      "POST",
      `/api/sources/${source1.id}/campaign-mappings`,
      { program_id: program2.id, external_campaign_id: "456" },
      400,
    );
  });

  it("imports daily stats with impressions and spend from Adcash API", async () => {
    const { source, program } = await adcashCampaign();

    // Create mapping
    await upsertCampaignMapping(env.DB, {
      userId: (await env.DB.prepare("SELECT user_id FROM traffic_sources WHERE id = ?").bind(source.id).first<{ user_id: string }>())!
        .user_id,
      trafficSourceId: source.id,
      programId: program.id,
      externalCampaignId: "459729072",
    });

    // Configure API key
    await api("PUT", `/api/sources/${source.id}/settings`, { api_provider: "adcash", api_key: "test-key" });

    const day = today();
    const row = (await getSourceSettingsRow(env.DB, source.id))!;
    const result = await syncSourceCost(env, row, {
      days: [day],
      fetchFn: mockAdcashFetch([
          { date: day, campaign_id: "459729072", impressions: 84171, spend: 98.79 },
        ]),
    });

    expect(result.daily_stats_created).toBe(1);
    expect(result.total_impressions).toBe(84171);
    expect(result.total_cents).toBe(9879);
    expect(result.warning).toBeNull();

    const stats = await getDailyStats(env.DB, program.id, day, day);
    expect(stats).toHaveLength(1);
    expect(stats[0].impressions).toBe(84171);
    expect(stats[0].spend_cents).toBe(9879);
    expect(stats[0].external_campaign_id).toBe("459729072");
  });

  it("syncs impressions at zone level when available", async () => {
    const { source, program } = await adcashCampaign();

    await upsertCampaignMapping(env.DB, {
      userId: (await env.DB.prepare("SELECT user_id FROM traffic_sources WHERE id = ?").bind(source.id).first<{ user_id: string }>())!
        .user_id,
      trafficSourceId: source.id,
      programId: program.id,
      externalCampaignId: "459729072",
    });

    await api("PUT", `/api/sources/${source.id}/settings`, { api_provider: "adcash", api_key: "test-key" });

    const day = today();
    const row = (await getSourceSettingsRow(env.DB, source.id))!;
    await syncSourceCost(env, row, {
      days: [day],
      fetchFn: mockAdcashFetch([
          { date: day, campaign_id: "459729072", zone_id: "z1", impressions: 50000, spend: 60.00 },
          { date: day, campaign_id: "459729072", zone_id: "z2", impressions: 34171, spend: 38.79 },
        ]),
    });

    const stats = await getDailyStats(env.DB, program.id, day, day);
    expect(stats).toHaveLength(2);
    const totalImpressions = stats.reduce((sum, s) => sum + s.impressions, 0);
    const totalCost = stats.reduce((sum, s) => sum + s.spend_cents, 0);
    expect(totalImpressions).toBe(84171);
    expect(totalCost).toBe(9879);
  });

  it("campaign report uses daily stats cost instead of click cost when available", async () => {
    const { source, program } = await adcashCampaign();

    await upsertCampaignMapping(env.DB, {
      userId: (await env.DB.prepare("SELECT user_id FROM traffic_sources WHERE id = ?").bind(source.id).first<{ user_id: string }>())!
        .user_id,
      trafficSourceId: source.id,
      programId: program.id,
      externalCampaignId: "459729072",
    });

    // Create clicks with click-based cost (from the cost param)
    await click(program.campaign_key, "campaignid=459729072&cost=0.001");
    await click(program.campaign_key, "campaignid=459729072&cost=0.001");
    await click(program.campaign_key, "campaignid=459729072&cost=0.001");

    // Before daily stats sync: cost is from clicks (3 * 0.1 cents = 0.3 cents rounded to 0)
    const from = Date.parse(`${today()}T00:00:00Z`);
    const to = Date.parse(`${today()}T23:59:59Z`);
    let { campaigns } = await api<{
      campaigns: Array<{ id: string; metrics: { clicks: number; cost_cents: number }; cost_source?: string; impressions?: number }>;
    }>("GET", `/api/reports/campaigns?from=${from}&to=${to}`);
    let row = campaigns.find((c) => c.id === program.id)!;
    expect(row.metrics.clicks).toBe(3);
    expect(row.metrics.cost_cents).toBeLessThan(10); // Less than 10 cents

    // Sync daily stats with actual Adcash spend
    await api("PUT", `/api/sources/${source.id}/settings`, { api_provider: "adcash", api_key: "test-key" });
    const day = today();
    const settingsRow = (await getSourceSettingsRow(env.DB, source.id))!;
    await syncSourceCost(env, settingsRow, {
      days: [day],
      fetchFn: mockAdcashFetch([
          { date: day, campaign_id: "459729072", impressions: 9091, spend: 9.93 },
        ]),
    });

    // After sync: Cost stays the click sum. Spend is the API total. Profit/ROI use spend.
    const after = await api<{
      campaigns: Array<{
        id: string;
        metrics: { clicks: number; cost_cents: number; revenue_cents: number; profit_cents: number; roi: number | null };
        imported_spend_cents: number | null;
        cost_source?: string;
        impressions?: number | null;
      }>;
    }>("GET", `/api/reports/campaigns?from=${from}&to=${to}`);
    const synced = after.campaigns.find((c) => c.id === program.id)!;
    expect(synced.metrics.clicks).toBe(3);
    expect(synced.metrics.cost_cents).toBeLessThan(10);
    expect(synced.imported_spend_cents).toBe(993);
    expect(synced.metrics.profit_cents).toBe(synced.metrics.revenue_cents - 993);
    expect(synced.metrics.roi).toBe(-100);
    expect(synced.cost_source).toBe("daily_stats");
    expect(synced.impressions).toBe(9091);
  });

  it("trend report includes impressions per day", async () => {
    const { source, program } = await adcashCampaign();

    await upsertCampaignMapping(env.DB, {
      userId: (await env.DB.prepare("SELECT user_id FROM traffic_sources WHERE id = ?").bind(source.id).first<{ user_id: string }>())!
        .user_id,
      trafficSourceId: source.id,
      programId: program.id,
      externalCampaignId: "459729072",
    });

    await click(program.campaign_key, "campaignid=459729072&cost=0.001");

    await api("PUT", `/api/sources/${source.id}/settings`, { api_provider: "adcash", api_key: "test-key" });
    const day = today();
    const row = (await getSourceSettingsRow(env.DB, source.id))!;
    await syncSourceCost(env, row, {
      days: [day],
      fetchFn: mockAdcashFetch([
          { date: day, campaign_id: "459729072", impressions: 12842, spend: 14.15 },
        ]),
    });

    const from = Date.parse(`${day}T00:00:00Z`);
    const to = Date.parse(`${day}T23:59:59Z`);
    const { trends } = await api<{
      trends: Array<{ date: string; clicks: number; cost_cents: number; imported_spend_cents: number | null; impressions?: number; cost_source?: string }>;
    }>("GET", `/api/reports/campaigns/${program.id}/trends?from=${from}&to=${to}`);

    expect(trends.length).toBeGreaterThan(0);
    const dayRow = trends.find((d) => d.date === day);
    expect(dayRow).toBeDefined();
    expect(dayRow!.clicks).toBe(1);
    expect(dayRow!.cost_cents).toBe(1415);
    expect(dayRow!.imported_spend_cents).toBe(1415);
    expect(dayRow!.impressions).toBe(12842);
    expect(dayRow!.cost_source).toBe("daily_stats");
  });

  it("keeps click cost on days that were not imported", async () => {
    const { source, program } = await adcashCampaign();

    await upsertCampaignMapping(env.DB, {
      userId: (await env.DB.prepare("SELECT user_id FROM traffic_sources WHERE id = ?").bind(source.id).first<{ user_id: string }>())!
        .user_id,
      trafficSourceId: source.id,
      programId: program.id,
      externalCampaignId: "459729072",
    });

    // Day 1: clicks with cost param
    const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    
    // Create an affiliate first
    const { results: affiliates } = await env.DB.prepare("SELECT id FROM affiliates WHERE program_id = ?").bind(program.id).all<{ id: string }>();
    let affiliateId: string;
    if (!affiliates || affiliates.length === 0) {
      affiliateId = `aff-${crypto.randomUUID()}`;
      await env.DB.prepare("INSERT INTO affiliates (id, program_id, name, code, created_at) VALUES (?, ?, 'Test Aff', 'test', ?)")
        .bind(affiliateId, program.id, Date.now())
        .run();
    } else {
      affiliateId = affiliates[0].id;
    }
    
    seedWaeClick({
      id: "click-1",
      program_id: program.id,
      affiliate_id: affiliateId,
      created_at: Date.parse(`${yesterday}T12:00:00Z`),
      cost_cents: 100,
      is_bot: false,
      is_unique: true,
      user_agent: BROWSER_HEADERS["User-Agent"],
      traffic_source_id: source.id,
      ip: null,
      path_id: null,
      lander_id: null,
      offer_id: null,
      creative_id: null,
      external_id: null,
      country: null,
      continent: null,
      region: null,
      city: null,
      isp: null,
      language: null,
      connection: null,
      referrer_domain: null,
      device_type: null,
      os: null,
      browser: null,
      sub1: null,
      sub2: null,
      sub3: null,
      sub4: null,
      sub5: null,
      sub6: null,
      sub7: null,
      sub8: null,
      sub9: null,
      sub10: null,
      asn: null,
      cpa_cost_cents: null,
    });

    // Day 2: clicks with cost param + daily stats
    await click(program.campaign_key, "campaignid=459729072&cost=0.50");

    await api("PUT", `/api/sources/${source.id}/settings`, { api_provider: "adcash", api_key: "test-key" });
    const day = today();
    const row = (await getSourceSettingsRow(env.DB, source.id))!;
    await syncSourceCost(env, row, {
      days: [day],
      fetchFn: mockAdcashFetch([
          { date: day, campaign_id: "459729072", impressions: 5000, spend: 5.00 },
        ]),
    });

    const from = Date.parse(`${yesterday}T00:00:00Z`);
    const to = Date.parse(`${day}T23:59:59Z`);
    const { trends } = await api<{
      trends: Array<{
        date: string;
        clicks: number;
        cost_cents: number;
        click_cost_cents: number;
        imported_spend_cents: number | null;
        impressions: number | null;
        cost_source: string;
      }>;
    }>("GET", `/api/reports/campaigns/${program.id}/trends?from=${from}&to=${to}`);

    const yesterdayRow = trends.find((d) => d.date === yesterday)!;
    expect(yesterdayRow.click_cost_cents).toBe(100);
    expect(yesterdayRow.imported_spend_cents).toBeNull();
    // No import for this day, so its click cost still counts. A later imported day must not zero it.
    expect(yesterdayRow.cost_cents).toBe(100);
    expect(yesterdayRow.cost_source).toBe("clicks");
    expect(yesterdayRow.impressions).toBeNull();

    const todayRow = trends.find((d) => d.date === day)!;
    expect(todayRow.cost_cents).toBe(500);
    expect(todayRow.imported_spend_cents).toBe(500);
    expect(todayRow.cost_source).toBe("daily_stats");
    expect(todayRow.impressions).toBe(5000);

    const { campaigns } = await api<{
      campaigns: Array<{
        id: string;
        metrics: { cost_cents: number; revenue_cents: number; profit_cents: number };
        imported_spend_cents: number | null;
      }>;
    }>("GET", `/api/reports/campaigns?from=${from}&to=${to}`);
    const campaign = campaigns.find((item) => item.id === program.id)!;
    // Yesterday 100 click cents stay. Today's 50 click cents are replaced by 500 imported.
    expect(campaign.metrics.cost_cents).toBe(150);
    expect(campaign.imported_spend_cents).toBe(500);
    expect(campaign.metrics.profit_cents).toBe(campaign.metrics.revenue_cents - 600);
  });

  it("handles campaigns without mappings gracefully", async () => {
    const { source, program } = await adcashCampaign();

    await click(program.campaign_key, "cost=1.00");

    await api("PUT", `/api/sources/${source.id}/settings`, { api_provider: "adcash", api_key: "test-key" });
    const day = today();
    const row = (await getSourceSettingsRow(env.DB, source.id))!;
    
    // Sync returns data but doesn't create daily stats without mapping
    const result = await syncSourceCost(env, row, {
      days: [day],
      fetchFn: mockAdcashFetch([
          { date: day, campaign_id: "unmapped-campaign", impressions: 1000, spend: 10.00 },
        ]),
    });

    expect(result.daily_stats_created).toBe(0);
    expect(result.total_impressions).toBe(0);
    expect(result.warning).toMatch(/unmapped-campaign/);

    // Click cost still works. No daily stats, so Spend is empty.
    const { campaigns } = await api<{
      campaigns: Array<{ id: string; metrics: { cost_cents: number }; imported_spend_cents: number | null; impressions: number | null }>;
    }>("GET", "/api/reports/campaigns");
    const row2 = campaigns.find((c) => c.id === program.id)!;
    expect(row2.metrics.cost_cents).toBe(100);
    expect(row2.imported_spend_cents).toBeNull();
    expect(row2.impressions).toBeNull();
  });

  it("does not warn or delay spend for Adcash campaigns that do not hit Capve", async () => {
    const { source } = await adcashCampaign();
    await api("PUT", `/api/sources/${source.id}/settings`, {
      api_provider: "adcash",
      api_key: "reporting-token",
      status_api_key: "client-token",
    });
    const day = today();
    const externalLandings: Record<string, string> = {
      "459725070": "https://rebet.onelink.me/abc/track",
      "459725976": "https://rebet.onelink.me/xyz/campaign",
      "421008420": "https://hollywoodbetsaffs.click/click?o=1",
      "421009020": "https://hollywoodbetsaffs.click/go/offer",
      "421007220": "https://hollywoodbetsaffs.click/cpa",
      "459685536": "https://hollywoodbetsaffs.click/landing",
      "442137420": "https://record.inkabet.pe/C.ashx?btag=a_1",
      "442139220": "https://record.betsson.co/C.ashx?btag=a_2",
    };
    const spendRows = Object.keys(externalLandings).map((campaign_id) => ({
      date: day,
      campaign_id,
      impressions: 10,
      spend: 1.25,
    }));
    const settings = (await getSourceSettingsRow(env.DB, source.id))!;
    const result = await syncSourceCost(env, settings, {
      days: [day],
      fetchFn: async (input, init) => {
        const url = String(input);
        if (url === ADCASH_TOKEN_URL || url.startsWith(ADCASH_STATS_URL)) {
          return mockAdcashFetch(spendRows)(url, init);
        }
        if (url === ADCASH_CLIENT_TOKEN_URL) {
          return Response.json({ data: { access_token: "client-access" } });
        }
        if (url.startsWith(`${ADCASH_CLIENT_API}/campaigns/`)) {
          const id = url.slice(`${ADCASH_CLIENT_API}/campaigns/`.length);
          const landing = externalLandings[id];
          if (!landing) return new Response("missing", { status: 404 });
          return Response.json({
            data: { id: Number(id), name: `Ext ${id}`, creatives: [{ landing_url: landing }] },
          });
        }
        return new Response("unexpected", { status: 404 });
      },
    });

    expect(result.warning).toBeNull();
    expect(result.queued_groups ?? 0).toBe(0);
    expect(result.updates).toBe(0);

    const { suggestions } = await api<{
      suggestions: Array<{ id: string; external_campaign_id: string; match_kind: string; ignored: number }>;
    }>("GET", `/api/sources/${source.id}/mapping-suggestions`);
    expect(suggestions).toHaveLength(8);
    expect(suggestions.every((row) => row.match_kind === "external")).toBe(true);

    const jobs = await env.DB.prepare("SELECT COUNT(*) AS n FROM source_cost_jobs WHERE source_id = ?")
      .bind(source.id)
      .first<{ n: number }>();
    expect(jobs?.n ?? 0).toBe(0);

    const target = suggestions[0];
    const { suggestion } = await api<{ suggestion: { ignored: number } }>(
      "PATCH",
      `/api/sources/${source.id}/mapping-suggestions/${target.id}`,
      { ignored: true },
    );
    expect(suggestion.ignored).toBe(1);
  });

  it("links an external campaign on the first request and keeps a duplicate from failing", async () => {
    const { source, program } = await adcashCampaign();
    const { program: other } = await api<{ program: { id: string } }>(
      "POST",
      "/api/programs",
      {
        name: `Casino ${crypto.randomUUID().slice(0, 6)}`,
        destination_url: MERCHANT,
        traffic_source_id: source.id,
      },
      201,
    );

    const first = await api<{ mapping: { id: string; program_id: string; external_campaign_id: string } }>(
      "POST",
      `/api/sources/${source.id}/campaign-mappings`,
      { program_id: program.id, external_campaign_id: "459729072" },
      201,
    );
    const again = await api<{ mapping: { id: string; program_id: string } }>(
      "POST",
      `/api/sources/${source.id}/campaign-mappings`,
      { program_id: program.id, external_campaign_id: "459729072" },
      201,
    );
    expect(again.mapping.id).toBe(first.mapping.id);

    const moved = await api<{ mapping: { id: string; program_id: string } }>(
      "POST",
      `/api/sources/${source.id}/campaign-mappings`,
      { program_id: other.id, external_campaign_id: "459729072" },
      201,
    );
    expect(moved.mapping.id).toBe(first.mapping.id);
    expect(moved.mapping.program_id).toBe(other.id);

    const { mappings } = await api<{ mappings: Array<{ id: string; program_id: string; external_campaign_id: string }> }>(
      "GET",
      `/api/sources/${source.id}/campaign-mappings`,
    );
    expect(mappings).toHaveLength(1);
    expect(mappings[0]).toMatchObject({
      id: first.mapping.id,
      program_id: other.id,
      external_campaign_id: "459729072",
    });
  });

  it("accepts two simultaneous first links for the same external campaign id", async () => {
    const { source, program } = await adcashCampaign();
    const body = JSON.stringify({ program_id: program.id, external_campaign_id: "race-459729072" });
    const [left, right] = await Promise.all([
      SELF.fetch(`http://localhost/api/sources/${source.id}/campaign-mappings`, { method: "POST", headers: authHeaders, body }),
      SELF.fetch(`http://localhost/api/sources/${source.id}/campaign-mappings`, { method: "POST", headers: authHeaders, body }),
    ]);
    const leftBody = await left.json();
    const rightBody = await right.json();
    expect(left.status, JSON.stringify(leftBody)).toBe(201);
    expect(right.status, JSON.stringify(rightBody)).toBe(201);
    const { mappings } = await api<{ mappings: unknown[] }>("GET", `/api/sources/${source.id}/campaign-mappings`);
    expect(mappings).toHaveLength(1);
  });

  it("deletes campaign mapping", async () => {
    const { source, program } = await adcashCampaign();

    const { mapping } = await api<{ mapping: { id: string } }>(
      "POST",
      `/api/sources/${source.id}/campaign-mappings`,
      { program_id: program.id, external_campaign_id: "test-123" },
      201,
    );

    await api("DELETE", `/api/sources/${source.id}/campaign-mappings/${mapping.id}`);

    const { mappings } = await api<{ mappings: unknown[] }>("GET", `/api/sources/${source.id}/campaign-mappings`);
    expect(mappings).toHaveLength(0);
  });
});
