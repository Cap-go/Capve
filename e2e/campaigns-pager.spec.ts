import { expect, test, type Page } from "@playwright/test";

const user = {
  id: "usr_pager_e2e",
  email: "pager@example.com",
  account_id: "usr_pager_e2e",
  account_email: "pager@example.com",
  role: "owner",
  email_verified: true,
};

function makeCampaigns(count: number) {
  const baseMs = 1_765_700_000_000;
  return Array.from({ length: count }, (_, idx) => {
    const n = idx + 1;
    const program = {
      id: `prg_${String(n).padStart(3, "0")}`,
      user_id: user.id,
      name: `Campaign ${String(n).padStart(2, "0")}`,
      slug: `campaign_${n}`,
      api_key: `key_${n}`,
      campaign_key: `cmp_${String(n).padStart(3, "0")}`,
      destination_url: `https://offer.example/${n}?cid={click_id}`,
      status: idx % 5 === 4 ? "paused" : "active",
      traffic_source_id: "src_1",
      group_id: null,
      offer_id: null,
      offer_locked: 0,
      brand_id: null,
      brand_locked: 0,
      brand_name: null,
      tags: null,
      lenient_postbacks: 1,
      created_at: baseMs - idx * 60_000,
    };
    const report = {
      ...program,
      traffic_source_name: "Adcash",
      group_name: null,
      cost_type: "cpc",
      default_cost_cents: 2,
      metrics: {
        clicks: 500 + n,
        unique_clicks: 450 + n,
        bot_clicks: 0,
        lp_clicks: 0,
        leads: 5,
        revenue_cents: 12500,
        cost_cents: 1000,
        profit_cents: 11500,
        roi: 1150,
        epc_cents: 25,
        cpc_cents: 2,
        lp_ctr: 0,
        cr: 1,
      },
      events: { registration: 10, ftd: 5 },
      event_metrics: {},
      currency: "EUR",
      revenue_by_currency: { EUR: 12500 },
      cost_by_currency: { EUR: 1000 },
      profit_by_currency: { EUR: 11500 },
      cost_currency: "EUR",
      imported_spend_cents: 1000,
      spend_eur_cents: 1000,
      spend_usd_cents: 1100,
      spend_native: "EUR",
      spend_rates: [],
      impressions: null,
      cost_source: "daily_stats",
      revenue_hint: null,
      revenue_brand_name: null,
    };
    return { program, report };
  });
}

async function mockCommonApi(page: Page, rows: ReturnType<typeof makeCampaigns>) {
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
      return route.fulfill({
        json: { complete: true, dismissed: true, steps: { verify: true, campaign: true, click: true, conversion: true } },
      });
    }
    if (apiPath === "/api/programs") {
      return route.fulfill({ json: { programs: rows.map((r) => r.program) } });
    }
    if (apiPath === "/api/programs/paused-hits") {
      return route.fulfill({ json: { paused_hits: [] } });
    }
    if (apiPath === "/api/programs/unlinked-spend") {
      return route.fulfill({ json: { suggestions: [] } });
    }
    if (apiPath.startsWith("/api/reports/campaigns/") && apiPath.endsWith("/trends")) {
      return route.fulfill({ json: { trends: [], cost_currency: "EUR", revenue_currency: "EUR" } });
    }
    if (apiPath === "/api/reports/campaigns") {
      return route.fulfill({ json: { campaigns: rows.map((r) => r.report) } });
    }
    if (apiPath === "/api/reports/grouped") {
      return route.fulfill({ json: { by: "country", rows: [] } });
    }
    if (apiPath === "/api/reports/drilldown") {
      return route.fulfill({ json: { by: ["sub1", "country"], timezone: "UTC", rows: [] } });
    }
    if (apiPath.endsWith("/source-link")) {
      return route.fulfill({
        json: {
          traffic_source_id: "src_1",
          campaign_url: null,
          tracking_url: null,
          tokens: [],
          labels: {},
        },
      });
    }
    if (apiPath === "/api/entities/traffic-sources") {
      return route.fulfill({
        json: {
          traffic_sources: [
            { id: "src_1", user_id: user.id, name: "Adcash", cost_type: "cpc", default_cost_cents: 2, postback_percent: 100, currency: "EUR", created_at: 1_765_000_000_000 },
          ],
        },
      });
    }
    if (apiPath === "/api/entities/groups") return route.fulfill({ json: { groups: [] } });
    if (apiPath === "/api/entities/brands") return route.fulfill({ json: { timezone: "UTC", brands: [] } });
    return route.fulfill({ status: 404, json: { error: `unmocked ${apiPath}` } });
  });
}

function boxesOverlap(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number },
) {
  return (
    a.x < b.x + b.width &&
    a.x + a.width > b.x &&
    a.y < b.y + b.height &&
    a.y + a.height > b.y
  );
}

test.describe("campaigns pagination & reports parallel load", () => {
  test("paginates 60 campaigns, persists rows-per-page, and clears Ask Capve button", async ({ page }) => {
    const rows = makeCampaigns(60);
    await mockCommonApi(page, rows);
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto("/app/campaigns");

    const bottomPager = page.getByRole("navigation", { name: "Campaigns pagination", exact: true });
    const topPager = page.getByRole("navigation", { name: "Campaigns pagination (top)" });

    await expect(bottomPager).toContainText("Showing 1–25 of 60");
    await expect(bottomPager).toContainText("Page 1 of 3");
    await expect(topPager).toContainText("1 / 3");
    await expect(page.getByLabel("Rows per page")).toHaveValue("25");

    await page.getByLabel("Rows per page").selectOption("50");
    await expect(bottomPager).toContainText("Showing 1–50 of 60");
    await expect(bottomPager).toContainText("Page 1 of 2");
    await expect(topPager).toContainText("1 / 2");

    await bottomPager.getByRole("button", { name: "Next" }).click();
    await expect(bottomPager).toContainText("Showing 51–60 of 60");
    await expect(bottomPager).toContainText("Page 2 of 2");
    await expect(bottomPager.getByRole("button", { name: "Next" })).toBeDisabled();

    await topPager.getByRole("button", { name: "Previous" }).click();
    await expect(bottomPager).toContainText("Showing 1–50 of 60");

    await page.reload();
    await expect(page.getByLabel("Rows per page")).toHaveValue("50");
    await expect(bottomPager).toContainText("Showing 1–50 of 60");

    for (const vp of [
      { width: 1280, height: 900 },
      { width: 820, height: 1024 },
      { width: 390, height: 844 },
    ]) {
      await page.setViewportSize(vp);
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      const nextBox = await bottomPager.getByRole("button", { name: "Next" }).boundingBox();
      const askBox = await page.locator(".assistant-launcher").boundingBox();
      expect(nextBox).not.toBeNull();
      expect(askBox).not.toBeNull();
      expect(boxesOverlap(nextBox!, askBox!)).toBe(false);
    }
  });

  test("shows bottom pager on 24 campaigns with disabled controls", async ({ page }) => {
    const rows = makeCampaigns(24);
    await mockCommonApi(page, rows);
    await page.goto("/app/campaigns");

    const bottomPager = page.getByRole("navigation", { name: "Campaigns pagination", exact: true });
    await expect(bottomPager).toBeVisible();
    await expect(bottomPager).toContainText("Showing 1–24 of 24");
    await expect(bottomPager).toContainText("Page 1 of 1");
    await expect(bottomPager.getByRole("button", { name: "Previous" })).toBeDisabled();
    await expect(bottomPager.getByRole("button", { name: "Next" })).toBeDisabled();
    await expect(page.getByRole("navigation", { name: "Campaigns pagination (top)" })).toBeHidden();
  });

  test("starts trends & grouped in parallel while deferring drilldown until campaigns report finishes, then serves drilldown from SWR cache", async ({ page }) => {
    const rows = makeCampaigns(3);
    await mockCommonApi(page, rows);

    let releaseCampaignsReport!: () => void;
    const campaignsReportGate = new Promise<void>((resolve) => {
      releaseCampaignsReport = resolve;
    });

    const requested = new Set<string>();
    let drilldownRequests = 0;

    await page.route("**/api/reports/**", async (route) => {
      const url = new URL(route.request().url());
      const apiPath = url.pathname;
      requested.add(apiPath);
      if (apiPath === "/api/reports/campaigns") {
        await campaignsReportGate;
        return route.fulfill({ json: { campaigns: rows.map((r) => r.report) } });
      }
      if (apiPath.endsWith("/trends")) {
        return route.fulfill({ json: { trends: [], cost_currency: "EUR", revenue_currency: "EUR" } });
      }
      if (apiPath === "/api/reports/grouped") {
        return route.fulfill({ json: { by: "country", rows: [] } });
      }
      if (apiPath === "/api/reports/drilldown") {
        drilldownRequests += 1;
        return route.fulfill({
          json: {
            by: ["sub1", "country"],
            timezone: "UTC",
            rows: [
              {
                key: "zone_a",
                label: "zone_a",
                dimension: "sub1",
                path: ["zone_a"],
                unique_clicks: 10,
                bot_clicks: 0,
                metrics: rows[0]!.report.metrics,
                events: { ftd: 1 },
                event_metrics: {},
                currency: "EUR",
                revenue_by_currency: { EUR: 2500 },
                cost_currency: "EUR",
                cost_by_currency: { EUR: 100 },
                profit_by_currency: { EUR: 2400 },
                children: [],
              },
            ],
          },
        });
      }
      return route.fallback();
    });

    await page.goto("/app/reports");

    // Grouped and trends start immediately BEFORE /api/reports/campaigns completes, while
    // below-the-fold drilldown stays deferred until /api/reports/campaigns settles (#125 stagger).
    await expect.poll(() => requested.has("/api/reports/grouped")).toBe(true);
    await expect.poll(() => [...requested].some((p) => p.endsWith("/trends"))).toBe(true);
    expect(drilldownRequests).toBe(0);

    releaseCampaignsReport();
    await expect(page.getByRole("button", { name: /Campaign 01/ })).toBeVisible();
    await expect.poll(() => requested.has("/api/reports/drilldown")).toBe(true);
    await expect(page.getByText("zone_a")).toBeVisible();
    expect(drilldownRequests).toBe(1);

    // Navigating away and back uses the client SWR cache without re-fetching drilldown.
    await page.getByRole("link", { name: "Campaigns" }).click();
    await expect(page.getByRole("navigation", { name: "Campaigns pagination", exact: true })).toBeVisible();
    await page.getByRole("link", { name: "Reports" }).click();
    await expect(page.getByText("zone_a")).toBeVisible();
    expect(drilldownRequests).toBe(1);
  });
});
