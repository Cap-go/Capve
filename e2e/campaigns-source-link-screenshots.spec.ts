import { expect, test, type Page } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import path from "node:path";

const dir = process.env.SOURCE_LINK_SCREENSHOT_DIR;
const prefix = process.env.SOURCE_LINK_SCREENSHOT_PREFIX ?? "shot";
const mode = process.env.SOURCE_LINK_SCREENSHOT_MODE ?? "after";

test.skip(!dir, "Set SOURCE_LINK_SCREENSHOT_DIR to capture Campaigns source-link screenshots");

const viewports = [
  { name: "1280", width: 1280, height: 900 },
  { name: "820", width: 820, height: 1024 },
  { name: "390", width: 390, height: 844 },
] as const;

const user = {
  id: "usr_source_link_shot",
  email: "source-link@example.com",
  account_id: "usr_source_link_shot",
  account_email: "source-link@example.com",
  role: "owner",
  email_verified: true,
};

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

function programRow(opts: {
  id: string;
  name: string;
  sourceId: string | null;
  sourceName: string | null;
  linked?: string[];
  provider?: string | null;
  providerName?: string | null;
}) {
  const program = {
    id: opts.id,
    user_id: user.id,
    name: opts.name,
    slug: opts.id,
    api_key: "unused",
    campaign_key: opts.id,
    destination_url: "https://offer.example/?cid={click_id}",
    status: "active",
    traffic_source_id: opts.sourceId,
    group_id: null,
    offer_id: null,
    offer_locked: 0,
    brand_id: null,
    brand_locked: 0,
    brand_name: null,
    tags: null,
    lenient_postbacks: 1,
    created_at: 1_765_700_000_000,
    ...(mode === "after"
      ? {
          linked_external_campaign_ids: opts.linked ?? [],
          source_api_provider: opts.provider ?? null,
          source_api_provider_name: opts.providerName ?? null,
        }
      : {}),
  };
  const report = {
    ...program,
    traffic_source_name: opts.sourceName,
    group_name: null,
    cost_type: "cpc",
    default_cost_cents: 2,
    metrics: {
      clicks: 120,
      unique_clicks: 100,
      bot_clicks: 0,
      lp_clicks: 40,
      leads: 5,
      revenue_cents: 12500,
      cost_cents: 240,
      profit_cents: 12260,
      roi: 5108,
      epc: 104,
      cr: 4.2,
    },
    events: { registration: 3, ftd: 2 },
    imported_spend_cents: null,
    spend_eur_cents: null,
    spend_usd_cents: null,
    spend_native: null,
    spend_rates: [],
    impressions: null,
    cost_source: "clicks",
    currency: "EUR",
    revenue_by_currency: { EUR: 12500 },
    cost_currency: "EUR",
    cost_by_currency: { EUR: 240 },
    profit_by_currency: { EUR: 12260 },
  };
  return { program, report };
}

const rows = [
  programRow({
    id: "prg_linked",
    name: "Linked Adcash DE",
    sourceId: "src_adcash",
    sourceName: "Adcash",
    linked: ["459729072"],
    provider: "adcash",
    providerName: "Adcash",
  }),
  programRow({
    id: "prg_unlinked",
    name: "Unlinked Adcash NL",
    sourceId: "src_adcash",
    sourceName: "Adcash",
    linked: [],
    provider: "adcash",
    providerName: "Adcash",
  }),
  programRow({
    id: "prg_noapi",
    name: "Custom pops FR",
    sourceId: "src_custom",
    sourceName: "Custom pops",
    linked: [],
    provider: null,
    providerName: null,
  }),
];

async function mockApi(page: Page) {
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    const apiPath = url.pathname;
    if (apiPath === "/api/auth/me") return route.fulfill({ json: { user } });
    if (apiPath === "/api/auth/accounts") {
      return route.fulfill({
        json: { accounts: [{ account_id: user.id, email: user.email, role: "owner" }] },
      });
    }
    if (apiPath === "/api/billing") return route.fulfill({ json: { enabled: false, reportsAllowed: true } });
    if (apiPath === "/api/notifications") return route.fulfill({ json: { unread: 0, items: [] } });
    if (apiPath === "/api/onboarding") {
      return route.fulfill({
        json: {
          complete: true,
          dismissed: true,
          steps: { verify: true, campaign: true, click: true, conversion: true },
        },
      });
    }
    if (apiPath === "/api/programs") {
      return route.fulfill({ json: { programs: rows.map((row) => row.program) } });
    }
    if (apiPath.startsWith("/api/reports/campaigns")) {
      return route.fulfill({ json: { campaigns: rows.map((row) => row.report) } });
    }
    if (apiPath === "/api/entities/traffic-sources") {
      return route.fulfill({ json: { traffic_sources: sources } });
    }
    if (apiPath === "/api/entities/groups") return route.fulfill({ json: { groups: [] } });
    if (apiPath === "/api/entities/brands") return route.fulfill({ json: { timezone: "UTC", brands: [] } });
    if (apiPath === "/api/sources/api-connections") {
      return route.fulfill({
        json: { missing_required: false, warnings: [], sources: [], brands: [], postback_url: "" },
      });
    }
    return route.fulfill({ status: 404, json: { error: `unmocked ${apiPath}` } });
  });
}

async function shot(page: Page, name: string) {
  await mkdir(dir!, { recursive: true });
  await page.screenshot({ path: path.join(dir!, `${prefix}-${name}.png`), fullPage: false });
}

test(`campaigns source link ${mode}`, async ({ page }) => {
  test.setTimeout(60_000);
  await mockApi(page);
  await page.addInitScript(() => {
    try {
      localStorage.removeItem("capve.nav.collapsed");
      localStorage.setItem(
        "capve_campaigns_columns",
        JSON.stringify({
          v: 3,
          columns: ["status", "campaign", "source", "clicks", "ftd", "revenue", "profit"],
        }),
      );
    } catch {
      // private mode
    }
  });

  for (const viewport of viewports) {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await page.goto("/app/campaigns");
    await expect(page.getByText("Linked Adcash DE")).toBeVisible();
    await expect(page.getByText("Unlinked Adcash NL")).toBeVisible();
    if (mode === "after") {
      await expect(page.locator(".source-link-dot.is-linked")).toHaveCount(1);
      await expect(page.locator(".source-link-dot.is-unlinked")).toHaveCount(1);
    } else {
      await expect(page.locator(".source-link-dot")).toHaveCount(0);
    }
    await shot(page, `campaigns-${viewport.name}`);
  }
});
