import { expect, test, type Page } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import path from "node:path";

const dir = process.env.TRACKING_SCREENSHOT_DIR;
const prefix = process.env.TRACKING_SCREENSHOT_PREFIX ?? "shot";

test.skip(!dir, "Set TRACKING_SCREENSHOT_DIR to capture Tracking before/after screenshots");

const viewports = [
  { name: "1280", width: 1280, height: 900 },
  { name: "820", width: 820, height: 1024 },
  { name: "390", width: 390, height: 844 },
] as const;

const user = {
  id: "usr_tracking_shot",
  email: "tracking@example.com",
  account_id: "usr_tracking_shot",
  account_email: "tracking@example.com",
  role: "owner",
  email_verified: true,
};

const programId = "prg_tracking_shot";
const campaignKey = "betsson_co_and_a1pxy77o";
const campaignUrl = `http://127.0.0.1:5184/c/${campaignKey}`;
const creativeUrl =
  `${campaignUrl}?zoneid=[zone]&campaignid=[campaign]&country=[country]` +
  `&cost={redirection_cost}&clickid=[clickid]&creativeid=[ban]`;
const postbackUrl =
  "http://127.0.0.1:5184/click?cnv_id={click_id}&key=881c5a46641d60698df7e21a7e8d1a62";

const program = {
  id: programId,
  user_id: user.id,
  name: "Betsson CO_AND",
  slug: campaignKey,
  api_key: "unused",
  campaign_key: campaignKey,
  destination_url: "https://brand.example/offer?subid1={click_id}",
  status: "active",
  traffic_source_id: "src_ad_platform",
  group_id: null,
  offer_id: null,
  offer_locked: 0,
  brand_id: null,
  brand_locked: 0,
  brand_name: null,
  tags: null,
  lenient_postbacks: 0,
  created_at: Date.now(),
};

async function mockTrackingApi(page: Page) {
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
    if (apiPath === "/api/sources/api-connections") {
      return route.fulfill({
        json: { missing_required: false, warnings: [], sources: [], brands: [], postback_url: "" },
      });
    }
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
            postback_url: postbackUrl,
            postback_key_required: false,
            campaign_url: campaignUrl,
            offer_url_macro: "{click_id}",
            redirect_params: ["click_id", "velo_ref"],
            tracking_domain: null,
            inferred_network: "yesplay",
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
    if (apiPath === `/api/programs/${programId}/affiliates`) {
      return route.fulfill({ json: { affiliates: [] } });
    }
    if (apiPath === `/api/campaigns/${programId}/source-link`) {
      return route.fulfill({
        json: {
          traffic_source_id: "src_ad_platform",
          campaign_url: campaignUrl,
          tracking_url: creativeUrl,
          tokens: [
            { param: "zoneid", slot: "sub1", name: "Zone", macro: "[zone]" },
            { param: "campaignid", slot: "sub2", name: "Campaign", macro: "[campaign]" },
            { param: "country", slot: "sub3", name: "Country", macro: "[country]" },
            { param: "cost", slot: "cost", name: "Cost", macro: "{redirection_cost}" },
            { param: "clickid", slot: "external_id", name: "Click ID", macro: "[clickid]" },
            { param: "creativeid", slot: "sub4", name: "Creative", macro: "[ban]" },
          ],
          labels: {},
        },
      });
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
    if (apiPath === "/api/entities/brands") return route.fulfill({ json: { timezone: "UTC", brands: [] } });
    if (apiPath === "/api/entities/offers") return route.fulfill({ json: { offers: [] } });
    if (apiPath === "/api/postbacks") return route.fulfill({ json: { postbacks: [] } });
    if (apiPath === "/api/ops/postback-key") {
      return route.fulfill({
        json: { postback_key: { key: "881c5a46641d60698df7e21a7e8d1a62", required: false } },
      });
    }
    if (apiPath === "/api/tracking-domains") return route.fulfill({ json: { tracking_domains: [] } });
    if (apiPath.startsWith("/api/reports")) {
      return route.fulfill({ json: { campaigns: [], rows: [], days: [] } });
    }
    return route.fulfill({ status: 200, json: {} });
  });
}

test("capture Tracking tab", async ({ page }) => {
  test.setTimeout(90_000);
  await mkdir(dir!, { recursive: true });
  await mockTrackingApi(page);
  await page.goto(`/app/campaigns/${programId}/tracking`);
  await expect(page.getByRole("heading", { name: /Edit: Betsson CO_AND/ })).toBeVisible({
    timeout: 20_000,
  });
  // Wait for either the new or old Tracking card copy.
  await expect(
    page.getByRole("heading", { name: /Set up tracking|Tracking & postback/ }).first(),
  ).toBeVisible({ timeout: 20_000 });

  for (const viewport of viewports) {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await page.waitForTimeout(250);
    await page.screenshot({
      path: path.join(dir!, `${prefix}-${viewport.name}.png`),
      fullPage: true,
    });
  }
});
