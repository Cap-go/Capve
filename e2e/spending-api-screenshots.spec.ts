import { expect, test, type Page } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import path from "node:path";

const dir = process.env.SPENDING_API_SCREENSHOT_DIR;
const mode = process.env.SPENDING_API_SCREENSHOT_MODE ?? "after";

test.skip(!dir, "Set SPENDING_API_SCREENSHOT_DIR to capture Spending API before/after screenshots");

const viewports = [
  { name: "1280", width: 1280, height: 1100 },
  { name: "820", width: 820, height: 1200 },
  { name: "390", width: 390, height: 1400 },
] as const;

const user = {
  id: "usr_spend_shot",
  email: "spend@example.com",
  account_id: "usr_spend_shot",
  account_email: "spend@example.com",
  role: "owner",
  email_verified: true,
};

const source = {
  id: "src_adcash",
  user_id: user.id,
  name: "Adcash",
  cost_type: "cpc",
  default_cost_cents: 0,
  postback_percent: 100,
  currency: "EUR",
  created_at: Date.now(),
};

const program = {
  id: "prg_and",
  name: "PE_AND Capve",
};

const externalIds = [
  "459725070",
  "459725976",
  "421008420",
  "421009020",
  "421007220",
  "459685536",
  "442137420",
  "442139220",
] as const;

const warnIds = [...externalIds, "459729072"].join(", ");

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
    if (apiPath === "/api/notifications") {
      return route.fulfill({ json: { unread: 0, items: [] } });
    }
    if (apiPath === "/api/programs") {
      return route.fulfill({ json: { programs: [] } });
    }
    if (apiPath === "/api/platforms") {
      return route.fulfill({ json: { providers: [] } });
    }
    if (apiPath.match(/^\/api\/platforms\/sources\/[^/]+$/)) {
      return route.fulfill({
        json: {
          settings: {
            provider: null,
            enabled: false,
            allow_writes: false,
            revision: 1,
            has_credential: false,
          },
        },
      });
    }
    if (apiPath.match(/^\/api\/platforms\/sources\/[^/]+\/operations$/)) {
      return route.fulfill({ json: { operations: [] } });
    }
    if (apiPath === "/api/entities/traffic-sources") {
      return route.fulfill({ json: { traffic_sources: [source] } });
    }
    if (apiPath === "/api/postbacks") {
      return route.fulfill({ json: { postbacks: [] } });
    }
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
              key_help: "Paste the Reporting API token from Adcash.",
              docs_url: "https://support.adcash.com/",
            },
            {
              id: "propellerads",
              name: "PropellerAds",
              key_label: "API token",
              key_help: "Paste the PropellerAds API token.",
              docs_url: "https://ssp-api.propellerads.com/v5/docs",
            },
          ],
        },
      });
    }
    if (apiPath === "/api/sources/campaign-counts") {
      return route.fulfill({ json: { counts: { [source.id]: 1 } } });
    }
    if (apiPath === `/api/sources/${source.id}/settings`) {
      return route.fulfill({
        json: {
          settings: {
            traffic_source_id: source.id,
            template: "adcash",
            tokens: [
              { param: "zoneid", kind: "zone", name: "Zone", slot: "sub1" },
              { param: "campaignid", kind: "campaign", name: "Campaign", slot: "sub2" },
            ],
            api_provider: "adcash",
            has_api_key: true,
            has_status_api_key: true,
            last_sync_at: Date.parse("2026-12-06T17:17:00Z"),
            last_sync_error:
              mode === "before"
                ? `No Capve campaign is linked to external campaign ID(s): ${warnIds}. Link them on this traffic source so Spend can import.`
                : null,
          },
        },
      });
    }
    if (apiPath === `/api/sources/${source.id}/campaigns`) {
      return route.fulfill({ json: { campaigns: [program] } });
    }
    if (apiPath === `/api/sources/${source.id}/campaign-mappings`) {
      return route.fulfill({ json: { mappings: [] } });
    }
    if (apiPath === `/api/sources/${source.id}/mapping-suggestions`) {
      if (mode === "before") {
        return route.fulfill({ json: { suggestions: [] } });
      }
      return route.fulfill({
        json: {
          suggestions: [
            {
              id: "mapsug_capve",
              traffic_source_id: source.id,
              external_campaign_id: "459729072",
              suggested_program_id: program.id,
              match_kind: "landing_url",
              match_detail: "https://capve.app/c/pe_and",
              external_name: "PE_AND",
              spend_cents: 4200,
              ignored: 0,
              updated_at: Date.now(),
            },
            {
              id: "mapsug_unread",
              traffic_source_id: source.id,
              external_campaign_id: "459729099",
              suggested_program_id: null,
              match_kind: "unread",
              match_detail:
                "Couldn't read this campaign's landing URL from the advertising platform, so Capve can't tell which campaign it belongs to. Link it manually below if it's yours.",
              external_name: null,
              spend_cents: 920,
              ignored: 0,
              updated_at: Date.now(),
            },
            ...externalIds.map((id, index) => ({
              id: `mapsug_${id}`,
              traffic_source_id: source.id,
              external_campaign_id: id,
              suggested_program_id: null,
              match_kind: "external",
              match_detail: "Creatives do not point at Capve tracking links",
              external_name: `Campaign ${id}`,
              spend_cents: 100 + index,
              ignored: 0,
              updated_at: Date.now(),
            })),
          ],
        },
      });
    }
    return route.fulfill({ status: 404, json: { error: `unmocked ${method} ${apiPath}` } });
  });
}

async function spendCard(page: Page) {
  // Avoid the URL-parameters card, which mentions "Spending API" in help text.
  return page.locator(".card").filter({ hasText: "Spending API optional" });
}

async function shot(page: Page, name: string) {
  await mkdir(dir!, { recursive: true });
  const card = await spendCard(page);
  await card.scrollIntoViewIfNeeded();
  await card.screenshot({ path: path.join(dir!, `${name}.png`) });
}

test.describe("Spending API screenshots", () => {
  for (const viewport of viewports) {
    test(`${mode} ${viewport.name}`, async ({ page }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await mockApi(page);
      await page.goto("/app/traffic-sources");
      await expect(page.getByRole("heading", { level: 1, name: "Traffic sources" })).toBeVisible();
      await page.locator(`tr[data-source-id="${source.id}"]`).click();
      const card = await spendCard(page);
      await expect(card).toBeVisible();
      await expect(card.getByText(/Last sync/)).toBeVisible({ timeout: 10_000 });
      if (mode === "before") {
        await expect(card.getByText(/No Capve campaign is linked to external campaign ID\(s\): 459725070/)).toBeVisible();
        await expect(card.getByText("Other campaigns on this account")).toHaveCount(0);
      } else {
        await expect(card.getByText(/Last sync .* — ok/)).toBeVisible();
        await expect(card.getByText("Suggested links")).toBeVisible();
        await expect(card.locator(".campaign-alert-banner .mono", { hasText: "459729072" })).toBeVisible();
        await expect(
          card.getByText(/Couldn't read this campaign's landing URL from the advertising platform/i),
        ).toBeVisible();
        await expect(card.getByText(/Unread Adcash campaign|landing URLs unread/i)).toHaveCount(0);
        const matchedRow = card.locator("li").filter({ hasText: "459729072" });
        await expect(matchedRow.locator(".suggestion-actions")).toBeVisible();
        const other = card.locator("details").filter({
          hasText: /Other campaigns on this account \(not tracked by Capve\)/,
        });
        await expect(other).toBeVisible();
        // Collapsed by default — content stays in the DOM but is not visible.
        await expect(other).not.toHaveAttribute("open");
        await expect(other.locator(".mono", { hasText: "459725070" })).toBeHidden();
        await expect(card.getByText(/No Capve campaign is linked to external campaign ID\(s\): 459725070/)).toHaveCount(0);
      }
      await shot(page, `spend-${mode}-${viewport.name}`);
    });
  }

  test(`${mode} other-expanded-1280`, async ({ page }) => {
    test.skip(mode !== "after", "Expanded Other campaigns shot is after-only");
    await page.setViewportSize({ width: 1280, height: 900 });
    await mockApi(page);
    await page.goto("/app/traffic-sources");
    await expect(page.getByRole("heading", { level: 1, name: "Traffic sources" })).toBeVisible();
    await page.locator(`tr[data-source-id="${source.id}"]`).click();
    const card = await spendCard(page);
    const other = card.locator("details").filter({
      hasText: /Other campaigns on this account \(not tracked by Capve\)/,
    });
    await expect(other).toBeVisible();
    await other.locator("summary").click();
    await expect(other).toHaveAttribute("open");
    await expect(card.locator("details .mono", { hasText: "459725070" })).toBeVisible();
    await shot(page, "spend-after-other-expanded-1280");
  });
});
