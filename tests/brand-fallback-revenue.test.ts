import { env, SELF } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { BROWSER_HEADERS, registerTestUser } from "./helpers";
import { initSql } from "./schema";

async function json<T>(response: Response): Promise<T> {
  return response.json() as Promise<T>;
}

describe("brand revenue fallback and hints", () => {
  let authHeaders: Record<string, string>;

  beforeAll(async () => {
    for (const statement of initSql.split(";").map((part) => part.trim()).filter(Boolean)) {
      await env.DB.prepare(statement).run();
    }
  });

  beforeEach(async () => {
    ({ authHeaders } = await registerTestUser());
  });

  async function api(method: string, path: string, body?: unknown) {
    return SELF.fetch(`http://localhost${path}`, {
      method,
      headers: authHeaders,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  it("prices conversions from the campaign's explicit brand when no offer matches", async () => {
    const brand = await json<{ brand: { id: string } }>(
      await api("POST", "/api/entities/brands", { name: "Betsson Fallback" }),
    );
    await api("POST", `/api/entities/brands/${brand.brand.id}/deals`, {
      event_type: "ftd",
      amount_cents: 2500,
      currency: "USD",
      effective_from: "2020-01-01",
    });

    const created = await json<{ program: { id: string; campaign_key: string } }>(
      await api("POST", "/api/programs", {
        name: "Brand locked no offer",
        destination_url: "https://casino.example/no-token-match",
        brand_id: brand.brand.id,
        brand_locked: 1,
        offer_locked: 1,
        offer_id: null,
      }),
    );

    const { affiliate } = await json<{ affiliate: { code: string } }>(
      await api("POST", `/api/programs/${created.program.id}/affiliates`, { name: "Aff" }),
    );
    const click = await SELF.fetch(`http://localhost/r/${affiliate.code}`, {
      redirect: "manual",
      headers: BROWSER_HEADERS,
    });
    expect(click.status).toBe(302);
    const location = click.headers.get("Location") ?? "";
    const clickId = new URL(location).searchParams.get("click_id");
    expect(clickId).toBeTruthy();

    const postback = await SELF.fetch(
      `http://localhost/click?cnv_id=${clickId}&event=ftd&payout=0`,
    );
    expect(postback.status).toBe(200);

    const campaigns = await json<{
      campaigns: Array<{ id: string; revenue_by_currency: Record<string, number>; revenue_hint: string | null }>;
    }>(await api("GET", "/api/reports/campaigns?from=2020-01-01&to=2099-01-01"));
    const row = campaigns.campaigns.find((campaign) => campaign.id === created.program.id);
    expect(row?.revenue_by_currency.USD).toBe(2500);
    expect(row?.revenue_hint).toBeNull();
  });

  it("hints when a revenue-share-only deal has zero postback amounts", async () => {
    const brand = await json<{ brand: { id: string } }>(
      await api("POST", "/api/entities/brands", { name: "RS Hint Brand" }),
    );
    await api("POST", `/api/entities/brands/${brand.brand.id}/deals`, {
      event_type: "revshare",
      amount_cents: 0,
      currency: "USD",
      revshare_bps: 2500,
      effective_from: "2020-01-01",
    });
    const offer = await json<{ offer: { id: string } }>(
      await api("POST", "/api/entities/offers", {
        name: "RS Offer",
        url: "https://track.example/rs-hint",
        payout_cents: 0,
        brand_id: brand.brand.id,
      }),
    );
    const created = await json<{ program: { id: string } }>(
      await api("POST", "/api/programs", {
        name: "RS only campaign",
        destination_url: "https://track.example/rs-hint",
        offer_id: offer.offer.id,
        offer_locked: 1,
      }),
    );
    const { affiliate } = await json<{ affiliate: { code: string } }>(
      await api("POST", `/api/programs/${created.program.id}/affiliates`, { name: "Aff" }),
    );
    const click = await SELF.fetch(`http://localhost/r/${affiliate.code}`, {
      redirect: "manual",
      headers: BROWSER_HEADERS,
    });
    const clickId = new URL(click.headers.get("Location") ?? "http://x").searchParams.get("click_id");
    await SELF.fetch(`http://localhost/click?cnv_id=${clickId}&event=ftd&payout=0`);

    const campaigns = await json<{
      campaigns: Array<{ id: string; revenue_hint: string | null; revenue_by_currency: Record<string, number> }>;
    }>(await api("GET", "/api/reports/campaigns?from=2020-01-01&to=2099-01-01"));
    const row = campaigns.campaigns.find((campaign) => campaign.id === created.program.id);
    expect(row?.revenue_by_currency.USD ?? 0).toBe(0);
    expect(row?.revenue_hint).toBe("rs_needs_amount");
  });

  it("does not report no_deal for a brand that only has a revenue-share deal with positive amount", async () => {
    const brand = await json<{ brand: { id: string } }>(
      await api("POST", "/api/entities/brands", { name: "RS Positive" }),
    );
    await api("POST", `/api/entities/brands/${brand.brand.id}/deals`, {
      event_type: "revshare",
      amount_cents: 0,
      currency: "USD",
      revshare_bps: 5000,
      effective_from: "2020-01-01",
    });
    const offer = await json<{ offer: { id: string } }>(
      await api("POST", "/api/entities/offers", {
        name: "RS Pos Offer",
        url: "https://track.example/rs-pos",
        payout_cents: 0,
        brand_id: brand.brand.id,
      }),
    );
    const created = await json<{ program: { id: string } }>(
      await api("POST", "/api/programs", {
        name: "RS positive campaign",
        destination_url: "https://track.example/rs-pos",
        offer_id: offer.offer.id,
        offer_locked: 1,
      }),
    );
    const { affiliate } = await json<{ affiliate: { code: string } }>(
      await api("POST", `/api/programs/${created.program.id}/affiliates`, { name: "Aff" }),
    );
    const click = await SELF.fetch(`http://localhost/r/${affiliate.code}`, {
      redirect: "manual",
      headers: BROWSER_HEADERS,
    });
    const clickId = new URL(click.headers.get("Location") ?? "http://x").searchParams.get("click_id");
    await SELF.fetch(`http://localhost/click?cnv_id=${clickId}&event=deposit&payout=10`);

    const campaigns = await json<{
      campaigns: Array<{ id: string; revenue_hint: string | null; revenue_by_currency: Record<string, number> }>;
    }>(await api("GET", "/api/reports/campaigns?from=2020-01-01&to=2099-01-01"));
    const row = campaigns.campaigns.find((campaign) => campaign.id === created.program.id);
    expect(row?.revenue_by_currency.USD).toBe(500);
    expect(row?.revenue_hint).toBeNull();
  });
});
