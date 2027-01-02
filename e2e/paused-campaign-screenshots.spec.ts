import { expect, test, type Page } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import path from "node:path";

const dir = process.env.PAUSED_CAMPAIGN_SCREENSHOT_DIR;
const mode = process.env.PAUSED_CAMPAIGN_SCREENSHOT_MODE ?? "after";

test.skip(!dir, "Set PAUSED_CAMPAIGN_SCREENSHOT_DIR to capture paused-campaign before/after screenshots");

const viewports = [
  { name: "1280", width: 1280, height: 900 },
  { name: "820", width: 820, height: 1024 },
  { name: "390", width: 390, height: 844 },
] as const;

const user = {
  id: "usr_paused_shot",
  email: "paused@example.com",
  account_id: "usr_paused_shot",
  account_email: "paused@example.com",
  role: "owner",
  email_verified: true,
};

const program = {
  id: "prg_paused",
  user_id: user.id,
  name: "Adcash — PE_AND",
  slug: "adcash_pe_and",
  api_key: "unused",
  campaign_key: "pe_and",
  destination_url: "https://record.example/land",
  status: "paused",
  traffic_source_id: "src_adcash",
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

async function mockApi(page: Page) {
  await page.route("**/api/**", async (route) => {
    const apiPath = new URL(route.request().url()).pathname;
    const json = (body: unknown) => route.fulfill({ json: body });
    if (apiPath === "/api/auth/me") return json({ user });
    if (apiPath === "/api/auth/accounts") {
      return json({ accounts: [{ account_id: user.id, email: user.email, role: "owner" }] });
    }
    if (apiPath === "/api/billing") return json({ enabled: false, reportsAllowed: true });
    if (apiPath === "/api/onboarding") {
      return json({
        accountId: user.id,
        campaignId: null,
        steps: { verify: true, campaign: true, click: true, conversion: true },
        nextStep: null,
        complete: true,
        dismissed: false,
        emailTips: false,
      });
    }
    if (apiPath === "/api/notifications") return json({ unread: 0, items: [] });
    if (apiPath === "/api/programs") return json({ programs: [program] });
    if (apiPath === `/api/programs/${program.id}`) return json({ program });
    if (apiPath === `/api/programs/${program.id}/paused-hits`) {
      return json({ paused_hits: { program_id: program.id, hits_7d: 1, hits_today: 1 } });
    }
    if (apiPath === "/api/programs/paused-hits") {
      return json({ paused_hits: [{ program_id: program.id, hits_7d: 1, hits_today: 1 }] });
    }
    if (apiPath === "/api/programs/unlinked-spend") return json({ suggestions: [] });
    if (apiPath === `/api/programs/${program.id}/stats`) {
      return json({
        totals: { clicks: 42, revenue_cents: 0, cost_cents: 1200, profit_cents: -1200 },
        affiliates: [],
      });
    }
    if (apiPath === `/api/programs/${program.id}/tracking`) {
      return json({
        campaign_url: `https://capve.app/c/${program.campaign_key}`,
        affiliates: [],
        creatives: [],
      });
    }
    if (apiPath === `/api/programs/${program.id}/paths`) return json({ paths: [], rotation: null, rules: [] });
    if (apiPath === `/api/campaigns/${program.id}/source-link`) {
      return json({
        traffic_source_id: "src_adcash",
        tokens: [],
        template: "adcash",
      });
    }
    if (apiPath.startsWith("/api/reports/")) {
      return json({ campaigns: [], rows: [], totals: {} });
    }
    if (apiPath === "/api/entities/traffic-sources") {
      return json({
        traffic_sources: [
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
        ],
      });
    }
    if (apiPath === "/api/entities/groups") return json({ groups: [] });
    if (apiPath === "/api/entities/brands") return json({ timezone: "UTC", brands: [] });
    if (apiPath === "/api/entities/offers") return json({ offers: [] });
    if (apiPath === "/api/platforms") return json({ providers: [] });
    if (apiPath === "/api/postbacks") return json({ postbacks: [] });
    return route.fulfill({ status: 404, json: { error: apiPath } });
  });
}

async function shot(page: Page, name: string) {
  await mkdir(dir!, { recursive: true });
  await page.screenshot({
    path: path.join(dir!, `${name}.png`),
    fullPage: false,
  });
}

test.describe("paused campaign screenshots", () => {
  for (const viewport of viewports) {
    test(`${mode} ${viewport.name}`, async ({ page }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await mockApi(page);
      await page.goto(`/app/campaigns/${program.id}`);
      await expect(page.getByRole("heading", { level: 1 })).toContainText(program.name);
      if (mode === "before") {
        await expect(page.getByText(/Paused is an organisational label only/)).toBeVisible();
      } else {
        await expect(page.getByText(/Paused in Capve but still receiving traffic \(1 visit in the last 7 days\)/)).toBeVisible();
        await expect(page.getByText(/Traffic is still tracked/)).toBeVisible();
        await expect(page.getByText(/Links return 404 until resumed/)).toHaveCount(0);
      }
      await shot(page, `${mode}-${viewport.name}`);
    });
  }
});
