import { expect, test, type Page } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import path from "node:path";

const dir = process.env.SOURCE_SCREENSHOT_DIR;
const prefix = process.env.SOURCE_SCREENSHOT_PREFIX ?? "shot";
const mode = process.env.SOURCE_SCREENSHOT_MODE ?? "after";

test.skip(!dir, "Set SOURCE_SCREENSHOT_DIR to capture Traffic source before/after screenshots");

const viewports = [
  { name: "1280", width: 1280, height: 900 },
  { name: "820", width: 820, height: 1024 },
  { name: "390", width: 390, height: 844 },
] as const;

const user = {
  id: "usr_source_shot",
  email: "source@example.com",
  account_id: "usr_source_shot",
  account_email: "source@example.com",
  role: "owner",
  email_verified: true,
};

const brands = [
  {
    id: "brd_betsson",
    user_id: user.id,
    name: "Betsson",
    created_at: Date.now(),
    deals: [],
  },
];

const sources = [
  {
    id: "src_adcash",
    user_id: user.id,
    name: "Adcash",
    cost_type: "cpc",
    default_cost_cents: 0,
    postback_percent: 100,
    currency: "EUR",
    created_at: Date.now(),
  },
  {
    id: "src_propeller",
    user_id: user.id,
    name: "PropellerAds",
    cost_type: "cpc",
    default_cost_cents: 0,
    postback_percent: 100,
    currency: "EUR",
    created_at: Date.now(),
  },
];

const programs = [
  {
    id: "prg_1",
    user_id: user.id,
    name: "PropellerAds — Casino DE",
    slug: "propellerads_casino_de",
    api_key: "unused",
    campaign_key: "propellerads_casino_de_abc",
    destination_url: "https://record.betsson.co/land?cid={click_id}",
    status: "active",
    traffic_source_id: "src_propeller",
    group_id: null,
    offer_id: null,
    offer_locked: 0,
    brand_id: "brd_betsson",
    brand_locked: 0,
    brand_name: "Betsson",
    tags: null,
    lenient_postbacks: 1,
    created_at: Date.now(),
  },
  {
    id: "prg_2",
    user_id: user.id,
    name: "Inkabet Push CO",
    slug: "inkabet_push_co",
    api_key: "unused",
    campaign_key: "inkabet_push_co_xyz",
    destination_url: null,
    status: "active",
    traffic_source_id: "src_adcash",
    group_id: null,
    offer_id: null,
    offer_locked: 0,
    brand_id: null,
    brand_locked: 0,
    brand_name: null,
    tags: null,
    lenient_postbacks: 1,
    created_at: Date.now() - 1000,
  },
  {
    id: "prg_3",
    user_id: user.id,
    name: "Direct — no source",
    slug: "direct_no_source",
    api_key: "unused",
    campaign_key: "direct_no_source_xyz",
    destination_url: null,
    status: "paused",
    traffic_source_id: null,
    group_id: null,
    offer_id: null,
    offer_locked: 0,
    brand_id: null,
    brand_locked: 0,
    brand_name: null,
    tags: null,
    lenient_postbacks: 1,
    created_at: Date.now() - 2000,
  },
];

function reportRow(program: (typeof programs)[0]) {
  return {
    id: program.id,
    name: program.name,
    status: program.status,
    traffic_source_name:
      program.traffic_source_id === "src_adcash"
        ? "Adcash"
        : program.traffic_source_id === "src_propeller"
          ? "PropellerAds"
          : null,
    currency: "EUR",
    cost_currency: "EUR",
    metrics: {
      clicks: 120,
      leads: 4,
      revenue_cents: 4000,
      cost_cents: 1500,
      profit_cents: 2500,
      roi: 1.666,
    },
    events: { registration: 8, ftd: 2 },
    cost_by_currency: { EUR: 1500 },
    revenue_by_currency: { EUR: 4000 },
    profit_by_currency: { EUR: 2500 },
    spend_eur_cents: 1500,
    spend_usd_cents: 1600,
    impressions: 1000,
    spend_native: null,
    spend_rates: null,
    cost_source: "clicks",
    revenue_hint: null,
    revenue_brand_name: program.brand_name,
  };
}

async function mockApi(page: Page) {
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    const apiPath = url.pathname;
    const method = route.request().method();

    if (apiPath === "/api/auth/me") {
      return route.fulfill({ json: { user } });
    }
    if (apiPath === "/api/auth/accounts") {
      return route.fulfill({
        json: { accounts: [{ account_id: user.id, email: user.email, role: "owner" }] },
      });
    }
    if (apiPath === "/api/billing") {
      return route.fulfill({ json: { enabled: false, reportsAllowed: true } });
    }
    if (apiPath === "/api/onboarding") {
      return route.fulfill({
        json: {
          accountId: user.id,
          campaignId: null,
          steps: { verify: true, campaign: true, click: true, conversion: true },
          nextStep: null,
          complete: true,
          dismissed: false,
          emailTips: false,
        },
      });
    }
    if (apiPath === "/api/programs") {
      return route.fulfill({ json: { programs } });
    }
    if (apiPath.startsWith("/api/reports/campaigns")) {
      return route.fulfill({ json: { campaigns: programs.map(reportRow) } });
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
    if (apiPath === "/api/notifications") {
      return route.fulfill({ json: { unread: 0, items: [] } });
    }
    if (apiPath === "/api/sources/api-connections") {
      return route.fulfill({
        json: { missing_required: false, warnings: [], sources: [], brands: [], postback_url: "" },
      });
    }
    return route.fulfill({ status: 404, json: { error: `unmocked ${method} ${apiPath}` } });
  });
}

async function shot(page: Page, name: string) {
  await mkdir(dir!, { recursive: true });
  await page.screenshot({
    path: path.join(dir!, `${prefix}-${name}.png`),
    fullPage: false,
  });
}

test.describe("traffic source screenshots", () => {
  for (const viewport of viewports) {
    test(`campaigns list ${viewport.name}`, async ({ page }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await mockApi(page);
      await page.addInitScript(() => {
        localStorage.setItem(
          "capve_campaigns_columns",
          JSON.stringify({
            v: 3,
            columns: [
              "status",
              "campaign",
              "brand",
              "source",
              "clicks",
              "registrations",
              "ftd",
              "revenue",
              "spendEur",
              "regCost",
              "ftdCost",
              "spendUsd",
              "profit",
            ],
          }),
        );
      });
      await page.goto("/app/campaigns");
      await expect(page.getByRole("button", { name: "Columns" })).toBeVisible();
      if (mode === "after") {
        await expect(page.getByLabel("Traffic source", { exact: true })).toBeVisible();
        await page.getByLabel("Traffic source", { exact: true }).click();
        await expect(page.locator(".brand-filter-menu").getByText("No source")).toBeVisible();
      } else {
        await expect(page.getByLabel("Brand", { exact: true })).toBeVisible();
        await expect(page.getByLabel("Traffic source", { exact: true })).toHaveCount(0);
      }
      await shot(page, `campaigns-${viewport.name}`);
    });
  }
});
