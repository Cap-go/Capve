import { expect, test, type Page } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import path from "node:path";

const dir = process.env.API_CONNECTIONS_SCREENSHOT_DIR;
const prefix = process.env.API_CONNECTIONS_SCREENSHOT_PREFIX ?? "shot";
const mode = process.env.API_CONNECTIONS_SCREENSHOT_MODE ?? "after";

test.skip(!dir, "Set API_CONNECTIONS_SCREENSHOT_DIR to capture API connections screenshots");

const viewports = [
  { name: "1280", width: 1280, height: 900 },
  { name: "820", width: 820, height: 1024 },
  { name: "390", width: 390, height: 844 },
] as const;

const user = {
  id: "usr_api_conn_shot",
  email: "api-connections@example.com",
  account_id: "usr_api_conn_shot",
  account_email: "api-connections@example.com",
  role: "owner",
  email_verified: true,
};

const sources = [
  {
    id: "src_adcash",
    user_id: user.id,
    name: "Adcash",
    cost_type: "cpm",
    default_cost_cents: 0,
    postback_percent: 100,
    currency: "EUR",
    created_at: 1_765_000_000_000,
  },
  {
    id: "src_propeller",
    user_id: user.id,
    name: "PropellerAds",
    cost_type: "cpc",
    default_cost_cents: 2,
    postback_percent: 100,
    currency: "USD",
    created_at: 1_765_000_000_000,
  },
  {
    id: "src_custom",
    user_id: user.id,
    name: "Custom pops",
    cost_type: "cpc",
    default_cost_cents: 1,
    postback_percent: 100,
    currency: "USD",
    created_at: 1_765_000_000_000,
  },
];

const brands = [
  {
    id: "brd_betsson",
    user_id: user.id,
    name: "Betsson",
    created_at: 1_765_000_000_000,
    click_id_param: "cid",
    deals: [
      {
        id: "deal_1",
        brand_id: "brd_betsson",
        event_type: "ftd",
        amount_cents: 5000,
        currency: "EUR",
        revshare_bps: null,
        effective_from: "2026-01-01",
        effective_to: null,
        note: null,
        created_at: 1_765_000_000_000,
        created_by: user.id,
        created_by_label: user.email,
      },
    ],
  },
];

const APP_URL = process.env.APP_URL ?? "https://capve.app";
// Match real MyAffiliates template macros from networkPostbackUrls / resolveBrandClickMacro.
const postbackBase = `${APP_URL.replace(/\/$/, "")}/click?cnv_id={payload}&payout={amount}&key=demo`;

const connections = {
  missing_required: true,
  warnings: [
    {
      source_id: "src_adcash",
      source_name: "Adcash",
      message: "Adcash: Client API token missing, so campaign status won't sync",
    },
  ],
  postback_url: `${APP_URL.replace(/\/$/, "")}/click?cnv_id={click_id}&key=demo`,
  sources: [
    {
      id: "src_adcash",
      name: "Adcash",
      template: "adcash",
      api_provider: "adcash",
      provider_name: "Adcash",
      has_api_integration: true,
      linked_campaign_ids: 2,
      credentials: [
        {
          id: "api_key",
          label: "Reporting API token",
          powers: "Imports spend",
          status: "saved",
          required: true,
        },
        {
          id: "status_api_key",
          label: "Client API token",
          powers: "Keeps campaign Active/Paused in sync",
          status: "missing",
          required: true,
        },
      ],
      spend_sync: { last_at: 1_765_100_000_000, last_error: null },
      status_sync: { last_at: null, last_error: null },
      traffic_source_href: "/app/traffic-sources?source=src_adcash",
    },
    {
      id: "src_propeller",
      name: "PropellerAds",
      template: "propellerads",
      api_provider: "propellerads",
      provider_name: "PropellerAds",
      has_api_integration: true,
      linked_campaign_ids: 1,
      credentials: [
        {
          id: "api_key",
          label: "API token",
          powers: "Imports spend; keeps campaign Active/Paused in sync",
          status: "saved",
          required: true,
        },
      ],
      spend_sync: { last_at: 1_765_050_000_000, last_error: null },
      status_sync: { last_at: 1_765_040_000_000, last_error: null },
      traffic_source_href: "/app/traffic-sources?source=src_propeller",
    },
    {
      id: "src_custom",
      name: "Custom pops",
      template: null,
      api_provider: null,
      provider_name: null,
      has_api_integration: false,
      linked_campaign_ids: 0,
      credentials: [],
      spend_sync: { last_at: null, last_error: null },
      status_sync: { last_at: null, last_error: null },
      traffic_source_href: "/app/traffic-sources?source=src_custom",
    },
  ],
  brands: [
    {
      id: "brd_betsson",
      name: "Betsson",
      click_id_param: "cid",
      network_name: "MyAffiliates (casino)",
      network_api: {
        supported: false as const,
        message: "Not supported yet for MyAffiliates (casino)",
      },
      postback_url: `${APP_URL.replace(/\/$/, "")}/click?cnv_id={click_id}&key=demo`,
      postback_urls: [
        {
          event: "registration",
          label: "Registration",
          url: `${postbackBase}&event=registration`,
        },
        {
          event: "ftd",
          label: "FTD",
          url: `${postbackBase}&event=ftd`,
        },
      ],
      last_postback_at: Date.now() - 3_600_000,
      received_recently: true,
      deals_in_effect: [
        { event_type: "ftd", amount_cents: 5000, currency: "EUR", revshare_bps: null },
      ],
    },
  ],
};

async function mockApis(page: Page) {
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
    if (apiPath === "/api/onboarding") {
      return route.fulfill({
        json: {
          accountId: user.account_id,
          campaignId: null,
          nextStep: null,
          complete: true,
          dismissed: true,
          emailTips: false,
          steps: { verify: true, campaign: true, click: true, conversion: true },
        },
      });
    }
    if (apiPath === "/api/programs" && method === "GET") return route.fulfill({ json: { programs: [] } });
    if (apiPath === "/api/reports/campaigns") return route.fulfill({ json: { campaigns: [] } });
    if (apiPath === "/api/entities/traffic-sources") {
      return route.fulfill({ json: { traffic_sources: sources } });
    }
    if (apiPath === "/api/entities/brands") {
      return route.fulfill({ json: { timezone: "UTC", brands } });
    }
    if (apiPath === "/api/entities/groups") return route.fulfill({ json: { groups: [] } });
    if (apiPath === "/api/entities/offers") return route.fulfill({ json: { offers: [] } });
    if (apiPath === "/api/entities/landers") return route.fulfill({ json: { landers: [] } });
    if (apiPath === "/api/entities/networks") return route.fulfill({ json: { networks: [] } });
    if (apiPath === "/api/postbacks") return route.fulfill({ json: { postbacks: [] } });
    if (apiPath === "/api/ops/team") return route.fulfill({ json: { members: [], invites: [] } });
    if (apiPath === "/api/sources/api-connections") return route.fulfill({ json: connections });
    if (apiPath === "/api/sources/templates") {
      return route.fulfill({
        json: {
          traffic_sources: [],
          networks: [],
          cost_providers: [
            {
              id: "adcash",
              name: "Adcash",
              key_label: "Reporting API token",
              key_help: "help",
              docs_url: "https://example.com",
            },
            {
              id: "propellerads",
              name: "PropellerAds",
              key_label: "API token",
              key_help: "help",
              docs_url: "https://example.com",
            },
          ],
        },
      });
    }
    if (apiPath === "/api/sources/campaign-counts") {
      return route.fulfill({ json: { counts: { src_adcash: 2, src_propeller: 1 } } });
    }
    if (/^\/api\/sources\/[^/]+\/settings$/.test(apiPath)) {
      return route.fulfill({
        json: {
          settings: {
            traffic_source_id: "src_adcash",
            template: "adcash",
            tokens: [],
            api_provider: "adcash",
            has_api_key: true,
            has_status_api_key: false,
            last_sync_at: 1_765_100_000_000,
            last_sync_error: null,
            last_status_sync_at: null,
            last_status_sync_error: null,
          },
        },
      });
    }
    if (/^\/api\/sources\/[^/]+\/campaign-mappings$/.test(apiPath)) {
      return route.fulfill({ json: { mappings: [] } });
    }
    if (/^\/api\/sources\/[^/]+\/campaigns$/.test(apiPath)) {
      return route.fulfill({ json: { campaigns: [] } });
    }
    if (apiPath.startsWith("/api/platforms")) {
      return route.fulfill({ json: { connection: null, providers: [] } });
    }
    return route.fulfill({ status: 404, json: { error: `unmocked ${method} ${apiPath}` } });
  });
}

async function shot(page: Page, name: string) {
  const file = path.join(dir!, `${prefix}-${name}.png`);
  await page.screenshot({ path: file, fullPage: true });
}

test(`api connections ${mode} screenshots`, async ({ page }) => {
  test.setTimeout(90_000);
  await mkdir(dir!, { recursive: true });
  await mockApis(page);
  await page.addInitScript(() => {
    try {
      localStorage.removeItem("capve.nav.collapsed");
    } catch {
      // private mode
    }
  });

  async function openSidebar() {
    await page.locator(".app-sidebar").evaluate((el) => {
      el.classList.add("is-open");
    });
    await expect(page.locator(".app-sidebar.is-open")).toBeVisible();
  }

  const route = mode === "before" ? "/app/traffic-sources" : "/app/api-connections";
  for (const viewport of viewports) {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await page.goto(route);
    await openSidebar();
    if (mode === "after") {
      await expect(page.getByRole("heading", { name: "API connections" })).toBeVisible();
      await expect(page.getByRole("heading", { name: "Advertising platforms" })).toBeVisible();
      await expect(page.getByText("Client API token missing")).toBeVisible();
      await expect(page.getByText(/https:\/\/capve\.app\/click/)).toHaveCount(2);
      await expect(page.getByText(/127\.0\.0\.1|localhost/)).toHaveCount(0);
      await expect(page.getByText("Not supported yet for MyAffiliates")).toBeVisible();
      await expect(page.getByRole("button", { name: "Copy Registration postback" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Remove" }).first()).toBeVisible();
    } else {
      await expect(page.getByRole("heading", { name: "API connections" })).toHaveCount(0);
      await expect(page.locator("main").getByText(/traffic source/i).first()).toBeVisible();
    }
    await shot(page, `page-${viewport.name}`);

    // Left menu with (after) or without (before) the API connections item.
    await page.goto("/app/campaigns");
    await openSidebar();
    if (mode === "after") {
      await expect(page.getByRole("link", { name: /API connections/ })).toBeVisible();
    }
    await page.locator(".app-sidebar").screenshot({
      path: path.join(dir!, `${prefix}-nav-${viewport.name}.png`),
    });
  }
});
