import { expect, test, type Page } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import path from "node:path";

const dir = process.env.BRAND_SCREENSHOT_DIR;
const prefix = process.env.BRAND_SCREENSHOT_PREFIX ?? "shot";
const mode = process.env.BRAND_SCREENSHOT_MODE ?? "after";

test.skip(!dir, "Set BRAND_SCREENSHOT_DIR to capture Brand before/after screenshots");

const viewports = [
  { name: "1280", width: 1280, height: 900 },
  { name: "820", width: 820, height: 1024 },
  { name: "390", width: 390, height: 844 },
] as const;

const user = {
  id: "usr_brand_shot",
  email: "brand@example.com",
  account_id: "usr_brand_shot",
  account_email: "brand@example.com",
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
  {
    id: "brd_inkabet",
    user_id: user.id,
    name: "Inkabet",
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
    traffic_source_id: "src_adcash",
    group_id: null,
    offer_id: null,
    offer_locked: 0,
    brand_id: mode === "after" ? "brd_betsson" : null,
    brand_locked: mode === "after" ? 0 : 0,
    brand_name: mode === "after" ? "Betsson" : null,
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
    brand_id: mode === "after" ? "brd_inkabet" : null,
    brand_locked: mode === "after" ? 1 : 0,
    brand_name: mode === "after" ? "Inkabet" : null,
    tags: null,
    lenient_postbacks: 1,
    created_at: Date.now() - 1000,
  },
];

function reportRow(program: (typeof programs)[0]) {
  return {
    ...program,
    traffic_source_name: "Adcash",
    group_name: null,
    metrics: {
      clicks: 1200,
      unique_clicks: 1100,
      bot_clicks: 0,
      lp_clicks: 0,
      leads: 40,
      revenue_cents: 40000,
      cost_cents: 12000,
      profit_cents: 28000,
      roi: 233.3,
      epc: 33.3,
      cr: 3.33,
    },
    events: { registration: 30, ftd: 10 },
    currency: "EUR",
    revenue_by_currency: { EUR: 40000 },
    cost_by_currency: { EUR: 12000 },
    profit_by_currency: { EUR: 28000 },
    cost_currency: "EUR",
    spend_eur_cents: 12000,
    spend_usd_cents: 13000,
    spend_native: "EUR",
    spend_rates: [],
    impressions: null,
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

    if (apiPath === "/api/auth/me") return route.fulfill({ json: { user } });
    if (apiPath === "/api/auth/accounts") {
      return route.fulfill({
        json: { accounts: [{ account_id: user.id, email: user.email, role: "owner" }] },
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
      return route.fulfill({ json: { complete: true, dismissed: true } });
    }
    if (apiPath === "/api/programs" && method === "GET") {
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
    if (apiPath === "/api/entities/offers") {
      return route.fulfill({
        json: {
          offers: [
            {
              id: "ofr_bet",
              user_id: user.id,
              network_id: null,
              brand_id: "brd_betsson",
              brand_name: "Betsson",
              name: "Betsson CPA",
              url: "https://network.example/bets99",
              payout_cents: 0,
              created_at: Date.now(),
            },
          ],
        },
      });
    }
    if (apiPath === "/api/entities/networks") {
      return route.fulfill({ json: { networks: [] } });
    }
    if (apiPath === `/api/programs/${programs[0]!.id}` && method === "GET") {
      return route.fulfill({ json: { program: programs[0] } });
    }
    if (apiPath === `/api/programs/${programs[0]!.id}/tracking`) {
      return route.fulfill({
        json: {
          tracking: {
            postback_url: "http://127.0.0.1:5184/click?cnv_id={click_id}",
            postback_key_required: false,
            campaign_url: "http://127.0.0.1:5184/c/x",
            offer_url_macro: "{click_id}",
            redirect_params: ["click_id"],
            tracking_domain: null,
            inferred_network: null,
          },
        },
      });
    }
    if (apiPath === `/api/programs/${programs[0]!.id}/stats`) {
      return route.fulfill({
        json: {
          program: programs[0],
          totals: {
            clicks: 0,
            unique_clicks: 0,
            bot_clicks: 0,
            lp_clicks: 0,
            leads: 0,
            revenue_cents: 0,
            cost_cents: 0,
            profit_cents: 0,
            roi: null,
            epc: 0,
            cr: 0,
            events: {},
          },
          currency: "EUR",
          affiliates: [],
        },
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

test.describe("brand screenshots", () => {
  for (const viewport of viewports) {
    test(`campaigns list ${viewport.name}`, async ({ page }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await mockApi(page);
      await page.addInitScript(() => {
        localStorage.setItem("capve_campaigns_columns", JSON.stringify({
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
        }));
      });
      await page.goto("/app/campaigns");
      await expect(page.getByRole("button", { name: "Columns" })).toBeVisible();
      if (mode === "after") {
        await expect(page.getByRole("columnheader", { name: "Brand" })).toBeVisible();
        // Open the Brand filter popover (toolbar control, not the column sort header).
        await page.getByLabel("Brand", { exact: true }).click();
        await expect(page.locator(".brand-filter-menu").getByText("No brand")).toBeVisible();
      }
      await shot(page, `campaigns-${viewport.name}`);
    });
  }

  test("create form brand select and inline create", async ({ page }) => {
    test.skip(mode !== "after", "create brand picker is new");
    await page.setViewportSize({ width: 1280, height: 900 });
    await mockApi(page);
    await page.goto("/app/campaigns");
    await page.getByRole("button", { name: "Create a campaign" }).click();
    await expect(page.getByLabel("New campaign name")).toBeVisible();
    await page.locator(".brand-picker-trigger").click();
    await expect(page.getByPlaceholder("Search brands")).toBeVisible();
    await shot(page, "create-brand-open");
    await page.getByRole("button", { name: "Create new brand" }).click();
    await expect(page.getByPlaceholder("e.g. Betsson")).toBeVisible();
    await shot(page, "create-brand-inline");
  });

  test("campaign settings brand field", async ({ page }) => {
    test.skip(mode !== "after", "settings brand field is new");
    await page.setViewportSize({ width: 1280, height: 900 });
    await mockApi(page);
    await page.goto(`/app/campaigns/${programs[0]!.id}/general`);
    await expect(page.getByRole("heading", { name: "General information" })).toBeVisible();
    await expect(page.locator("label").filter({ hasText: "Brand" }).first()).toBeVisible();
    await shot(page, "settings-brand");
  });

  test("offers brand campaigns empty, picker, linked", async ({ page }) => {
    test.skip(mode !== "after", "link campaigns UI is new");
    await page.setViewportSize({ width: 1280, height: 900 });
    await mockApi(page);
    // Empty for Betsson; keep Inkabet campaign on the other brand so the picker shows "linked to …".
    await page.route("**/api/programs", async (route) => {
      if (route.request().method() === "GET") {
        return route.fulfill({
          json: {
            programs: programs.map((program) =>
              program.id === "prg_2"
                ? program
                : { ...program, brand_id: null, brand_name: null, brand_locked: 0 },
            ),
          },
        });
      }
      return route.fallback();
    });
    await page.goto("/app/offers");
    await expect(page.getByRole("button", { name: "Betsson" })).toBeVisible();
    await page.getByRole("button", { name: "Betsson" }).click();
    const drawer = page.locator("dialog.offer-drawer");
    await expect(drawer.getByRole("heading", { name: "Campaigns" })).toBeVisible();
    await expect(drawer.getByRole("button", { name: "Link campaigns" })).toBeVisible();
    await drawer.getByRole("heading", { name: "Campaigns" }).scrollIntoViewIfNeeded();
    await shot(page, "offers-campaigns-empty");
    await drawer.getByRole("button", { name: "Link campaigns" }).click();
    await expect(page.getByPlaceholder("Search campaigns")).toBeVisible();
    await expect(drawer.getByText(/linked to Inkabet/)).toBeVisible();
    await drawer.locator(".link-campaigns-picker").scrollIntoViewIfNeeded();
    await shot(page, "offers-campaigns-picker");

    // Linked list
    await page.unroute("**/api/programs");
    await mockApi(page);
    await page.goto("/app/offers");
    await page.getByRole("button", { name: "Betsson" }).click();
    await expect(drawer.getByRole("link", { name: "PropellerAds — Casino DE" })).toBeVisible();
    await expect(drawer.locator(".offer-campaign-unlink")).toBeVisible();
    await drawer.getByRole("heading", { name: "Campaigns" }).scrollIntoViewIfNeeded();
    await shot(page, "offers-campaigns-linked");
  });
});
