import { expect, test, type Page } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import path from "node:path";

const dir = process.env.CLONE_SCREENSHOT_DIR;
const prefix = process.env.CLONE_SCREENSHOT_PREFIX ?? "shot";
const openDialog = process.env.CLONE_SCREENSHOT_DIALOG === "1";

test.skip(!dir, "Set CLONE_SCREENSHOT_DIR to capture clone before/after screenshots");

const viewports = [
  { name: "1280", width: 1280, height: 900 },
  { name: "820", width: 820, height: 1024 },
  { name: "390", width: 390, height: 844 },
] as const;

const user = {
  id: "usr_clone_shot",
  email: "clone@example.com",
  account_id: "usr_clone_shot",
  account_email: "clone@example.com",
  role: "owner",
  email_verified: true,
};

const programId = "prg_clone_shot";
const campaignKey = "inkabet_pe_and_copy_il80y91x";

const program = {
  id: programId,
  user_id: user.id,
  name: "Inkabet PE_AND (copy)",
  slug: campaignKey,
  api_key: "unused",
  campaign_key: campaignKey,
  destination_url: "https://record.inkabet.pe/offer?subid1={click_id}",
  status: "paused",
  traffic_source_id: "src_ad_platform",
  group_id: null,
  offer_id: null,
  offer_locked: 0,
  brand_id: null,
  brand_locked: 0,
  brand_name: null,
  tags: null,
  lenient_postbacks: 1,
  created_at: Date.now(),
};

const creatives = [
  {
    id: "cr_homepage",
    program_id: programId,
    name: "Inkabet PE_AND_Homepage",
    destination_url: "https://record.inkabet.pe/lp",
    status: "active",
    created_at: Date.now(),
    updated_at: Date.now(),
    has_clicks: false,
    tracking_url: `http://127.0.0.1:5184/c/${campaignKey}?cr=cr_homepage`,
    history: [],
  },
  {
    id: "cr_casino",
    program_id: programId,
    name: "Inkabet PE_AND_Casino",
    destination_url: "https://record.inkabet.pe/casino",
    status: "active",
    created_at: Date.now(),
    updated_at: Date.now(),
    has_clicks: false,
    tracking_url: `http://127.0.0.1:5184/c/${campaignKey}?cr=cr_casino`,
    history: [],
  },
];

async function mockCloneApi(page: Page) {
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const apiPath = url.pathname;
    const method = request.method();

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
      return route.fulfill({ json: { complete: true, dismissed: true } });
    }
    if (apiPath === "/api/programs" && method === "GET") {
      return route.fulfill({ json: { programs: [program] } });
    }
    if (apiPath === `/api/programs/${programId}`) {
      return route.fulfill({ json: { program } });
    }
    if (apiPath === `/api/programs/${programId}/tracking`) {
      return route.fulfill({
        json: {
          tracking: {
            postback_url: "http://127.0.0.1:5184/click?cnv_id={click_id}",
            postback_key_required: false,
            campaign_url: `http://127.0.0.1:5184/c/${campaignKey}`,
            offer_url_macro: "{click_id}",
            redirect_params: ["click_id", "velo_ref"],
            tracking_domain: null,
            inferred_network: null,
          },
        },
      });
    }
    if (apiPath === `/api/programs/${programId}/stats`) {
      return route.fulfill({
        json: {
          program,
          totals: {
            clicks: 0,
            bots: 0,
            conversions: 0,
            revenue_cents: 0,
            conversion_rate: 0,
            events: {},
            event_metrics: {},
            revenue_by_currency: {},
          },
          currency: "USD",
          affiliates: [],
        },
      });
    }
    if (apiPath === `/api/campaigns/${programId}/creatives` && method === "GET") {
      return route.fulfill({ json: { creatives, can_write: true } });
    }
    if (apiPath === `/api/programs/${programId}/creatives` && method === "GET") {
      return route.fulfill({ json: { creatives, can_write: true } });
    }
    if (apiPath === "/api/entities/traffic-sources") {
      return route.fulfill({
        json: {
          traffic_sources: [
            {
              id: "src_ad_platform",
              user_id: user.id,
              name: "Advertising platform",
              cost_type: "cpc",
              default_cost_cents: 0,
              currency: "USD",
              postback_percent: 100,
              created_at: Date.now(),
            },
          ],
        },
      });
    }
    if (apiPath === "/api/entities/groups") return route.fulfill({ json: { groups: [] } });
    if (apiPath === "/api/entities/brands") return route.fulfill({ json: { brands: [] } });
    if (apiPath === "/api/entities/offers") return route.fulfill({ json: { offers: [] } });
    if (apiPath === `/api/ops/notes` || apiPath.startsWith("/api/ops/notes")) {
      return route.fulfill({ json: { notes: [] } });
    }
    if (apiPath.includes("/notes")) return route.fulfill({ json: { notes: [] } });
    return route.fulfill({ status: 404, json: { error: `unmocked ${method} ${apiPath}` } });
  });
}

test("clone campaign screenshots", async ({ page }) => {
  await mkdir(dir!, { recursive: true });
  await mockCloneApi(page);

  for (const viewport of viewports) {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await page.goto(`/app/campaigns/${programId}/general`);
    await expect(page.getByRole("heading", { name: /Edit: Inkabet PE_AND \(copy\)/ })).toBeVisible();
    await expect(page.getByRole("button", { name: "Clone", exact: true })).toBeVisible();

    if (openDialog) {
      page.once("dialog", (dialog) => dialog.dismiss());
      await page.getByRole("button", { name: "Clone", exact: true }).click();
      await expect(page.getByRole("heading", { name: "Clone campaign" })).toBeVisible({
        timeout: 5_000,
      });
      await expect(page.getByText("https://record.inkabet.pe/lp")).toBeVisible();
      await expect(page.getByText("https://record.inkabet.pe/casino")).toBeVisible();
      await page.waitForTimeout(200);
      await page.screenshot({
        path: path.join(dir!, `${prefix}-dialog-${viewport.name}.png`),
        fullPage: false,
      });
    } else {
      await page.waitForTimeout(200);
      await page.screenshot({
        path: path.join(dir!, `${prefix}-campaign-${viewport.name}.png`),
        fullPage: false,
      });
    }
  }
});
