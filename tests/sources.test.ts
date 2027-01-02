import { env, fetchMock, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { adcashProvider, ADCASH_STATS_URL, ADCASH_TOKEN_URL, PROPELLER_MAX_PAGES, PROPELLER_STATS_URL, propellerProvider, publicCostProviders } from "../worker/cron/cost-providers";
import {
  costApiKeyLabel,
  costApiMissingKey,
  spendingApiCanSave,
  spendingApiCanSync,
  spendingApiSyncBlockReason,
  type CostProviderInfo,
  type SpendingApiForm,
} from "../src/lib/cost-api-copy";
import { syncAllSourceCosts, syncSourceCost } from "../worker/cron/cost-sync";
import { getSourceSettingsRow } from "../worker/db/sources";
import { packStatementGroups, replaceSourceDailyStats } from "../worker/db/traffic-source-stats";
import { parseCostCents } from "../worker/lib/click-context";
import {
  ADCASH_POSTBACK_URL,
  applySourceTokens,
  normalizePropellerTokens,
  parseTokens,
  propellerTokenConflict,
  SOURCE_TEMPLATES,
  trackingUrlWithMacros,
  type SourceToken,
} from "../worker/lib/source-templates";
import { mockAdcashFetch } from "./adcash-fetch";
import { registerTestUser } from "./helpers";
import { initSql } from "./schema";
import { unpackRawMeta } from "../worker/lib/wae-clicks";
import { localWaePoints, localWaeUpdateClickCreatedAt } from "../worker/lib/wae-local";
import propellerMigration from "../migrations/0035_fix_propellerads_macros.sql?raw";
import propellerLiveMigration from "../migrations/0037_fix_propellerads_live_macros.sql?raw";
import creativeMigration from "../migrations/0040_creative_tokens.sql?raw";

const MERCHANT = "https://merchant.example.com/casino";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";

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
  const { traffic_source, settings, postback, postbacks } = await api<{
    traffic_source: { id: string; cost_type: string; currency: string };
    settings: { tokens: Array<{ param: string; slot: string; macro?: string }>; api_provider: string | null };
    postback: { url: string; event: string | null } | null;
    postbacks: Array<{ url: string; event: string | null }>;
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
  return { source: traffic_source, settings, postback, postbacks, program };
}

async function click(campaignKey: string, query: string) {
  const res = await SELF.fetch(`http://localhost/c/${campaignKey}?${query}`, {
    redirect: "manual",
    headers: { "User-Agent": UA },
  });
  expect(res.status).toBe(302);
  return new URL(res.headers.get("Location")!).searchParams.get("click_id")!;
}

async function clickRow(clickId: string) {
  const pt = localWaePoints().find((p) => p.blobs[0] === "click" && p.blobs[16] === clickId);
  if (!pt) return null;
  const meta = unpackRawMeta(pt.blobs[19]);
  return {
    sub1: pt.blobs[11] || null,
    sub2: pt.blobs[12] || null,
    sub3: pt.blobs[13] || null,
    sub4: pt.blobs[14] || null,
    external_id: meta.external_id,
    cost_cents: pt.doubles[8] > 0 ? null : pt.doubles[5],
  };
}

const today = () => new Date().toISOString().slice(0, 10);

const PROPELLER_QUERY =
  "zoneid={zone_id}&campaignid={campaign_id}&creativeid={bannerid}&country={country}&cost={cost}&clickid=${SUBID}";

function propellerPairs(tokens: Array<{ param: string; macro?: string }>) {
  return tokens.map((token) => `${token.param}=${token.macro}`);
}

async function runSql(sql: string) {
  for (const statement of sql.split(";").map((part) => part.trim()).filter(Boolean)) {
    await env.DB.prepare(statement).run();
  }
}

async function settingsRow(sourceId: string) {
  return env.DB.prepare("SELECT * FROM traffic_source_settings WHERE traffic_source_id = ?")
    .bind(sourceId)
    .first<{
      traffic_source_id: string;
      user_id: string;
      template: string | null;
      tokens: string;
      api_provider: string | null;
      api_key_sealed: string | null;
      last_sync_at: number | null;
      last_sync_error: string | null;
      updated_at: number;
    }>();
}

describe("traffic source templates, tokens and cost", () => {
  beforeAll(async () => {
    for (const statement of initSql.split(";").map((s) => s.trim()).filter(Boolean)) {
      await env.DB.prepare(statement).run();
    }
    ({ authHeaders } = await registerTestUser());
  });

  it("lists built-in source and network templates", async () => {
    const data = await api<{
      traffic_sources: Array<{ id: string }>;
      networks: Array<{ id: string; incoming_postback_urls: { default: string; ftd: string } }>;
    }>("GET", "/api/sources/templates");
    const ids = data.traffic_sources.map((t) => t.id);
    for (const id of ["adcash", "propellerads", "richads", "zeropark", "trafficstars", "facebook", "google-ads", "tiktok"]) {
      expect(ids).toContain(id);
    }
    const everflow = data.networks.find((n) => n.id === "everflow")!;
    expect(everflow.incoming_postback_urls.ftd).toBe(
      "http://localhost:5173/click?cnv_id={sub1}&payout={payout_amount}&event=ftd",
    );
    const yesplay = data.networks.find((n) => n.id === "yesplay")!;
    expect(yesplay.incoming_postback_urls.default).toBe("http://localhost:5173/click?cnv_id=${subid1}");
    expect(yesplay.incoming_postback_urls.ftd).toBe(
      "http://localhost:5173/click?cnv_id=${subid1}&event=ftd",
    );
  });

  it("every built-in template has valid tokens", () => {
    for (const template of SOURCE_TEMPLATES) {
      expect(parseTokens(template.tokens), template.id).toEqual(template.tokens);
    }
  });

  it("creates a traffic source from a template with tokens and postback", async () => {
    const { source, settings, postback, postbacks } = await adcashCampaign();
    expect(source.cost_type).toBe("cpm");
    expect(source.currency).toBe("EUR");
    expect(settings.api_provider).toBe("adcash");
    expect(settings.tokens.find((t) => t.slot === "cost")?.macro).toBe("[redirection_cost]");
    expect(settings.tokens.find((t) => t.param === "zoneid")?.slot).toBe("sub1");
    expect(postback?.event).toBe("registration");
    expect(postback?.url).toBe(ADCASH_POSTBACK_URL);
    expect(postbacks.map((row) => row.event)).toEqual(["registration", "ftd"]);
    expect(postbacks.every((row) => row.url === ADCASH_POSTBACK_URL && !row.url.includes("payout"))).toBe(true);
  });

  it("marks Adcash verified and keeps a single all-events postback for other presets", async () => {
    const adcash = SOURCE_TEMPLATES.find((template) => template.id === "adcash")!;
    expect(adcash.verified).toBe(true);
    expect(adcash.cost_api).toBe("adcash");
    expect(adcash.tokens.map((token) => `${token.param}=${token.macro}`)).toEqual([
      "zoneid=[zone]",
      "campaignid=[campaign]",
      "country=[country]",
      "creativeid=[ban]",
      "cost=[redirection_cost]",
      "clickid=[clickid]",
    ]);
    const listed = await api<{
      traffic_sources: Array<{ id: string; verified: boolean; cost_api: string | null; postbacks: Array<{ event: string | null; url: string }> }>;
    }>("GET", "/api/sources/templates");
    const listedAdcash = listed.traffic_sources.find((template) => template.id === "adcash")!;
    expect(listedAdcash.verified).toBe(true);
    expect(listedAdcash.cost_api).toBe("adcash");
    expect(listedAdcash.postbacks).toEqual([
      { event: "registration", url: ADCASH_POSTBACK_URL },
      { event: "ftd", url: ADCASH_POSTBACK_URL },
    ]);
    const propeller = await api<{
      settings: { api_provider: string | null };
      postback: { event: string | null; url: string } | null;
      postbacks: Array<{ event: string | null; url: string }>;
    }>("POST", "/api/sources/from-template", { template_id: "propellerads", name: "Propeller one" }, 201);
    expect(propeller.settings.api_provider).toBe("propellerads");
    expect(propeller.postbacks).toHaveLength(1);
    expect(propeller.postback?.event).toBeNull();
    expect(propeller.postback?.url).toContain("visitor_id={external_id}");
    expect(propeller.postback?.url).toContain("payout={payout}");
    expect(propeller.postbacks[0]).toEqual(propeller.postback);
    const rich = SOURCE_TEMPLATES.find((template) => template.id === "richads")!;
    const listedRich = listed.traffic_sources.find((template) => template.id === "richads")!;
    expect(listedRich.postbacks).toEqual([{ event: null, url: rich.postback_url }]);
  });

  it("builds ad link with traffic source macros for Adcash", async () => {
    const { program } = await adcashCampaign();
    const data = await api<{
      traffic_source_id: string | null;
      campaign_url: string | null;
      tracking_url: string | null;
      tokens: Array<{ param: string; macro?: string }>;
    }>("GET", `/api/campaigns/${program.id}/source-link`);
    expect(data.campaign_url).toBe(`http://localhost:5173/c/${program.campaign_key}`);
    expect(data.tracking_url).toContain("?zoneid=[zone]");
    expect(data.tracking_url).toContain("campaignid=[campaign]");
    expect(data.tracking_url).toContain("country=[country]");
    expect(data.tracking_url).toContain("creativeid=[ban]");
    expect(data.tracking_url).toContain("cost=[redirection_cost]");
    expect(data.tracking_url).toContain("clickid=[clickid]");
    expect(data.tokens.length).toBeGreaterThan(0);
  });

  it("PropellerAds template defaults are the live campaign macros", () => {
    const template = SOURCE_TEMPLATES.find((item) => item.id === "propellerads");
    expect(template).toBeTruthy();
    expect(template!.cost_api).toBe("propellerads");
    expect(propellerPairs(template!.tokens)).toEqual([
      "zoneid={zone_id}",
      "campaignid={campaign_id}",
      "creativeid={bannerid}",
      "country={country}",
      "cost={cost}",
      "clickid=${SUBID}",
    ]);
    expect(trackingUrlWithMacros("https://capve.app/c/key", template!.tokens)).toBe(
      `https://capve.app/c/key?${PROPELLER_QUERY}`,
    );
  });

  it("normalizes broken PropellerAds tokens and leaves custom ones", () => {
    const uppercase: SourceToken[] = [
      { param: "zoneid", name: "Zone", slot: "sub1", macro: "${ZONEID}", kind: "zone" },
      { param: "campaignid", name: "Campaign", slot: "sub2", macro: "${CAMPAIGNID}", kind: "campaign" },
      { param: "bannerid", name: "Creative", slot: "sub3", macro: "${BANNERID}" },
      { param: "geo", name: "Country", slot: "sub4", macro: "${GEO}" },
      { param: "cost", name: "Cost", slot: "cost", macro: "${COST}" },
      { param: "clickid", name: "Click ID", slot: "external_id", macro: "${SUBID}" },
      { param: "os", name: "OS", slot: "sub5", macro: "{os}" },
    ];
    expect(propellerPairs(normalizePropellerTokens(uppercase))).toEqual([
      "zoneid={zone_id}",
      "campaignid={campaign_id}",
      "country={country}",
      "cost={cost}",
      "clickid=${SUBID}",
      "os={os}",
    ]);

    const lowercase: SourceToken[] = [
      { param: "zoneid", name: "Zone", slot: "sub1", macro: "${zoneid}", kind: "zone" },
      { param: "campaignid", name: "Campaign", slot: "sub2", macro: "${campaignid}", kind: "campaign" },
      { param: "geo", name: "Country", slot: "sub4", macro: "${geo}" },
      { param: "cost", name: "Cost", slot: "cost", macro: "${cost}" },
      { param: "clickid", name: "Click ID", slot: "external_id", macro: "${SUBID}" },
    ];
    expect(propellerPairs(normalizePropellerTokens(lowercase))).toEqual([
      "zoneid={zone_id}",
      "campaignid={campaign_id}",
      "country={country}",
      "cost={cost}",
      "clickid=${SUBID}",
    ]);

    const already: SourceToken[] = [
      { param: "zoneid", name: "Zone", slot: "sub1", macro: "{zone_id}", kind: "zone" },
      { param: "clickid", name: "Click ID", slot: "external_id", macro: "${SUBID}" },
      { param: "note", name: "Note", slot: "sub6", macro: "${custom}" },
    ];
    expect(normalizePropellerTokens(already)).toEqual(already);

    const mixedCase: SourceToken[] = [
      { param: "zoneid", name: "Zone", slot: "sub1", macro: "${ZoneId}", kind: "zone" },
      { param: "campaignid", name: "Campaign", slot: "sub2", macro: "${CampaignId}", kind: "campaign" },
      { param: "GEO", name: "Geo code", slot: "sub4", macro: "${Geo}" },
      { param: "cost", name: "Cost", slot: "cost", macro: "${Cost}" },
      { param: "clickid", name: "Click ID", slot: "external_id", macro: "${SUBID}" },
    ];
    expect(propellerPairs(normalizePropellerTokens(mixedCase))).toEqual([
      "zoneid={zone_id}",
      "campaignid={campaign_id}",
      "country={country}",
      "cost={cost}",
      "clickid=${SUBID}",
    ]);
    expect(normalizePropellerTokens(mixedCase).find((token) => token.param === "country")?.name).toBe("Geo code");

    const collision: SourceToken[] = [
      { param: "geo", name: "Geo code", slot: "sub4", macro: "${geo}" },
      { param: "country", name: "Country", slot: "sub9", macro: "{country}" },
    ];
    expect(normalizePropellerTokens(collision)).toEqual([
      { param: "country", name: "Country", slot: "sub9", macro: "{country}" },
    ]);

    const mixedCountry: SourceToken[] = [
      { param: "GEO", name: "Geo code", slot: "sub4", macro: "${Geo}" },
      { param: "Country", name: "Country", slot: "sub9", macro: "{country}" },
    ];
    expect(normalizePropellerTokens(mixedCountry)).toEqual([
      { param: "Country", name: "Country", slot: "sub9", macro: "{country}" },
    ]);
    expect(propellerTokenConflict(mixedCountry)).toBe("Duplicate token param: country");

    const inherited: SourceToken[] = [
      { param: "clickid", name: "Click ID", slot: "external_id", macro: "constructor" },
      { param: "zoneid", name: "Zone", slot: "sub1", macro: "toString" },
    ];
    expect(normalizePropellerTokens(inherited)).toEqual(inherited);
  });

  it("builds ad link with traffic source macros for PropellerAds", async () => {
    const { traffic_source } = await api<{
      traffic_source: { id: string };
    }>("POST", "/api/sources/from-template", { template_id: "propellerads", name: "PropellerAds" }, 201);
    const { program } = await api<{ program: { id: string; campaign_key: string } }>(
      "POST",
      "/api/programs",
      {
        name: `PropellerAds ${crypto.randomUUID().slice(0, 6)}`,
        destination_url: MERCHANT,
        traffic_source_id: traffic_source.id,
      },
      201,
    );
    const data = await api<{
      tracking_url: string | null;
      tokens: Array<{ param: string; macro?: string }>;
    }>("GET", `/api/campaigns/${program.id}/source-link`);
    expect(data.tracking_url?.split("?")[1]).toBe(PROPELLER_QUERY);
    expect(propellerPairs(data.tokens)).toEqual([
      "zoneid={zone_id}",
      "campaignid={campaign_id}",
      "creativeid={bannerid}",
      "country={country}",
      "cost={cost}",
      "clickid=${SUBID}",
    ]);
  });

  it("rewrites a stored broken PropellerAds link before and after the migration", async () => {
    const { traffic_source } = await api<{ traffic_source: { id: string } }>(
      "POST",
      "/api/sources/from-template",
      { template_id: "propellerads", name: "PropellerAds legacy" },
      201,
    );
    await api("PUT", `/api/sources/${traffic_source.id}/settings`, { api_provider: null, api_key: "keep-me" });
    const beforeSave = (await settingsRow(traffic_source.id))!;
    const legacy = JSON.stringify([
      { param: "zoneid", name: "Zone", slot: "sub1", macro: "${ZONEID}", kind: "zone" },
      { param: "campaignid", name: "Campaign", slot: "sub2", macro: "${CAMPAIGNID}", kind: "campaign" },
      { param: "bannerid", name: "Creative", slot: "sub3", macro: "${BANNERID}" },
      { param: "geo", name: "Country", slot: "sub4", macro: "${GEO}" },
      { param: "cost", name: "Cost", slot: "cost", macro: "${COST}" },
      { param: "clickid", name: "Click ID", slot: "external_id", macro: "${SUBID}" },
      { param: "os", name: "OS", slot: "sub5", macro: "{os}" },
    ]);
    await env.DB.prepare(
      "UPDATE traffic_source_settings SET tokens = ?, updated_at = ? WHERE traffic_source_id = ?",
    )
      .bind(legacy, beforeSave.updated_at, traffic_source.id)
      .run();

    const { traffic_source: lowerSource } = await api<{ traffic_source: { id: string } }>(
      "POST",
      "/api/sources/from-template",
      { template_id: "propellerads", name: "PropellerAds lower" },
      201,
    );
    const lower = JSON.stringify([
      { param: "zoneid", name: "Zone", slot: "sub1", macro: "${zoneid}", kind: "zone" },
      { param: "campaignid", name: "Campaign", slot: "sub2", macro: "${campaignid}", kind: "campaign" },
      { param: "country", name: "Country", slot: "sub4", macro: "${geo}" },
      { param: "cost", name: "Cost", slot: "cost", macro: "${cost}" },
      { param: "clickid", name: "Click ID", slot: "external_id", macro: "${SUBID}" },
    ]);
    const lowerBefore = (await settingsRow(lowerSource.id))!;
    await env.DB.prepare("UPDATE traffic_source_settings SET tokens = ? WHERE traffic_source_id = ?")
      .bind(lower, lowerSource.id)
      .run();

    const { program } = await api<{ program: { id: string } }>(
      "POST",
      "/api/programs",
      {
        name: `Legacy Propeller ${crypto.randomUUID().slice(0, 6)}`,
        destination_url: MERCHANT,
        traffic_source_id: traffic_source.id,
      },
      201,
    );
    const data = await api<{ tracking_url: string | null }>("GET", `/api/campaigns/${program.id}/source-link`);
    expect(data.tracking_url?.split("?")[1]).toBe(
      "zoneid={zone_id}&campaignid={campaign_id}&country={country}&cost={cost}&clickid=${SUBID}&os={os}&creativeid={bannerid}",
    );

    const { traffic_source: bannerLast } = await api<{ traffic_source: { id: string } }>(
      "POST",
      "/api/sources/from-template",
      { template_id: "propellerads", name: "PropellerAds banner last" },
      201,
    );
    const bannerLastTokens = JSON.stringify([
      { param: "zoneid", name: "Zone", slot: "sub1", macro: "${zoneid}", kind: "zone" },
      { param: "campaignid", name: "Campaign", slot: "sub2", macro: "${campaignid}", kind: "campaign" },
      { param: "bannerid", name: "Creative", slot: "sub3", macro: "${bannerid}" },
    ]);
    await env.DB.prepare("UPDATE traffic_source_settings SET tokens = ? WHERE traffic_source_id = ?")
      .bind(bannerLastTokens, bannerLast.id)
      .run();

    const { traffic_source: labeled } = await api<{ traffic_source: { id: string } }>(
      "POST",
      "/api/sources/from-template",
      { template_id: "propellerads", name: "PropellerAds labeled" },
      201,
    );
    const labeledTokens = JSON.stringify([
      { param: "zoneid", name: "Zone", slot: "sub1", macro: "${ZoneId}", kind: "zone" },
      { param: "campaignid", name: "Camp", slot: "sub2", macro: "${CampaignId}", kind: "campaign" },
      { param: "geo", name: "Geo code", slot: "sub4", macro: "${Geo}" },
      { param: "cost", name: "Spend", slot: "cost", macro: "${Cost}" },
      { param: "clickid", name: "Click ID", slot: "external_id", macro: "${SUBID}" },
    ]);
    const labeledBefore = (await settingsRow(labeled.id))!;
    await env.DB.prepare(
      "UPDATE traffic_source_settings SET tokens = ?, updated_at = ? WHERE traffic_source_id = ?",
    )
      .bind(labeledTokens, labeledBefore.updated_at, labeled.id)
      .run();

    const { traffic_source: both } = await api<{ traffic_source: { id: string } }>(
      "POST",
      "/api/sources/from-template",
      { template_id: "propellerads", name: "PropellerAds both countries" },
      201,
    );
    const bothTokens = JSON.stringify([
      { param: "geo", name: "Geo code", slot: "sub4", macro: "${geo}" },
      { param: "country", name: "Country", slot: "sub9", macro: "{country}" },
      { param: "clickid", name: "Click ID", slot: "external_id", macro: "${SUBID}" },
    ]);
    await env.DB.prepare("UPDATE traffic_source_settings SET tokens = ? WHERE traffic_source_id = ?")
      .bind(bothTokens, both.id)
      .run();

    const { traffic_source: customBanner } = await api<{ traffic_source: { id: string } }>(
      "POST",
      "/api/sources/from-template",
      { template_id: "propellerads", name: "PropellerAds custom banner" },
      201,
    );
    const customBannerTokens = JSON.stringify([
      { param: "clickid", name: "Click ID", slot: "external_id", macro: "${SUBID}" },
      { param: "BannerId", name: "Banner code", slot: "sub8", macro: "${BannerId}" },
    ]);
    const customBannerBefore = (await settingsRow(customBanner.id))!;
    await env.DB.prepare(
      "UPDATE traffic_source_settings SET tokens = ?, updated_at = ? WHERE traffic_source_id = ?",
    )
      .bind(customBannerTokens, customBannerBefore.updated_at, customBanner.id)
      .run();

    const { traffic_source: spacedCountry } = await api<{ traffic_source: { id: string } }>(
      "POST",
      "/api/sources/from-template",
      { template_id: "propellerads", name: "PropellerAds spaced country" },
      201,
    );
    const spacedCountryTokens = `[
      { "param": "GEO", "name": "Geo code", "slot": "sub4", "macro": "\${Geo}" },
      { "param": "Country", "name": "Country", "slot": "sub9", "macro": "{country}" }
    ]`;
    await env.DB.prepare("UPDATE traffic_source_settings SET tokens = ? WHERE traffic_source_id = ?")
      .bind(spacedCountryTokens, spacedCountry.id)
      .run();

    const { traffic_source: noMacro } = await api<{ traffic_source: { id: string } }>(
      "POST",
      "/api/sources/from-template",
      { template_id: "propellerads", name: "PropellerAds no macro" },
      201,
    );
    const noMacroTokens = JSON.stringify([
      { param: "zoneid", name: "Zone", slot: "sub1", macro: "${zoneid}", kind: "zone" },
      { param: "os", name: "OS", slot: "sub5" },
    ]);
    await env.DB.prepare("UPDATE traffic_source_settings SET tokens = ? WHERE traffic_source_id = ?")
      .bind(noMacroTokens, noMacro.id)
      .run();

    const { source: adcash } = await adcashCampaign();
    const adcashTokens = JSON.stringify([
      { param: "zoneid", name: "Zone", slot: "sub1", macro: "${ZONEID}", kind: "zone" },
      { param: "geo", name: "Geo", slot: "sub4", macro: "${GEO}" },
      { param: "cost", name: "Cost", slot: "cost", macro: "${COST}" },
      { param: "clickid", name: "Click ID", slot: "external_id", macro: "${SUBID}" },
    ]);
    await env.DB.prepare(
      "UPDATE traffic_source_settings SET tokens = ?, updated_at = ? WHERE traffic_source_id = ?",
    )
      .bind(adcashTokens, 111, adcash.id)
      .run();

    await runSql(propellerMigration);
    await runSql(propellerLiveMigration);

    const stored = (await settingsRow(traffic_source.id))!;
    expect(propellerPairs(JSON.parse(stored.tokens))).toEqual([
      "zoneid={zone_id}",
      "campaignid={campaign_id}",
      "country={country}",
      "cost={cost}",
      "clickid=${SUBID}",
      "os={os}",
    ]);
    expect(stored.user_id).toBe(beforeSave.user_id);
    expect(stored.template).toBe("propellerads");
    expect(stored.api_provider).toBe(beforeSave.api_provider);
    expect(stored.api_key_sealed).toBe(beforeSave.api_key_sealed);
    expect(stored.last_sync_at).toBe(beforeSave.last_sync_at);
    expect(stored.last_sync_error).toBe(beforeSave.last_sync_error);
    expect(stored.updated_at).toBe(beforeSave.updated_at);
    expect(stored.api_key_sealed).toMatch(/^v1\./);

    const lowerStored = (await settingsRow(lowerSource.id))!;
    expect(propellerPairs(JSON.parse(lowerStored.tokens))).toEqual([
      "zoneid={zone_id}",
      "campaignid={campaign_id}",
      "country={country}",
      "cost={cost}",
      "clickid=${SUBID}",
    ]);
    expect(lowerStored.updated_at).toBe(lowerBefore.updated_at);
    expect(lowerStored.user_id).toBe(lowerBefore.user_id);

    const labeledStored = (await settingsRow(labeled.id))!;
    const labeledParsed = JSON.parse(labeledStored.tokens) as Array<{ param: string; name: string; macro?: string }>;
    expect(propellerPairs(labeledParsed)).toEqual([
      "zoneid={zone_id}",
      "campaignid={campaign_id}",
      "country={country}",
      "cost={cost}",
      "clickid=${SUBID}",
    ]);
    expect(labeledParsed.find((token) => token.param === "country")).toMatchObject({ name: "Geo code" });
    expect(labeledStored.updated_at).toBe(labeledBefore.updated_at);

    const bothStored = JSON.parse((await settingsRow(both.id))!.tokens) as Array<{
      param: string;
      name: string;
      slot: string;
    }>;
    expect(bothStored.map((token) => token.param)).toEqual(["country", "clickid"]);
    expect(bothStored[0]).toMatchObject({ name: "Country", slot: "sub9" });

    const adcashAfter = (await settingsRow(adcash.id))!;
    expect(adcashAfter.tokens).toBe(adcashTokens);
    expect(adcashAfter.updated_at).toBe(111);

    const customBannerStored = (await settingsRow(customBanner.id))!;
    expect(JSON.parse(customBannerStored.tokens).map((token: { param: string }) => token.param)).toEqual([
      "clickid",
    ]);
    expect(customBannerStored.updated_at).toBe(customBannerBefore.updated_at);

    const spacedStored = JSON.parse((await settingsRow(spacedCountry.id))!.tokens) as Array<{
      param: string;
      name: string;
      slot: string;
    }>;
    expect(spacedStored).toEqual([
      { param: "Country", name: "Country", slot: "sub9", macro: "{country}" },
    ]);

    const noMacroStored = JSON.parse((await settingsRow(noMacro.id))!.tokens) as Array<{
      param: string;
      name: string;
      macro?: string;
    }>;
    expect(noMacroStored.map((token) => token.param)).toEqual(["zoneid", "os"]);
    expect(noMacroStored[0]?.macro).toBe("{zone_id}");
    expect(noMacroStored[1]?.macro).toBeUndefined();

    const cleanedLast = (await settingsRow(bannerLast.id))!;
    expect(JSON.parse(cleanedLast.tokens).map((token: { param: string }) => token.param)).toEqual([
      "zoneid",
      "campaignid",
    ]);
    expect(propellerPairs(JSON.parse(cleanedLast.tokens))).toEqual([
      "zoneid={zone_id}",
      "campaignid={campaign_id}",
    ]);

    const once = stored.tokens;
    await runSql(propellerLiveMigration);
    expect((await settingsRow(traffic_source.id))!.tokens).toBe(once);
    expect((await settingsRow(traffic_source.id))!.updated_at).toBe(beforeSave.updated_at);
  });

  it("persists corrected PropellerAds macros when settings are saved", async () => {
    const { traffic_source } = await api<{ traffic_source: { id: string } }>(
      "POST",
      "/api/sources/from-template",
      { template_id: "propellerads", name: "PropellerAds save" },
      201,
    );
    await api("PUT", `/api/sources/${traffic_source.id}/settings`, {
      tokens: [
        { param: "zoneid", name: "Zone", slot: "sub1", macro: "${zoneid}", kind: "zone" },
        { param: "campaignid", name: "Campaign", slot: "sub2", macro: "${campaignid}", kind: "campaign" },
        { param: "geo", name: "Country", slot: "sub4", macro: "${geo}" },
        { param: "cost", name: "Cost", slot: "cost", macro: "${cost}" },
        { param: "clickid", name: "Click ID", slot: "external_id", macro: "${SUBID}" },
        { param: "os", name: "OS", slot: "sub5", macro: "{os}" },
      ],
    });
    const stored = (await settingsRow(traffic_source.id))!;
    expect(propellerPairs(JSON.parse(stored.tokens))).toEqual([
      "zoneid={zone_id}",
      "campaignid={campaign_id}",
      "country={country}",
      "cost={cost}",
      "clickid=${SUBID}",
      "os={os}",
    ]);

    const beforeConflict = (await settingsRow(traffic_source.id))!;
    const conflict = await api<{ error: string }>(
      "PUT",
      `/api/sources/${traffic_source.id}/settings`,
      {
        tokens: [
          { param: "geo", name: "Geo code", slot: "sub4", macro: "${Geo}" },
          { param: "country", name: "Country", slot: "sub9", macro: "{country}" },
        ],
      },
      400,
    );
    expect(conflict.error).toBe("Duplicate token param: country");
    const afterConflict = (await settingsRow(traffic_source.id))!;
    expect(afterConflict.tokens).toBe(beforeConflict.tokens);
    expect(afterConflict.updated_at).toBe(beforeConflict.updated_at);
  });

  it("does not rewrite a non-PropellerAds source that uses the same macros", async () => {
    const { source, program } = await adcashCampaign();
    const custom = JSON.stringify([
      { param: "zoneid", name: "Zone", slot: "sub1", macro: "${ZONEID}", kind: "zone" },
      { param: "bannerid", name: "Creative", slot: "sub3", macro: "${BANNERID}" },
      { param: "clickid", name: "Click ID", slot: "external_id", macro: "${SUBID}" },
    ]);
    await env.DB.prepare("UPDATE traffic_source_settings SET tokens = ? WHERE traffic_source_id = ?")
      .bind(custom, source.id)
      .run();
    const data = await api<{ tracking_url: string | null }>("GET", `/api/campaigns/${program.id}/source-link`);
    expect(data.tracking_url).toContain("zoneid=${ZONEID}");
    expect(data.tracking_url).toContain("bannerid=${BANNERID}");
  });

  it("keeps {bannerid} and drops only the unreplaced ${bannerid} token", () => {
    const tokens = normalizePropellerTokens([
      { param: "creativeid", name: "Creative", slot: "sub3", macro: "{bannerid}" },
      { param: "bannerid", name: "Creative", slot: "sub9", macro: "${bannerid}" },
      { param: "zoneid", name: "Zone", slot: "sub1", macro: "{zone_id}", kind: "zone" },
    ]);
    expect(tokens.map((token) => token.param)).toEqual(["creativeid", "zoneid"]);
  });

  it("shows Creative on an existing source and appends it without moving other tokens", async () => {
    const { source, program } = await adcashCampaign();
    const legacy = JSON.stringify([
      { param: "zoneid", name: "Zone", slot: "sub1", macro: "[zone]", kind: "zone" },
      { param: "campaignid", name: "Campaign", slot: "sub2", macro: "[campaign]", kind: "campaign" },
      { param: "country", name: "Country", slot: "sub3", macro: "[country]" },
      { param: "note", name: "Note", slot: "sub4", macro: "keep" },
      { param: "cost", name: "Cost", slot: "cost", macro: "[redirection_cost]" },
      { param: "clickid", name: "Click ID", slot: "external_id", macro: "[clickid]" },
    ]);
    await env.DB.prepare(
      "UPDATE traffic_source_settings SET tokens = ?, updated_at = ? WHERE traffic_source_id = ?",
    )
      .bind(legacy, 333, source.id)
      .run();

    const shown = await api<{
      settings: { tokens: Array<{ param: string; name: string; slot: string; macro?: string }> };
    }>("GET", `/api/sources/${source.id}/settings`);
    expect(shown.settings.tokens.find((token) => token.param === "creativeid")).toMatchObject({
      name: "Creative",
      slot: "sub5",
      macro: "[ban]",
    });
    const link = await api<{ tracking_url: string }>("GET", `/api/campaigns/${program.id}/source-link`);
    expect(link.tracking_url).toContain("zoneid=[zone]");
    expect(link.tracking_url).toContain("creativeid=[ban]");
    expect((await settingsRow(source.id))!.tokens).toBe(legacy);
    expect((await settingsRow(source.id))!.updated_at).toBe(333);

    await runSql(creativeMigration);
    const migrated = (await settingsRow(source.id))!;
    const parsed = JSON.parse(migrated.tokens) as Array<{ param: string; slot: string; macro?: string }>;
    expect(parsed.slice(0, -1)).toEqual(JSON.parse(legacy));
    expect(parsed.at(-1)).toMatchObject({ param: "creativeid", name: "Creative", slot: "sub5", macro: "[ban]" });
    expect(migrated.updated_at).toBe(333);
    const once = migrated.tokens;
    await runSql(creativeMigration);
    expect((await settingsRow(source.id))!.tokens).toBe(once);

    const { traffic_source } = await api<{ traffic_source: { id: string } }>(
      "POST",
      "/api/sources/from-template",
      { template_id: "propellerads", name: "Propeller creative slot" },
      201,
    );
    const propellerLegacy = JSON.stringify([
      { param: "zoneid", name: "Zone", slot: "sub1", macro: "{zone_id}", kind: "zone" },
      { param: "os", name: "OS", slot: "sub3", macro: "{os}" },
    ]);
    await env.DB.prepare(
      "UPDATE traffic_source_settings SET tokens = ?, updated_at = ? WHERE traffic_source_id = ?",
    )
      .bind(propellerLegacy, 444, traffic_source.id)
      .run();
    await runSql(creativeMigration);
    const propeller = JSON.parse((await settingsRow(traffic_source.id))!.tokens) as Array<{
      param: string;
      slot: string;
      macro?: string;
    }>;
    expect(propeller.at(-1)).toMatchObject({ param: "creativeid", slot: "sub2", macro: "{bannerid}" });
    expect((await settingsRow(traffic_source.id))!.updated_at).toBe(444);
  });

  it("maps creativeid and a manual creative label, and lets creativeid win", async () => {
    const { program } = await adcashCampaign();
    const fromMacro = await click(program.campaign_key, "creativeid=banner-9&creative=A&cost=0.05");
    const fromManual = await click(program.campaign_key, "creative=B");
    const macroRow = await clickRow(fromMacro);
    const manualRow = await clickRow(fromManual);
    expect(macroRow).toMatchObject({ sub4: "banner-9", cost_cents: 5 });
    expect(manualRow?.sub4).toBe("B");
  });

  it("creates a network from a template with incoming postback URLs", async () => {
    const data = await api<{ network: { id: string }; offer_url_suffix: string; incoming_postback_urls: { default: string } }>(
      "POST",
      "/api/sources/networks/from-template",
      { template_id: "tune" },
      201,
    );
    expect(data.network.id).toBeTruthy();
    expect(data.offer_url_suffix).toBe("aff_sub={click_id}");
    expect(data.incoming_postback_urls.default).toContain("cnv_id={aff_sub}");
  });

  it("maps the source's named params to subs on click", async () => {
    const { program } = await adcashCampaign();
    const clickId = await click(program.campaign_key, "zoneid=9001&campaignid=77&clickid=adc-1&cost=0.05&sub3=keep");
    const row = await clickRow(clickId);
    expect(row).toMatchObject({ sub1: "9001", sub2: "77", external_id: "adc-1", cost_cents: 5 });

    const link = await api<{ tracking_url: string; labels: Record<string, string> }>(
      "GET",
      `/api/campaigns/${program.id}/source-link`,
    );
    expect(link.tracking_url).toContain(`/c/${program.campaign_key}?zoneid=[zone]&campaignid=[campaign]`);
    expect(link.labels.sub1).toBe("Zone");
    expect(link.labels.sub2).toBe("Campaign");
  });

  it("applySourceTokens lets mapped params win over raw subs", () => {
    const out = applySourceTokens(
      new URL("https://x.test/c/k?zoneid=1&sub1=raw"),
      [{ param: "zoneid", name: "Zone", slot: "sub1" }],
      { sub1: "raw", sub2: null, sub3: null, sub4: null, sub5: null, sub6: null, sub7: null, sub8: null, sub9: null, sub10: null, external_id: null, cost_cents: null },
    );
    expect(out.sub1).toBe("1");
  });

  it("stores a sub-cent visit price and sums it on the campaign", async () => {
    expect(parseCostCents("0.001")).toBeCloseTo(0.1, 6);
    expect(parseCostCents("0.05")).toBe(5);
    const { program } = await adcashCampaign();
    const ids: string[] = [];
    for (let i = 0; i < 10; i++) ids.push(await click(program.campaign_key, `clickid=pop${i}&cost=0.001`));
    expect((await clickRow(ids[0]))!.cost_cents).toBeCloseTo(0.1, 6);
    const { campaigns } = await api<{
      campaigns: Array<{ id: string; metrics: { cost_cents: number } }>;
    }>("GET", "/api/reports/campaigns");
    expect(campaigns.find((row) => row.id === program.id)!.metrics.cost_cents).toBe(1);
  });

  it("cost update spreads total over matching clicks and drives report cost/ROI", async () => {
    const { program } = await adcashCampaign();
    const a = await click(program.campaign_key, "zoneid=123&clickid=c1");
    const b = await click(program.campaign_key, "zoneid=123&clickid=c2");
    const other = await click(program.campaign_key, "zoneid=456&clickid=c3");

    const { cost_update } = await api<{ cost_update: { clicks_updated: number; filter_dim: string } }>(
      "POST",
      `/api/campaigns/${program.id}/costs`,
      { date: today(), total_cents: 1001, filter_dim: "zoneid", filter_value: "123" },
      201,
    );
    expect(cost_update.clicks_updated).toBe(2);
    expect(cost_update.filter_dim).toBe("sub1");
    const groupedAfterUpdate = await api<{ rows: Array<{ key: string | null; metrics: { cost_cents: number } }> }>(
      "GET",
      `/api/reports/grouped?by=sub1&campaign_id=${program.id}`,
    );
    expect(groupedAfterUpdate.rows.find((r) => r.key === "123")?.metrics.cost_cents).toBe(1001);
    // Untouched zone keeps the CPM snapshot taken at click time (template default 0).
    expect(groupedAfterUpdate.rows.find((r) => r.key === "456")?.metrics.cost_cents).toBe(0);

    // Re-running replaces (does not add to) the previous cost.
    await api("POST", `/api/campaigns/${program.id}/costs`, { date: today(), total: "10.01", filter_dim: "sub1", filter_value: "123" }, 201);

    const pb = await SELF.fetch(`http://localhost/click?cnv_id=${a}&payout=20&cnv_currency=EUR`);
    expect(pb.status).toBe(200);

    const { campaigns } = await api<{
      campaigns: Array<{ id: string; metrics: { cost_cents: number; revenue_cents: number; roi: number } }>;
    }>("GET", "/api/reports/campaigns");
    const row = campaigns.find((r) => r.id === program.id)!;
    expect(row.metrics.cost_cents).toBe(1001);
    expect(row.metrics.revenue_cents).toBe(2000);
    expect(row.metrics.roi).toBeCloseTo(((2000 - 1001) / 1001) * 100, 1);

    const { cost_updates } = await api<{ cost_updates: unknown[] }>("GET", `/api/campaigns/${program.id}/costs`);
    expect(cost_updates).toHaveLength(2);
  });

  it("rejects invalid cost updates", async () => {
    const { program } = await adcashCampaign();
    await api("POST", `/api/campaigns/${program.id}/costs`, { total_cents: 100 }, 400);
    await api("POST", `/api/campaigns/${program.id}/costs`, { date: today(), total_cents: -1 }, 400);
    await api("POST", `/api/campaigns/${program.id}/costs`, { date: today(), total_cents: 1, filter_dim: "ip", filter_value: "x" }, 400);
  });

  it("stores the cost API key encrypted and never returns it", async () => {
    const { source } = await adcashCampaign();
    const { settings } = await api<{ settings: Record<string, unknown> }>(
      "PUT",
      `/api/sources/${source.id}/settings`,
      { api_provider: "adcash", api_key: "secret-adcash-key" },
    );
    expect(settings.has_api_key).toBe(true);
    expect(JSON.stringify(settings)).not.toContain("secret-adcash-key");
    const row = await getSourceSettingsRow(env.DB, source.id);
    expect(row?.api_key_sealed).toMatch(/^v1\./);
    expect(row?.api_key_sealed).not.toContain("secret-adcash-key");

    await api("PUT", `/api/sources/${source.id}/settings`, { tokens: [{ param: "bad param", slot: "sub1" }] }, 400);
    await api("PUT", `/api/sources/${source.id}/settings`, { api_provider: "nope" }, 400);
  });

  it("Adcash adapter exchanges the Reporting API token and parses campaign spend", async () => {
    const secret = "reporting-token-value";
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const rows = await adcashProvider.fetchSpend(secret, { from: "2026-10-14", to: "2026-10-15" }, async (url, init) => {
      calls.push({ url, init });
      expect(url).not.toContain(secret);
      if (url === ADCASH_TOKEN_URL) {
        expect(init?.method).toBe("POST");
        expect(JSON.parse(String(init?.body))).toEqual({ api_token: secret });
        return Response.json({
          data: { access_token: "short-lived", token_type: "Bearer", issued_at: 1, expires_in: 900 },
        });
      }
      const report = new URL(url);
      expect(report.origin + report.pathname).toBe(ADCASH_STATS_URL);
      expect(report.searchParams.get("start_date")).toBe("2026-10-14");
      expect(report.searchParams.get("end_date")).toBe("2026-10-15");
      expect(report.searchParams.get("group_by")).toBe("date,campaign");
      expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer short-lived");
      return Response.json({
        data: {
          rows: [
            { date: "2026-10-14", campaign: 459708398, spending: 12.5, impressions: 1000 },
            { date: "2026-10-15", campaign: 459673120, spending: 0, impressions: 0, zone: 88 },
            { date: "not-a-day", campaign: 1, spending: 3 },
          ],
        },
        meta: { currency: "EUR", timezone: "Europe/Paris", pagination: { limit: 200, offset: 0, total: 3 } },
      });
    });
    expect(calls).toHaveLength(2);
    expect(rows).toEqual([
      { date: "2026-10-14", campaign_id: "459708398", zone_id: undefined, spend_cents: 1250, impressions: 1000 },
      { date: "2026-10-15", campaign_id: "459673120", zone_id: "88", spend_cents: 0, impressions: 0 },
    ]);

    await expect(
      adcashProvider.fetchSpend(secret, { from: "2026-10-14", to: "2026-10-14" }, async () =>
        Response.json({ error: { message: `bad ${secret}`, code: 5 } }, { status: 401 }),
      ),
    ).rejects.toThrow("Adcash rejected the Reporting API token (401)");
    await expect(
      adcashProvider.fetchSpend(secret, { from: "2026-10-14", to: "2026-10-14" }, async () =>
        Response.json({ error: { message: `bad ${secret}`, code: 5 } }, { status: 401 }),
      ),
    ).rejects.not.toThrow(secret);

    await expect(
      adcashProvider.fetchSpend(secret, { from: "2026-10-14", to: "2026-10-14" }, async () => new Response("down", { status: 530 })),
    ).rejects.toThrow("Adcash API host error (HTTP 530)");

    await expect(
      adcashProvider.fetchSpend(secret, { from: "2026-10-14", to: "2026-10-14" }, async () => {
        throw new Error(`connect failed ${secret}`);
      }),
    ).rejects.toThrow("Could not reach adcash.myadcash.com");
  });

  it("pages Adcash reports and splits ranges longer than 60 days", async () => {
    const reportUrls: string[] = [];
    const page = await adcashProvider.fetchSpend("k", { from: "2026-10-01", to: "2026-10-02" }, async (url) => {
      if (url === ADCASH_TOKEN_URL) {
        return Response.json({ data: { access_token: "access-token", token_type: "Bearer", expires_in: 900 } });
      }
      reportUrls.push(url);
      const offset = Number(new URL(url).searchParams.get("offset"));
      const rows = offset === 0
        ? Array.from({ length: 200 }, () => ({ date: "2026-10-01", campaign: 459708398, spending: 1, impressions: 1 }))
        : [{ date: "2026-10-02", campaign: 459673120, spending: 2.5, impressions: 4 }];
      return Response.json({
        data: { rows },
        meta: { currency: "EUR", timezone: "Europe/Paris", pagination: { limit: 200, offset, total: 201 } },
      });
    });
    expect(reportUrls).toHaveLength(2);
    expect(page).toHaveLength(201);
    expect(page[200]).toMatchObject({ date: "2026-10-02", campaign_id: "459673120", spend_cents: 250 });

    const chunks: string[] = [];
    await adcashProvider.fetchSpend("k", { from: "2026-01-01", to: "2026-03-02" }, async (url) => {
      if (url === ADCASH_TOKEN_URL) {
        return Response.json({ data: { access_token: "access-token", token_type: "Bearer", expires_in: 900 } });
      }
      const query = new URL(url).searchParams;
      chunks.push(`${query.get("start_date")}..${query.get("end_date")}`);
      return Response.json({ data: { rows: [] }, meta: { pagination: { limit: 200, offset: 0, total: 0 } } });
    });
    expect(chunks).toEqual(["2026-01-01..2026-03-01", "2026-03-02..2026-03-02"]);
  });

  it("lists only the campaigns assigned to the selected traffic source", async () => {
    const { traffic_source } = await api<{ traffic_source: { id: string } }>(
      "POST",
      "/api/sources/from-template",
      { template_id: "propellerads", name: "PropellerAds" },
      201,
    );
    const names = ["YesPlay AND", "YesPlay IOS", "YesPlay DSK"];
    for (const name of names) {
      await api("POST", "/api/programs", { name, destination_url: MERCHANT, traffic_source_id: traffic_source.id }, 201);
    }
    const extra = await api<{ program: { id: string } }>("POST", "/api/programs", {
      name: "Archived YesPlay",
      destination_url: MERCHANT,
      traffic_source_id: traffic_source.id,
    }, 201);
    await api("DELETE", `/api/programs/${extra.program.id}`);
    const { campaigns } = await api<{ campaigns: Array<{ name: string }> }>(
      "GET",
      `/api/sources/${traffic_source.id}/campaigns`,
    );
    expect(campaigns.map((campaign) => campaign.name)).toEqual(["YesPlay AND", "YesPlay DSK", "YesPlay IOS"]);

    const adcash = await adcashCampaign();
    const adcashList = await api<{ campaigns: Array<{ id: string }> }>("GET", `/api/sources/${adcash.source.id}/campaigns`);
    expect(adcashList.campaigns.map((campaign) => campaign.id)).toEqual([adcash.program.id]);
    const { counts } = await api<{ counts: Record<string, number> }>("GET", "/api/sources/campaign-counts");
    expect(counts[traffic_source.id]).toBe(3);
    expect(counts[adcash.source.id]).toBe(1);
  });

  it("rejects an incomplete or oversized cost sync range", async () => {
    const { source } = await adcashCampaign();
    await api("PUT", `/api/sources/${source.id}/settings`, { api_provider: "adcash", api_key: "k" });
    await api("POST", `/api/sources/${source.id}/sync-cost`, { from: "2026-11-01" }, 400);
    await api("POST", `/api/sources/${source.id}/sync-cost`, { from: "2026-11-02", to: "2026-11-01" }, 400);
    await api("POST", `/api/sources/${source.id}/sync-cost`, { date: "2026-11-01", from: "2026-11-01", to: "2026-11-02" }, 400);
    await api("POST", `/api/sources/${source.id}/sync-cost`, { from: "2026-11-31", to: "2026-12-01" }, 400);
    await api("POST", `/api/sources/${source.id}/sync-cost`, { from: "2025-01-01", to: "2026-01-03" }, 400);
  });

  it("publishes cost provider metadata for every registered provider", async () => {
    const providers = publicCostProviders();
    expect(providers.map((provider) => provider.id)).toEqual(["adcash", "propellerads"]);
    for (const provider of providers) {
      expect(provider.name.length).toBeGreaterThan(0);
      expect(provider.key_label.length).toBeGreaterThan(0);
      expect(provider.key_help.length).toBeGreaterThan(0);
      expect(provider.docs_url).toMatch(/^https:\/\//);
      expect(costApiKeyLabel(provider, false)).toBe(provider.key_label);
      expect(costApiKeyLabel(provider, true)).toBe(`${provider.key_label} (stored — leave empty to keep)`);
      expect(costApiMissingKey(provider)).toContain(provider.key_label);
    }
    const future: CostProviderInfo = {
      id: "future",
      name: "Future network",
      key_label: "Future token",
      key_help: "Create a Future token in the Future dashboard.",
      docs_url: "https://example.com/future-api",
    };
    expect(costApiKeyLabel(future, false)).toBe("Future token");
    expect(costApiMissingKey(undefined)).toBe("No API key saved. The import does not run until the API key is saved.");

    const stored: SpendingApiForm = {
      busy: false,
      provider: "propellerads",
      savedProvider: "propellerads",
      apiKey: "",
      hasStoredKey: true,
      linkedCampaigns: 1,
    };
    expect(spendingApiCanSave(stored)).toBe(true);
    expect(spendingApiCanSync(stored)).toBe(true);
    expect(spendingApiCanSave({ ...stored, provider: "adcash", savedProvider: "propellerads" })).toBe(true);
    expect(spendingApiCanSync({ ...stored, hasStoredKey: false, apiKey: "typed-token" })).toBe(true);
    expect(spendingApiCanSync({ ...stored, hasStoredKey: false, apiKey: "" })).toBe(false);
    expect(spendingApiCanSync({ ...stored, provider: "" })).toBe(false);
    expect(spendingApiCanSync({ ...stored, linkedCampaigns: 0 })).toBe(true);
    expect(spendingApiSyncBlockReason({ ...stored, linkedCampaigns: 0 })).toBe("");
    expect(spendingApiCanSave({ ...stored, busy: true })).toBe(false);
    expect(spendingApiCanSync({ ...stored, busy: true })).toBe(false);
    expect(spendingApiCanSave({ ...stored, hasStoredKey: false, apiKey: "", provider: "", savedProvider: null })).toBe(false);
    expect(providers.find((provider) => provider.id === "propellerads")?.key_help).toContain("Profile > API Access");
    for (const template of SOURCE_TEMPLATES) {
      if (!template.cost_api) continue;
      expect(providers.some((provider) => provider.id === template.cost_api), template.id).toBe(true);
    }

    const listed = await api<{ cost_providers: CostProviderInfo[] }>("GET", "/api/sources/templates");
    expect(listed.cost_providers).toEqual(providers);
  });

  it("lets a custom source and any template use every cost provider", async () => {
    const { traffic_source } = await api<{ traffic_source: { id: string } }>(
      "POST",
      "/api/entities/traffic-sources",
      { name: "Custom source" },
      201,
    );
    for (const provider of publicCostProviders()) {
      const { settings } = await api<{ settings: { api_provider: string | null; has_api_key: boolean } }>(
        "PUT",
        `/api/sources/${traffic_source.id}/settings`,
        { api_provider: provider.id, api_key: `key-for-${provider.id}` },
      );
      expect(settings.api_provider).toBe(provider.id);
      expect(settings.has_api_key).toBe(true);
      expect(JSON.stringify(settings)).not.toContain(`key-for-${provider.id}`);
    }

    const facebook = await api<{
      traffic_source: { id: string };
      settings: { api_provider: string | null };
    }>("POST", "/api/sources/from-template", { template_id: "facebook", name: "Meta custom" }, 201);
    expect(facebook.settings.api_provider).toBeNull();
    const saved = await api<{ settings: { api_provider: string | null } }>(
      "PUT",
      `/api/sources/${facebook.traffic_source.id}/settings`,
      { api_provider: "propellerads", api_key: "meta-propeller-token" },
    );
    expect(saved.settings.api_provider).toBe("propellerads");
  });

  it("PropellerAds adapter requests UTC statistics and parses spend without leaking the token", async () => {
    const token = "propeller-secret-token";
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const rows = await propellerProvider.fetchSpend(token, { from: "2026-10-14", to: "2026-10-15" }, async (url, init) => {
      calls.push({ url, init });
      return Response.json([
        { date_time: "2026-10-14 00:00:00", campaign_id: 77, zone_id: 123, spent: "1.5", impressions: 1000, payout: 9 },
        { date_time: "2026-10-15", campaign_id: "77", zone_id: "456", money: 2, impressions: "2500" },
        { date_time: "2026-10-15", campaign_id: 8, spent_with_vat: 4, payout: 3 },
        { date_time: "not-a-day", campaign_id: 8, spent: 1 },
        { date_time: "2026-13-40", campaign_id: 8, spent: 1 },
        { date_time: "2026-10-15", campaign_id: 8, spent: -1 },
      ]);
    });
    expect(calls).toHaveLength(1);
    const requested = new URL(calls[0].url);
    expect(`${requested.origin}${requested.pathname}`).toBe(PROPELLER_STATS_URL);
    expect(requested.searchParams.getAll("group_by[]")).toEqual(["date_time", "campaign_id"]);
    expect(requested.searchParams.get("day_from")).toBe("2026-10-14 00:00:00");
    expect(requested.searchParams.get("day_to")).toBe("2026-10-15 23:59:59");
    expect(requested.searchParams.get("tz")).toBe("+0000");
    expect(requested.searchParams.get("page")).toBe("1");
    expect(requested.searchParams.getAll("campaign_id[]")).toEqual([]);
    expect(calls[0].init?.method).toBe("GET");
    expect(calls[0].init?.redirect).toBe("manual");
    expect(calls[0].init?.body).toBeUndefined();
    const headers = calls[0].init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Bearer ${token}`);
    expect(JSON.stringify({ url: calls[0].url })).not.toContain(token);
    expect(rows).toEqual([
      { date: "2026-10-14", campaign_id: "77", spend_cents: 150, impressions: 1000 },
    ]);

    const wrapped = await propellerProvider.fetchSpend("k", { from: "2026-10-14", to: "2026-10-14" }, async () =>
      Response.json({ items: [{ date_time: "2026-10-14T00:00:00Z", campaign_id: 9, spent: "0.10", impressions: 3 }] }),
    );
    expect(wrapped).toEqual([{ date: "2026-10-14", campaign_id: "9", spend_cents: 10, impressions: 3 }]);

    const resultKey = await propellerProvider.fetchSpend("k", { from: "2026-10-14", to: "2026-10-14" }, async () =>
      Response.json({ result: [{ date_time: "2026-10-14", campaign_id: 3, spent: 1.25 }] }),
    );
    expect(resultKey).toEqual([
      { date: "2026-10-14", campaign_id: "3", spend_cents: 125, impressions: undefined },
    ]);

    await expect(
      propellerProvider.fetchSpend(token, { from: "2026-10-14", to: "2026-10-14" }, async () =>
        new Response(`leaked ${token}`, { status: 401 }),
      ),
    ).rejects.toThrow("PropellerAds API 401");
    await expect(
      propellerProvider.fetchSpend("k", { from: "2026-10-14", to: "2026-10-14" }, async () => new Response("nope", { status: 200 })),
    ).rejects.toThrow("PropellerAds API: unexpected response shape");
    await expect(
      propellerProvider.fetchSpend(token, { from: "2026-10-14", to: "2026-10-14" }, async () => {
        throw new Error(`connect failed for Bearer ${token}`);
      }),
    ).rejects.toThrow("PropellerAds API request failed");
    await expect(
      propellerProvider.fetchSpend(token, { from: "2026-10-14", to: "2026-10-14" }, async () => {
        throw Object.assign(new Error("aborted"), { name: "TimeoutError" });
      }),
    ).rejects.toThrow("PropellerAds API request timed out.");
  });

  it("collapses PropellerAds zones to one campaign-day total and follows every page", async () => {
    const calls: string[] = [];
    const fetchFn = async (url: string | URL | Request) => {
      const page = new URL(String(url)).searchParams.get("page");
      calls.push(String(url));
      if (page === "1") {
        return Response.json({
          items: [
            { date_time: "2026-12-01", campaign_id: 12180108, zone_id: 1, spent: 200.547, impressions: 10 },
            { date_time: "2026-12-01", campaign_id: 12180126, zone_id: 3, spent: 100.005 },
            { date_time: "2026-12-01", campaign_id: 12013935, zone_id: 5, spent: 0, money: 9 },
          ],
          total_pages: 2,
        });
      }
      return Response.json([{
        items: [
          { date_time: "2026-12-01", campaign_id: 12180108, zone_id: 2, spent: 202.548, impressions: 1.4 },
          { date_time: "2026-12-01", campaign_id: 12180126, zone_id: 4, spent: 131.825 },
          { date_time: "2026-12-01", campaign_id: 12013935, zone_id: 6, money: 4 },
        ],
        total_pages: 2,
      }]);
    };
    const rows = await propellerProvider.fetchSpend(
      "k",
      { from: "2026-12-01", to: "2026-12-07", campaignIds: ["12180108", "12180126", "12013935"] },
      fetchFn,
    );
    expect(calls).toHaveLength(2);
    for (const url of calls) {
      const parsed = new URL(url);
      expect(parsed.searchParams.getAll("group_by[]")).toEqual(["date_time", "campaign_id"]);
      expect(parsed.searchParams.getAll("campaign_id[]")).toEqual(["12180108", "12180126", "12013935"]);
      expect(parsed.searchParams.get("tz")).toBe("+0000");
    }
    expect(rows).toEqual([
      { date: "2026-12-01", campaign_id: "12013935", spend_cents: 0, impressions: undefined },
      { date: "2026-12-01", campaign_id: "12180108", spend_cents: 40310, impressions: 11 },
      { date: "2026-12-01", campaign_id: "12180126", spend_cents: 23183, impressions: undefined },
    ]);
    expect(await propellerProvider.fetchSpend("k", { from: "2026-12-01", to: "2026-12-01", campaignIds: [] }, async () => {
      throw new Error("must not request");
    })).toEqual([]);
  });

  it("syncs a stored PropellerAds token across an inclusive date range and records the result", async () => {
    const token = "test-propeller-token";
    const days = ["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-05", "2026-12-06"];
    const { traffic_source } = await api<{ traffic_source: { id: string } }>(
      "POST",
      "/api/sources/from-template",
      { template_id: "propellerads", name: "PropellerAds spend" },
      201,
    );
    const { program } = await api<{ program: { id: string } }>(
      "POST",
      "/api/programs",
      { name: "YesPlay range", destination_url: MERCHANT, traffic_source_id: traffic_source.id },
      201,
    );
    const saved = await api<{ settings: { has_api_key: boolean; api_provider: string | null } }>(
      "PUT",
      `/api/sources/${traffic_source.id}/settings`,
      { api_provider: "propellerads", api_key: token },
    );
    expect(saved.settings.has_api_key).toBe(true);
    expect(saved.settings.api_provider).toBe("propellerads");
    const kept = await api<{ settings: { has_api_key: boolean } }>(
      "PUT",
      `/api/sources/${traffic_source.id}/settings`,
      { api_provider: "propellerads" },
    );
    expect(kept.settings.has_api_key).toBe(true);
    expect(JSON.stringify(kept)).not.toContain(token);

    await api(
      "POST",
      `/api/sources/${traffic_source.id}/campaign-mappings`,
      { program_id: program.id, external_campaign_id: "459729072" },
      201,
    );

    const fxRates: Record<string, { USD: number }> = {};
    for (let day = Date.parse("2026-11-20T00:00:00Z"); day <= Date.parse("2026-12-06T00:00:00Z"); day += 86_400_000) {
      fxRates[new Date(day).toISOString().slice(0, 10)] = { USD: 1.16 };
    }
    let authorization = "";
    fetchMock.activate();
    fetchMock.disableNetConnect();
    try {
      fetchMock
        .get("https://api.frankfurter.app")
        .intercept({ path: () => true })
        .reply(200, { rates: fxRates })
        .persist();
      fetchMock
        .get("https://ssp-api.propellerads.com")
        .intercept({
          path: (path) => {
            const parsed = new URL(path, "https://ssp-api.propellerads.com");
            expect(parsed.pathname).toBe("/v5/adv/statistics");
            expect(parsed.searchParams.getAll("group_by[]")).toEqual(["date_time", "campaign_id"]);
            expect(parsed.searchParams.getAll("campaign_id[]")).toEqual(["459729072"]);
            expect(parsed.searchParams.get("day_from")).toBe("2026-12-01 00:00:00");
            expect(parsed.searchParams.get("day_to")).toBe("2026-12-06 23:59:59");
            expect(parsed.searchParams.get("tz")).toBe("+0000");
            expect(path).not.toContain(token);
            return true;
          },
          method: "GET",
          headers: (incoming) => {
            authorization = incoming.authorization ?? "";
            return true;
          },
        })
        .reply(
          200,
          days.map((date, index) => ({
            date_time: `${date} 00:00:00`,
            campaign_id: 459729072,
            zone_id: 9,
            spent: index + 1,
            impressions: 10,
          })),
        );

      const synced = await api<{
        result: { days: string[]; daily_stats_created: number; total_cents: number; warning: string | null };
        settings: { last_sync_at: number | null; last_sync_error: string | null; has_api_key: boolean };
      }>("POST", `/api/sources/${traffic_source.id}/sync-cost`, { from: "2026-12-01", to: "2026-12-06" });
      expect(authorization).toBe(`Bearer ${token}`);
      expect(synced.result.days).toEqual(days);
      expect(synced.result.daily_stats_created).toBe(6);
      expect(synced.result.total_cents).toBe(2100);
      expect(synced.result.warning).toBeNull();
      expect(synced.settings.last_sync_at).toEqual(expect.any(Number));
      expect(synced.settings.last_sync_error).toBeNull();
      expect(synced.settings.has_api_key).toBe(true);
      expect(JSON.stringify(synced)).not.toContain(token);

      const stored = await env.DB.prepare(
        "SELECT date, spend_cents, currency, external_zone_id FROM traffic_source_daily_stats WHERE program_id = ? ORDER BY date",
      )
        .bind(program.id)
        .all<{ date: string; spend_cents: number; currency: string | null; external_zone_id: string | null }>();
      expect((stored.results ?? []).map((row) => row.date)).toEqual(days);
      expect((stored.results ?? []).map((row) => row.spend_cents)).toEqual([100, 200, 300, 400, 500, 600]);
      expect((stored.results ?? []).every((row) => row.currency === "USD" && row.external_zone_id === null)).toBe(true);
    } finally {
      fetchMock.deactivate();
    }
  });

  it("records a PropellerAds sync failure instead of leaving the source never synced", async () => {
    const token = "test-propeller-token";
    const { traffic_source } = await api<{ traffic_source: { id: string } }>(
      "POST",
      "/api/sources/from-template",
      { template_id: "propellerads", name: "PropellerAds fail" },
      201,
    );
    await api("PUT", `/api/sources/${traffic_source.id}/settings`, { api_provider: "propellerads", api_key: token });
    fetchMock.activate();
    fetchMock.disableNetConnect();
    try {
      fetchMock
        .get("https://ssp-api.propellerads.com")
        .intercept({ path: (path) => path.split("?")[0] === "/v5/adv/statistics", method: "GET" })
        .reply(401, `unauthorized ${token}`);
      const res = await SELF.fetch(`http://localhost/api/sources/${traffic_source.id}/sync-cost`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ from: "2026-12-01", to: "2026-12-06" }),
      });
      const body = await res.json<{ error?: string; settings?: { last_sync_at: number | null; last_sync_error: string | null; has_api_key: boolean } }>();
      expect(res.status).toBe(502);
      expect(body.error).toBe("PropellerAds API 401");
      expect(body.error).not.toContain(token);
      expect(body.settings?.last_sync_at).toEqual(expect.any(Number));
      expect(body.settings?.last_sync_error).toBe("PropellerAds API 401");
      expect(body.settings?.has_api_key).toBe(true);
      expect(JSON.stringify(body)).not.toContain(token);
    } finally {
      fetchMock.deactivate();
    }
  });

  it("replaces stale zone rows for each synced day", async () => {
    const { traffic_source } = await api<{ traffic_source: { id: string; user_id?: string } }>(
      "POST",
      "/api/sources/from-template",
      { template_id: "propellerads", name: "PropellerAds replace" },
      201,
    );
    const { program } = await api<{ program: { id: string } }>(
      "POST",
      "/api/programs",
      { name: "YesPlay replace", destination_url: MERCHANT, traffic_source_id: traffic_source.id },
      201,
    );
    await api("PUT", `/api/sources/${traffic_source.id}/settings`, { api_provider: "propellerads", api_key: "test-propeller-token" });
    await api(
      "POST",
      `/api/sources/${traffic_source.id}/campaign-mappings`,
      { program_id: program.id, external_campaign_id: "12180108" },
      201,
    );
    const owner = await env.DB.prepare("SELECT user_id FROM traffic_sources WHERE id = ?")
      .bind(traffic_source.id)
      .first<{ user_id: string }>();
    const insert = `INSERT INTO traffic_source_daily_stats
      (id, user_id, program_id, traffic_source_id, date, external_campaign_id, external_zone_id,
       impressions, spend_cents, currency, origin, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, '12180108', ?, 1, ?, 'USD', 'api', 1, 1)`;
    await env.DB.prepare(insert).bind("tss_stale_a", owner!.user_id, program.id, traffic_source.id, "2026-12-04", "z1", 111).run();
    await env.DB.prepare(insert).bind("tss_stale_b", owner!.user_id, program.id, traffic_source.id, "2026-12-05", "z2", 222).run();

    const row = (await getSourceSettingsRow(env.DB, traffic_source.id))!;
    const result = await syncSourceCost(env, row, {
      days: ["2026-12-04", "2026-12-05"],
      fetchFn: async (url) => {
        const parsed = new URL(String(url));
        expect(parsed.searchParams.getAll("campaign_id[]")).toEqual(["12180108"]);
        expect(parsed.searchParams.getAll("group_by[]")).toEqual(["date_time", "campaign_id"]);
        return Response.json([
          { date_time: "2026-12-05", campaign_id: 12180108, zone_id: 1, spent: 1.004 },
          { date_time: "2026-12-05", campaign_id: 12180108, zone_id: 2, spent: 1.004 },
        ]);
      },
    });
    expect(result.daily_stats_created).toBe(1);
    expect(result.days).toEqual(["2026-12-04", "2026-12-05"]);
    const stored = await env.DB.prepare(
      "SELECT date, external_zone_id, spend_cents FROM traffic_source_daily_stats WHERE traffic_source_id = ? ORDER BY date",
    )
      .bind(traffic_source.id)
      .all<{ date: string; external_zone_id: string | null; spend_cents: number }>();
    expect(stored.results).toEqual([{ date: "2026-12-05", external_zone_id: null, spend_cents: 201 }]);
  }, 20_000);

  it("spreads PropellerAds spend onto clicks when the source has no campaign link", async () => {
    const { traffic_source } = await api<{ traffic_source: { id: string } }>(
      "POST",
      "/api/sources/from-template",
      { template_id: "propellerads", name: "PropellerAds unmapped" },
      201,
    );
    const { program } = await api<{ program: { id: string; campaign_key: string } }>(
      "POST",
      "/api/programs",
      { name: "YesPlay spread", destination_url: MERCHANT, traffic_source_id: traffic_source.id },
      201,
    );
    await api("PUT", `/api/sources/${traffic_source.id}/settings`, { api_provider: "propellerads", api_key: "test-propeller-token" });
    const day = "2026-12-05";
    const clickId = await click(program.campaign_key, "zoneid=9&campaignid=77&clickid=spread-1");
    localWaeUpdateClickCreatedAt(clickId, Date.parse(`${day}T12:00:00Z`));
    const row = (await getSourceSettingsRow(env.DB, traffic_source.id))!;
    const result = await syncSourceCost(env, row, {
      days: [day],
      fetchFn: async (url) => {
        expect(new URL(String(url)).searchParams.getAll("campaign_id[]")).toEqual([]);
        return Response.json([{ date_time: day, campaign_id: 77, zone_id: 9, spent: 3.5 }]);
      },
    });
    expect(result.updates).toBeGreaterThan(0);
    expect(result.daily_stats_created).toBe(0);
    const spreadGrouped = await api<{ rows: Array<{ key: string | null; metrics: { cost_cents: number } }> }>(
      "GET",
      `/api/reports/grouped?by=sub1&campaign_id=${program.id}&from=${day}&to=${day}`,
    );
    expect(spreadGrouped.rows.find((r) => r.key === "9")?.metrics.cost_cents).toBe(350);
  });

  it("keeps each day's delete and inserts inside one D1 batch", () => {
    const day = (n: number) => Array.from({ length: n }, (_, index) => index);
    expect(packStatementGroups([day(3), day(3)], 10)).toHaveLength(1);
    expect(packStatementGroups([day(3), day(3)], 4)).toEqual([day(3), day(3)]);
    expect(() => packStatementGroups([day(5)], 4)).toThrow(/above the D1 batch limit of 4/);
  });

  it("keeps a manual daily row when an API sync replaces that day", async () => {
    const { traffic_source } = await api<{ traffic_source: { id: string } }>(
      "POST",
      "/api/sources/from-template",
      { template_id: "propellerads", name: "PropellerAds manual row" },
      201,
    );
    const { program } = await api<{ program: { id: string } }>(
      "POST",
      "/api/programs",
      { name: "YesPlay manual", destination_url: MERCHANT, traffic_source_id: traffic_source.id },
      201,
    );
    await api("PUT", `/api/sources/${traffic_source.id}/settings`, { api_provider: "propellerads", api_key: "test-propeller-token" });
    await api(
      "POST",
      `/api/sources/${traffic_source.id}/campaign-mappings`,
      { program_id: program.id, external_campaign_id: "12180108" },
      201,
    );
    const owner = await env.DB.prepare("SELECT user_id FROM traffic_sources WHERE id = ?")
      .bind(traffic_source.id)
      .first<{ user_id: string }>();
    const insert = `INSERT INTO traffic_source_daily_stats
      (id, user_id, program_id, traffic_source_id, date, external_campaign_id, external_zone_id,
       impressions, spend_cents, currency, origin, created_at, updated_at)
      VALUES (?, ?, ?, ?, '2026-12-05', '12180108', ?, 1, ?, 'USD', ?, 1, 1)`;
    await env.DB.prepare(insert).bind("tss_manual_keep", owner!.user_id, program.id, traffic_source.id, "hand", 999, "manual").run();
    await env.DB.prepare(insert).bind("tss_api_old", owner!.user_id, program.id, traffic_source.id, "z-old", 111, "api").run();
    const row = (await getSourceSettingsRow(env.DB, traffic_source.id))!;
    await syncSourceCost(env, row, {
      days: ["2026-12-05"],
      fetchFn: async () => Response.json([{ date_time: "2026-12-05", campaign_id: 12180108, spent: 2.5 }]),
    });
    const stored = await env.DB.prepare(
      "SELECT origin, external_zone_id, spend_cents FROM traffic_source_daily_stats WHERE traffic_source_id = ? ORDER BY origin, external_zone_id",
    )
      .bind(traffic_source.id)
      .all<{ origin: string; external_zone_id: string | null; spend_cents: number }>();
    expect(stored.results).toEqual([
      { origin: "api", external_zone_id: null, spend_cents: 250 },
      { origin: "manual", external_zone_id: "hand", spend_cents: 999 },
    ]);
  });

  it("rolls back a day when its replacement batch fails", async () => {
    const { traffic_source } = await api<{ traffic_source: { id: string } }>(
      "POST",
      "/api/sources/from-template",
      { template_id: "propellerads", name: "PropellerAds atomic" },
      201,
    );
    const { program } = await api<{ program: { id: string } }>(
      "POST",
      "/api/programs",
      { name: "YesPlay atomic", destination_url: MERCHANT, traffic_source_id: traffic_source.id },
      201,
    );
    const owner = await env.DB.prepare("SELECT user_id FROM traffic_sources WHERE id = ?")
      .bind(traffic_source.id)
      .first<{ user_id: string }>();
    await env.DB.prepare(
      `INSERT INTO traffic_source_daily_stats
       (id, user_id, program_id, traffic_source_id, date, external_campaign_id, external_zone_id,
        impressions, spend_cents, currency, origin, created_at, updated_at)
       VALUES ('tss_atomic_old', ?, ?, ?, '2026-12-05', '12180108', 'z-old', 1, 111, 'USD', 'api', 1, 1)`,
    )
      .bind(owner!.user_id, program.id, traffic_source.id)
      .run();
    const replacement = {
      programId: program.id,
      date: "2026-12-05",
      externalCampaignId: "12180108",
      externalZoneId: "z9",
      impressions: 1,
      spendCents: 10,
      currency: "USD",
    };
    await expect(
      replaceSourceDailyStats(env.DB, {
        userId: owner!.user_id,
        trafficSourceId: traffic_source.id,
        dates: ["2026-12-05"],
        rows: [replacement, { ...replacement, spendCents: 20 }],
      }),
    ).rejects.toThrow();
    const stored = await env.DB.prepare(
      "SELECT external_zone_id, spend_cents, origin FROM traffic_source_daily_stats WHERE traffic_source_id = ?",
    )
      .bind(traffic_source.id)
      .all<{ external_zone_id: string | null; spend_cents: number; origin: string }>();
    expect(stored.results).toEqual([{ external_zone_id: "z-old", spend_cents: 111, origin: "api" }]);
  });

  it("does not clear API rows when every linked campaign id is non-numeric", async () => {
    const { traffic_source } = await api<{ traffic_source: { id: string } }>(
      "POST",
      "/api/sources/from-template",
      { template_id: "propellerads", name: "PropellerAds non-numeric" },
      201,
    );
    const { program } = await api<{ program: { id: string } }>(
      "POST",
      "/api/programs",
      { name: "YesPlay text id", destination_url: MERCHANT, traffic_source_id: traffic_source.id },
      201,
    );
    await api("PUT", `/api/sources/${traffic_source.id}/settings`, { api_provider: "propellerads", api_key: "test-propeller-token" });
    await api(
      "POST",
      `/api/sources/${traffic_source.id}/campaign-mappings`,
      { program_id: program.id, external_campaign_id: "yesplay-and" },
      201,
    );
    const owner = await env.DB.prepare("SELECT user_id FROM traffic_sources WHERE id = ?")
      .bind(traffic_source.id)
      .first<{ user_id: string }>();
    await env.DB.prepare(
      `INSERT INTO traffic_source_daily_stats
       (id, user_id, program_id, traffic_source_id, date, external_campaign_id, external_zone_id,
        impressions, spend_cents, currency, origin, created_at, updated_at)
       VALUES ('tss_text_id', ?, ?, ?, '2026-12-05', 'yesplay-and', NULL, 1, 111, 'USD', 'api', 1, 1)`,
    )
      .bind(owner!.user_id, program.id, traffic_source.id)
      .run();
    const row = (await getSourceSettingsRow(env.DB, traffic_source.id))!;
    const result = await syncSourceCost(env, row, {
      days: ["2026-12-05"],
      fetchFn: async () => {
        throw new Error("must not request");
      },
    });
    expect(result.warning).toContain("not numeric");
    expect(result.daily_stats_created).toBe(0);
    const stored = await env.DB.prepare(
      "SELECT spend_cents, origin FROM traffic_source_daily_stats WHERE traffic_source_id = ?",
    )
      .bind(traffic_source.id)
      .all<{ spend_cents: number; origin: string }>();
    expect(stored.results).toEqual([{ spend_cents: 111, origin: "api" }]);
  });

  it("refuses a PropellerAds import that exceeds the page limit and keeps stored rows", async () => {
    const { traffic_source } = await api<{ traffic_source: { id: string } }>(
      "POST",
      "/api/sources/from-template",
      { template_id: "propellerads", name: "PropellerAds pages" },
      201,
    );
    const { program } = await api<{ program: { id: string } }>(
      "POST",
      "/api/programs",
      { name: "YesPlay pages", destination_url: MERCHANT, traffic_source_id: traffic_source.id },
      201,
    );
    await api("PUT", `/api/sources/${traffic_source.id}/settings`, { api_provider: "propellerads", api_key: "test-propeller-token" });
    await api(
      "POST",
      `/api/sources/${traffic_source.id}/campaign-mappings`,
      { program_id: program.id, external_campaign_id: "12180108" },
      201,
    );
    const owner = await env.DB.prepare("SELECT user_id FROM traffic_sources WHERE id = ?")
      .bind(traffic_source.id)
      .first<{ user_id: string }>();
    await env.DB.prepare(
      `INSERT INTO traffic_source_daily_stats
       (id, user_id, program_id, traffic_source_id, date, external_campaign_id, external_zone_id,
        impressions, spend_cents, currency, origin, created_at, updated_at)
       VALUES ('tss_pages_old', ?, ?, ?, '2026-12-05', '12180108', 'z-old', 1, 111, 'USD', 'api', 1, 1)`,
    )
      .bind(owner!.user_id, program.id, traffic_source.id)
      .run();
    let calls = 0;
    const row = (await getSourceSettingsRow(env.DB, traffic_source.id))!;
    await expect(
      syncSourceCost(env, row, {
        days: ["2026-12-05"],
        fetchFn: async () => {
          calls += 1;
          return Response.json({
            items: [{ date_time: "2026-12-05", campaign_id: 12180108, spent: 9 }],
            total_pages: PROPELLER_MAX_PAGES + 1,
          });
        },
      }),
    ).rejects.toThrow(`above the ${PROPELLER_MAX_PAGES} page limit. Spend was not imported.`);
    expect(calls).toBe(1);
    const stored = await env.DB.prepare(
      "SELECT spend_cents, external_zone_id FROM traffic_source_daily_stats WHERE traffic_source_id = ?",
    )
      .bind(traffic_source.id)
      .all<{ spend_cents: number; external_zone_id: string | null }>();
    expect(stored.results).toEqual([{ spend_cents: 111, external_zone_id: "z-old" }]);
  });

  it("syncs Adcash spend onto clicks by campaign and zone token", async () => {
    const { source, program } = await adcashCampaign();
    const z1 = await click(program.campaign_key, "zoneid=123&campaignid=77&clickid=s1");
    const z2 = await click(program.campaign_key, "zoneid=456&campaignid=77&clickid=s2");
    await api("PUT", `/api/sources/${source.id}/settings`, { api_provider: "adcash", api_key: "k" });

    const day = today();
    const row = (await getSourceSettingsRow(env.DB, source.id))!;
    fetchMock.activate();
    fetchMock
      .get("https://api.frankfurter.app")
      .intercept({ path: () => true })
      .reply(200, { date: day, rates: { USD: 1.16 } })
      .persist();
    try {
      const result = await syncSourceCost(env, row, {
        days: [day],
        fetchFn: mockAdcashFetch([
            { date: day, campaign_id: "77", zone_id: "123", spend: 3, impressions: 5000 },
            { date: day, campaign_id: "77", zone_id: "456", spend: 1.25, impressions: 2000 },
            { date: "2000-01-01", campaign_id: "77", zone_id: "123", spend: 99 },
          ]),
      });
      expect(result).toMatchObject({ updates: 2, clicks_updated: 2, total_cents: 425, total_impressions: 0 });
      const adcashGrouped = await api<{ rows: Array<{ key: string | null; metrics: { cost_cents: number } }> }>(
        "GET",
        `/api/reports/grouped?by=sub1&campaign_id=${program.id}&from=${day}&to=${day}`,
      );
      expect(adcashGrouped.rows.find((r) => r.key === "123")?.metrics.cost_cents).toBe(300);
      expect(adcashGrouped.rows.find((r) => r.key === "456")?.metrics.cost_cents).toBe(125);

      const { cost_updates } = await api<{ cost_updates: Array<{ origin: string }> }>("GET", `/api/campaigns/${program.id}/costs`);
      expect(cost_updates.every((u) => u.origin === "api")).toBe(true);
    } finally {
      fetchMock.deactivate();
    }
  });

  it("hourly cost sync imports mapped and unmapped sources and records a provider error", async () => {
    const token = "test-propeller-token";
    const failToken = "test-propeller-fail-token";
    const now = Date.parse("2026-12-06T17:17:00Z");
    const { traffic_source } = await api<{ traffic_source: { id: string } }>(
      "POST",
      "/api/sources/from-template",
      { template_id: "propellerads", name: "Propeller hourly" },
      201,
    );
    const { program } = await api<{ program: { id: string } }>(
      "POST",
      "/api/programs",
      { name: "YesPlay AND", destination_url: MERCHANT, traffic_source_id: traffic_source.id },
      201,
    );
    await api("PUT", `/api/sources/${traffic_source.id}/settings`, { api_provider: "propellerads", api_key: token });
    await api(
      "POST",
      `/api/sources/${traffic_source.id}/campaign-mappings`,
      { program_id: program.id, external_campaign_id: "12180108" },
      201,
    );

    const { traffic_source: failing } = await api<{ traffic_source: { id: string } }>(
      "POST",
      "/api/sources/from-template",
      { template_id: "propellerads", name: "Propeller hourly fail" },
      201,
    );
    const { program: failProgram } = await api<{ program: { id: string } }>(
      "POST",
      "/api/programs",
      { name: "YesPlay fail", destination_url: MERCHANT, traffic_source_id: failing.id },
      201,
    );
    await api("PUT", `/api/sources/${failing.id}/settings`, { api_provider: "propellerads", api_key: failToken });
    await api(
      "POST",
      `/api/sources/${failing.id}/campaign-mappings`,
      { program_id: failProgram.id, external_campaign_id: "12180126" },
      201,
    );

    const { traffic_source: unmapped } = await api<{ traffic_source: { id: string } }>(
      "POST",
      "/api/sources/from-template",
      { template_id: "propellerads", name: "Propeller hourly unmapped" },
      201,
    );
    await api("PUT", `/api/sources/${unmapped.id}/settings`, { api_provider: "propellerads", api_key: token });

    const { traffic_source: emptyKey } = await api<{ traffic_source: { id: string } }>(
      "POST",
      "/api/sources/from-template",
      { template_id: "propellerads", name: "Propeller hourly empty key" },
      201,
    );
    const { program: emptyProgram } = await api<{ program: { id: string } }>(
      "POST",
      "/api/programs",
      { name: "YesPlay empty", destination_url: MERCHANT, traffic_source_id: emptyKey.id },
      201,
    );
    await api("PUT", `/api/sources/${emptyKey.id}/settings`, { api_provider: "propellerads", api_key: token });
    await api(
      "POST",
      `/api/sources/${emptyKey.id}/campaign-mappings`,
      { program_id: emptyProgram.id, external_campaign_id: "12180999" },
      201,
    );
    await env.DB.prepare("UPDATE traffic_source_settings SET api_key_sealed = '' WHERE traffic_source_id = ?")
      .bind(emptyKey.id)
      .run();

    fetchMock.activate();
    fetchMock
      .get("https://api.frankfurter.app")
      .intercept({ path: () => true })
      .reply(200, {
        rates: {
          "2026-12-04": { USD: 1.16 },
          "2026-12-05": { USD: 1.16 },
          "2026-12-06": { USD: 1.16 },
        },
      })
      .persist();
    const urls: string[] = [];
    let results: Awaited<ReturnType<typeof syncAllSourceCosts>>;
    try {
      results = await syncAllSourceCosts(env, {
        now,
        fetchFn: async (url, init) => {
          urls.push(String(url));
          const headers = init?.headers as Record<string, string> | undefined;
          const auth = headers?.Authorization ?? "";
          if (auth.includes(failToken)) return new Response(`unauthorized ${failToken}`, { status: 401 });
          return Response.json({
            result: [
              { date_time: "2026-12-05 00:00:00", campaign_id: 12180108, zone_id: 1, spent: 4.5, impressions: 10 },
              { date_time: "2026-12-06 00:00:00", campaign_id: 12180108, zone_id: 1, spent: 1, impressions: 2 },
            ],
          });
        },
      });
    } finally {
      fetchMock.deactivate();
    }
    const statsUrls = urls
      .map((url) => new URL(url))
      .filter((url) => url.hostname === "ssp-api.propellerads.com" && url.pathname.includes("/adv/statistics"));
    expect(statsUrls.length).toBeGreaterThan(0);
    expect(statsUrls.every((url) => url.searchParams.getAll("group_by[]").join(",") === "date_time,campaign_id")).toBe(true);
    expect(statsUrls.some((url) => url.searchParams.getAll("campaign_id[]").includes("12180108"))).toBe(true);
    expect(statsUrls.some((url) => url.searchParams.getAll("campaign_id[]").length === 0)).toBe(true);
    expect(JSON.stringify(results)).not.toContain(token);
    expect(JSON.stringify(results)).not.toContain(failToken);

    const synced = results.find((row) => row.traffic_source_id === traffic_source.id);
    expect(synced?.days).toEqual(["2026-12-05", "2026-12-06"]);
    expect(synced?.daily_stats_created).toBe(2);
    const stored = await env.DB.prepare(
      "SELECT date, spend_cents, currency FROM traffic_source_daily_stats WHERE traffic_source_id = ? ORDER BY date",
    )
      .bind(traffic_source.id)
      .all<{ date: string; spend_cents: number; currency: string }>();
    expect(stored.results).toEqual([
      { date: "2026-12-05", spend_cents: 450, currency: "USD" },
      { date: "2026-12-06", spend_cents: 100, currency: "USD" },
    ]);
    const syncedSettings = await settingsRow(traffic_source.id);
    expect(syncedSettings?.last_sync_at).toEqual(expect.any(Number));
    expect(syncedSettings?.last_sync_error).toBeNull();

    const failedSettings = await settingsRow(failing.id);
    expect(failedSettings?.last_sync_at).toEqual(expect.any(Number));
    expect(failedSettings?.last_sync_error).toBe("PropellerAds API 401");
    expect(failedSettings?.last_sync_error).not.toContain(failToken);

    const spread = results.find((row) => row.traffic_source_id === unmapped.id);
    expect(spread?.updates).toBeGreaterThan(0);
    const spreadSettings = await settingsRow(unmapped.id);
    expect(spreadSettings?.last_sync_at).toEqual(expect.any(Number));
    const blank = await settingsRow(emptyKey.id);
    expect(blank?.last_sync_at).toBeNull();
  }, 20_000);

  it("exposes the new tools over MCP", async () => {
    const res = await SELF.fetch("http://localhost/api/tokens", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ name: "test" }),
    });
    const { token } = await res.json<{ token: string }>();
    const call = async (name: string, args: Record<string, unknown>) => {
      const reply = await SELF.fetch("http://localhost/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      return (await reply.json<{ result: { isError?: boolean; structuredContent?: Record<string, unknown> } }>()).result;
    };
    const templates = await call("list_source_templates", {});
    expect(templates.isError).toBeFalsy();
    const created = await call("create_traffic_source_from_template", { template_id: "zeropark" });
    expect(created.isError).toBeFalsy();
  });
});
