import { expect, test, type Page } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import path from "node:path";

const dir = process.env.PAGER_SCREENSHOT_DIR;
const prefix = process.env.PAGER_SCREENSHOT_PREFIX ?? "shot";

test.skip(!dir, "Set PAGER_SCREENSHOT_DIR to capture Campaigns pager before/after screenshots");

const viewports = [
  { name: "1280", width: 1280, height: 900 },
  { name: "820", width: 820, height: 1024 },
  { name: "390", width: 390, height: 844 },
] as const;

const user = {
  id: "usr_pager_shot",
  email: "campaigns@example.com",
  account_id: "usr_pager_shot",
  account_email: "campaigns@example.com",
  role: "owner",
  email_verified: true,
};

const brands = [
  { id: "brd_betsson", user_id: user.id, name: "Betsson", created_at: 1_765_000_000_000, deals: [] },
  { id: "brd_inkabet", user_id: user.id, name: "Inkabet", created_at: 1_765_000_000_000, deals: [] },
];

const sources = [
  {
    id: "src_adcash",
    user_id: user.id,
    name: "Adcash",
    cost_type: "cpc",
    default_cost_cents: 2,
    postback_percent: 100,
    currency: "EUR",
    created_at: 1_765_000_000_000,
  },
  {
    id: "src_propeller",
    user_id: user.id,
    name: "PropellerAds",
    cost_type: "cpc",
    default_cost_cents: 3,
    postback_percent: 100,
    currency: "USD",
    created_at: 1_765_000_000_000,
  },
];

function makeCampaigns(count: number) {
  const baseMs = 1_765_700_000_000;
  return Array.from({ length: count }, (_, idx) => {
    const n = idx + 1;
    const isBetsson = idx % 2 === 0;
    const src = isBetsson ? sources[0]! : sources[1]!;
    const brand = isBetsson ? brands[0]! : brands[1]!;
    const clicks = 800 + (count - idx) * 15;
    const leads = 12 + (idx % 9);
    const rev = leads * 2500;
    const cost = Math.round(clicks * 1.8);
    return {
      program: {
        id: `prg_${String(n).padStart(3, "0")}`,
        user_id: user.id,
        name: `${brand.name} Campaign ${String(n).padStart(2, "0")}`,
        slug: `campaign_${n}`,
        api_key: `key_${n}`,
        campaign_key: `cmp_${String(n).padStart(3, "0")}`,
        destination_url: `https://offer.example/${n}?cid={click_id}`,
        status: idx % 5 === 4 ? "paused" : "active",
        traffic_source_id: src.id,
        group_id: null,
        offer_id: null,
        offer_locked: 0,
        brand_id: brand.id,
        brand_locked: 1,
        brand_name: brand.name,
        tags: null,
        lenient_postbacks: 1,
        created_at: baseMs - idx * 60_000,
      },
      report: {
        id: `prg_${String(n).padStart(3, "0")}`,
        user_id: user.id,
        name: `${brand.name} Campaign ${String(n).padStart(2, "0")}`,
        slug: `campaign_${n}`,
        api_key: `key_${n}`,
        campaign_key: `cmp_${String(n).padStart(3, "0")}`,
        destination_url: `https://offer.example/${n}?cid={click_id}`,
        status: idx % 5 === 4 ? "paused" : "active",
        traffic_source_id: src.id,
        group_id: null,
        offer_id: null,
        offer_locked: 0,
        brand_id: brand.id,
        brand_locked: 1,
        brand_name: brand.name,
        tags: null,
        lenient_postbacks: 1,
        created_at: baseMs - idx * 60_000,
        traffic_source_name: src.name,
        group_name: null,
        cost_type: src.cost_type,
        default_cost_cents: src.default_cost_cents,
        metrics: {
          clicks,
          unique_clicks: Math.round(clicks * 0.9),
          bot_clicks: 0,
          lp_clicks: 0,
          leads,
          revenue_cents: rev,
          cost_cents: cost,
          profit_cents: rev - cost,
          roi: Math.round(((rev - cost) / cost) * 1000) / 10,
          epc_cents: Math.round(rev / clicks),
          cpc_cents: 2,
          lp_ctr: 0,
          cr: Math.round((leads / clicks) * 10000) / 100,
        },
        events: { registration: leads * 2, ftd: leads },
        event_metrics: {},
        currency: "EUR",
        revenue_by_currency: { EUR: rev },
        cost_by_currency: { [src.currency]: cost },
        profit_by_currency: { EUR: rev - cost },
        cost_currency: src.currency,
        imported_spend_cents: cost,
        spend_eur_cents: cost,
        spend_usd_cents: Math.round(cost * 1.08),
        spend_native: src.currency,
        spend_rates: [],
        impressions: null,
        cost_source: "daily_stats",
        revenue_hint: null,
        revenue_brand_name: brand.name,
      },
    };
  });
}

async function mockCampaignsApi(page: Page, count: number) {
  const rows = makeCampaigns(count);
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    const apiPath = url.pathname;
    if (apiPath === "/api/auth/me") return route.fulfill({ json: { user } });
    if (apiPath === "/api/auth/accounts") {
      return route.fulfill({
        json: { accounts: [{ account_id: user.id, email: user.email, name: "Demo", role: "owner" }] },
      });
    }
    if (apiPath === "/api/billing") {
      return route.fulfill({ json: { enabled: false, reportsAllowed: true } });
    }
    if (apiPath === "/api/notifications") return route.fulfill({ json: { unread: 0, items: [] } });
    if (apiPath === "/api/sources/api-connections") {
      return route.fulfill({
        json: { missing_required: false, warnings: [], sources: [], brands: [], postback_url: "" },
      });
    }
    if (apiPath === "/api/onboarding") {
      return route.fulfill({ json: { complete: true, dismissed: true, steps: { verify: true, campaign: true, click: true, conversion: true } } });
    }
    if (apiPath === "/api/programs") {
      return route.fulfill({ json: { programs: rows.map((r) => r.program) } });
    }
    if (apiPath.startsWith("/api/reports/campaigns")) {
      return route.fulfill({ json: { campaigns: rows.map((r) => r.report) } });
    }
    if (apiPath === "/api/entities/traffic-sources") {
      return route.fulfill({ json: { traffic_sources: sources } });
    }
    if (apiPath === "/api/entities/groups") {
      return route.fulfill({ json: { groups: [] } });
    }
    if (apiPath === "/api/entities/brands") {
      return route.fulfill({ json: { timezone: "UTC", brands } });
    }
    return route.fulfill({ status: 404, json: { error: `unmocked ${apiPath}` } });
  });
}

async function shot(page: Page, name: string) {
  await mkdir(dir!, { recursive: true });
  await page.screenshot({
    path: path.join(dir!, `${prefix}-${name}.png`),
    fullPage: false,
  });
}

test.describe("campaigns pager screenshots", () => {
  for (const viewport of viewports) {
    test(`60 campaigns 50/page bottom ${viewport.name}`, async ({ page }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await mockCampaignsApi(page, 60);
      await page.goto("/app/campaigns");
      await expect(page.getByText("Betsson Campaign 01")).toBeVisible();
      await page.getByLabel("Rows per page").selectOption("50");
      await expect(page.getByText("Showing 1–50 of 60").first()).toBeVisible();
      await expect(page.locator(".assistant-launcher")).toBeVisible();
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      await shot(page, `campaigns-60-${viewport.name}`);
    });
  }

  test("24 campaigns 25/page bottom 1280", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await mockCampaignsApi(page, 24);
    await page.goto("/app/campaigns");
    await expect(page.getByText("Betsson Campaign 01")).toBeVisible();
    await expect(page.getByText("Showing 1–24 of 24").first()).toBeVisible();
    await expect(page.locator(".assistant-launcher")).toBeVisible();
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await shot(page, "campaigns-24-1280");
  });
});
