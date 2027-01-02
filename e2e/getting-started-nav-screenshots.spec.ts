import { expect, test, type Page } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import path from "node:path";

const dir = process.env.GETTING_STARTED_NAV_DIR;
const prefix = process.env.GETTING_STARTED_NAV_PREFIX ?? "shot";
const mode = process.env.GETTING_STARTED_NAV_MODE === "settled" ? "settled" : "new";

test.skip(!dir, "Set GETTING_STARTED_NAV_DIR to capture Getting started nav before/after screenshots");

const user = {
  id: "usr_gs_nav",
  email: "gs-nav@example.com",
  account_id: "usr_gs_nav",
  account_email: "gs-nav@example.com",
  role: "owner",
  email_verified: true,
};

const onboarding =
  mode === "settled"
    ? {
        accountId: user.id,
        campaignId: "prg_gs",
        steps: { verify: true, campaign: true, click: true, conversion: true },
        nextStep: null,
        complete: true,
        dismissed: false,
        emailTips: false,
      }
    : {
        accountId: user.id,
        campaignId: null,
        steps: { verify: true, campaign: false, click: false, conversion: false },
        nextStep: "campaign",
        complete: false,
        dismissed: false,
        emailTips: false,
      };

async function mockDashboardApi(page: Page) {
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    const apiPath = url.pathname;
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
    if (apiPath === "/api/onboarding") return route.fulfill({ json: onboarding });
    if (apiPath === "/api/programs") return route.fulfill({ json: { programs: [] } });
    if (apiPath.startsWith("/api/entities/")) {
      return route.fulfill({ json: { traffic_sources: [], networks: [], landers: [], groups: [] } });
    }
    if (apiPath === "/api/reports/campaigns") return route.fulfill({ json: { campaigns: [] } });
    return route.fulfill({ status: 404, json: { error: "not mocked" } });
  });
}

test(`capture ${mode} account sidebar`, async ({ page }) => {
  test.setTimeout(60_000);
  await mkdir(dir!, { recursive: true });
  await mockDashboardApi(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(mode === "settled" ? "/app/campaigns" : "/app/getting-started");
  await expect(page.getByRole("navigation", { name: "Dashboard sections" })).toBeVisible();
  if (mode === "new") {
    await expect(page.getByRole("navigation", { name: "Dashboard sections" }).getByText("Getting started")).toBeVisible();
  }
  // Wait for onboarding fetch to settle nav filtering on this branch.
  await page.waitForTimeout(500);
  const sidebar = page.locator(".app-sidebar");
  await expect(sidebar).toBeVisible();
  await sidebar.screenshot({ path: path.join(dir!, `${prefix}-${mode}-1280.png`) });
});
