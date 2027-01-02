import { env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { credentialRemovePrompt } from "../src/lib/api-connections-ui";
import {
  brandPostbackSince,
  BRAND_LAST_POSTBACK_SQL,
  BRAND_POSTBACK_LOOKBACK_MS,
  buildSourceConnection,
  credentialsForSource,
  warningsForSource,
} from "../worker/lib/api-connections";
import { registerTestUser } from "./helpers";
import { initSql } from "./schema";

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

describe("api connections summary", () => {
  beforeAll(async () => {
    for (const statement of initSql.split(";").map((s) => s.trim()).filter(Boolean)) {
      await env.DB.prepare(statement).run();
    }
    ({ authHeaders } = await registerTestUser());
  });

  it("requires auth", async () => {
    const res = await SELF.fetch("http://localhost/api/sources/api-connections");
    expect(res.status).toBe(401);
  });

  it("lists sources with Saved/Missing credentials and never returns token values", async () => {
    const secret = `adcash-reporting-token-${crypto.randomUUID()}`;
    const { traffic_source } = await api<{ traffic_source: { id: string; name: string } }>(
      "POST",
      "/api/sources/from-template",
      { template_id: "adcash", name: "Adcash for connections" },
      201,
    );
    await api("PUT", `/api/sources/${traffic_source.id}/settings`, {
      api_provider: "adcash",
      api_key: secret,
    });

    const { program } = await api<{ program: { id: string } }>(
      "POST",
      "/api/programs",
      {
        name: "Linked campaign",
        destination_url: "https://merchant.example.com/offer",
        traffic_source_id: traffic_source.id,
      },
      201,
    );
    await api(
      "POST",
      `/api/sources/${traffic_source.id}/campaign-mappings`,
      { program_id: program.id, external_campaign_id: "459729072" },
      201,
    );

    const summary = await api<{
      missing_required: boolean;
      warnings: Array<{ message: string }>;
      sources: Array<{
        id: string;
        name: string;
        linked_campaign_ids: number;
        credentials: Array<{ id: string; status: string; powers: string; label: string }>;
        spend_sync: { last_at: number | null; last_error: string | null };
        status_sync: { last_at: number | null; last_error: string | null };
      }>;
      brands: unknown[];
      postback_url: string;
    }>("GET", "/api/sources/api-connections");

    const raw = JSON.stringify(summary);
    expect(raw).not.toContain(secret);
    expect(raw).not.toMatch(/api_key_sealed|status_api_key_sealed|"api_key"\s*:\s*"[^"]+"/);
    expect(raw.toLowerCase()).not.toContain("bearer ");

    const card = summary.sources.find((row) => row.id === traffic_source.id);
    expect(card).toBeTruthy();
    expect(card!.linked_campaign_ids).toBe(1);
    expect(card!.credentials).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "api_key",
          status: "saved",
          powers: "Imports spend",
        }),
        expect.objectContaining({
          id: "status_api_key",
          status: "missing",
          powers: "Keeps campaign Active/Paused in sync",
        }),
      ]),
    );
    expect(summary.missing_required).toBe(true);
    expect(summary.warnings.some((w) => w.message.includes("Client API token missing"))).toBe(true);
    expect(summary.postback_url).toContain("/click?");
  });

  it("marks PropellerAds spend+status as one saved token", async () => {
    const secret = `propeller-token-${crypto.randomUUID()}`;
    const { traffic_source } = await api<{ traffic_source: { id: string } }>(
      "POST",
      "/api/sources/from-template",
      { template_id: "propellerads", name: "Propeller connections" },
      201,
    );
    await api("PUT", `/api/sources/${traffic_source.id}/settings`, {
      api_provider: "propellerads",
      api_key: secret,
    });

    const summary = await api<{
      sources: Array<{ id: string; credentials: Array<{ id: string; status: string; powers: string }> }>;
    }>("GET", "/api/sources/api-connections");
    const card = summary.sources.find((row) => row.id === traffic_source.id)!;
    expect(card.credentials).toEqual([
      expect.objectContaining({
        id: "api_key",
        status: "saved",
        powers: "Imports spend; keeps campaign Active/Paused in sync",
      }),
    ]);
    expect(JSON.stringify(summary)).not.toContain(secret);
  });

  it("includes sources with no advertising platform API", async () => {
    const { traffic_source } = await api<{ traffic_source: { id: string } }>(
      "POST",
      "/api/entities/traffic-sources",
      { name: "Custom pops", cost_type: "cpc", default_cost_cents: 1 },
      201,
    );
    const summary = await api<{
      sources: Array<{ id: string; has_api_integration: boolean; credentials: unknown[] }>;
    }>("GET", "/api/sources/api-connections");
    const card = summary.sources.find((row) => row.id === traffic_source.id)!;
    expect(card.has_api_integration).toBe(false);
    expect(card.credentials).toEqual([]);
  });

  it("ignores brand conversions older than the postback lookback window", async () => {
    const { brand } = await api<{ brand: { id: string } }>("POST", "/api/entities/brands", { name: "Lookback Brand" }, 201);
    const { program } = await api<{ program: { id: string } }>(
      "POST",
      "/api/programs",
      {
        name: "Lookback campaign",
        destination_url: "https://merchant.example.com/lookback",
        brand_id: brand.id,
        brand_locked: 1,
      },
      201,
    );
    const { affiliate } = await api<{ affiliate: { id: string } }>(
      "POST",
      `/api/programs/${program.id}/affiliates`,
      { name: "Partner" },
      201,
    );

    const now = Date.now();
    const oldAt = now - BRAND_POSTBACK_LOOKBACK_MS - 24 * 60 * 60 * 1000;
    const recentAt = now - 2 * 24 * 60 * 60 * 1000;
    await env.DB.prepare(
      `INSERT INTO conversions (id, program_id, affiliate_id, order_id, amount_cents, status, currency, event, created_at)
       VALUES (?, ?, ?, ?, 0, 'approved', 'USD', 'ftd', ?)`,
    )
      .bind(`cv_old_${brand.id}`, program.id, affiliate.id, `ord_old_${brand.id}`, oldAt)
      .run();

    let summary = await api<{
      brands: Array<{ id: string; last_postback_at: number | null; received_recently: boolean }>;
    }>("GET", "/api/sources/api-connections");
    expect(summary.brands.find((row) => row.id === brand.id)?.last_postback_at ?? null).toBeNull();

    await env.DB.prepare(
      `INSERT INTO conversions (id, program_id, affiliate_id, order_id, amount_cents, status, currency, event, created_at)
       VALUES (?, ?, ?, ?, 0, 'approved', 'USD', 'ftd', ?)`,
    )
      .bind(`cv_recent_${brand.id}`, program.id, affiliate.id, `ord_recent_${brand.id}`, recentAt)
      .run();

    summary = await api("GET", "/api/sources/api-connections");
    const card = summary.brands.find((row) => row.id === brand.id)!;
    expect(card.last_postback_at).toBe(recentAt);
    expect(card.received_recently).toBe(true);
  });

  it("plans the bounded brand postback query on program_id + created_at", async () => {
    expect(BRAND_LAST_POSTBACK_SQL).toContain("cv.created_at >= ?");
    expect(brandPostbackSince(1_800_000_000_000)).toBe(1_800_000_000_000 - BRAND_POSTBACK_LOOKBACK_MS);
    const plan = JSON.stringify(
      await env.DB.prepare(`EXPLAIN QUERY PLAN ${BRAND_LAST_POSTBACK_SQL}`)
        .bind("usr_plan", brandPostbackSince())
        .raw(),
    );
    expect(plan).toMatch(/idx_conversions_program_created|conversions/);
  });
});

describe("api connection helpers", () => {
  it("warns when Adcash Client API token is missing for linked campaigns", () => {
    const credentials = credentialsForSource({
      api_provider: "adcash",
      has_api_key: true,
      has_status_api_key: false,
      linked_campaign_ids: 2,
    });
    const warnings = warningsForSource({ id: "src", name: "Adcash" }, credentials);
    expect(warnings.map((w) => w.message)).toEqual([
      "Adcash: Client API token missing, so campaign status won't sync",
    ]);
  });

  it("does not require Client API token when no campaign ids are linked", () => {
    const credentials = credentialsForSource({
      api_provider: "adcash",
      has_api_key: true,
      has_status_api_key: false,
      linked_campaign_ids: 0,
    });
    expect(credentials.find((c) => c.id === "status_api_key")?.required).toBe(false);
    expect(warningsForSource({ id: "src", name: "Adcash" }, credentials)).toEqual([]);
  });

  it("builds a public source card without secrets", () => {
    const card = buildSourceConnection({
      id: "src_1",
      name: "Adcash",
      linked_campaign_ids: 1,
      settings: {
        traffic_source_id: "src_1",
        user_id: "u",
        template: "adcash",
        tokens: "[]",
        api_provider: "adcash",
        api_key_sealed: "v1.sealed",
        status_api_key_sealed: null,
        last_sync_at: 100,
        last_sync_error: null,
        last_status_sync_at: null,
        last_status_sync_error: null,
        updated_at: 100,
      },
    });
    expect(card.credentials.map((c) => c.status)).toEqual(["saved", "missing"]);
    expect(JSON.stringify(card)).not.toContain("v1.sealed");
  });

  it("explains that removing a token stops spend or status sync", () => {
    expect(credentialRemovePrompt("api_key", "Adcash", "adcash")).toEqual({
      what: "API token for Adcash",
      detail: "Spend import will stop for this source until a new API token is saved.",
    });
    expect(credentialRemovePrompt("status_api_key", "Adcash", "adcash")).toEqual({
      what: "Client API token for Adcash",
      detail: "Campaign status sync will stop for this source until a new Client API token is saved.",
    });
    expect(credentialRemovePrompt("api_key", "PropellerAds", "propellerads").detail).toContain(
      "Spend import and campaign status sync will stop",
    );
  });
});
