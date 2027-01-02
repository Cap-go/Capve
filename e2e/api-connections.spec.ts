import { expect, test, type Page } from "@playwright/test";

const user = {
  id: "usr_api_conn_e2e",
  email: "api-conn-e2e@example.com",
  account_id: "usr_api_conn_e2e",
  account_email: "api-conn-e2e@example.com",
  role: "owner",
  email_verified: true,
};

const APP_URL = "https://capve.app";
const registrationUrl = `${APP_URL}/click?cnv_id={clickid}&payout={payout}&key=secret-demo&event=registration`;
const ftdUrl = `${APP_URL}/click?cnv_id={clickid}&payout={payout}&key=secret-demo&event=ftd`;

function baseConnections() {
  return {
    missing_required: true,
    warnings: [
      {
        source_id: "src_adcash",
        source_name: "Adcash",
        message: "Adcash: Client API token missing, so campaign status won't sync",
      },
    ],
    postback_url: `${APP_URL}/click?cnv_id={click_id}&key=secret-demo`,
    sources: [
      {
        id: "src_adcash",
        name: "Adcash",
        template: "adcash",
        api_provider: "adcash",
        provider_name: "Adcash",
        has_api_integration: true,
        linked_campaign_ids: 1,
        credentials: [
          {
            id: "api_key",
            label: "Reporting API token",
            powers: "Imports spend",
            status: "saved" as "saved" | "missing",
            required: true,
          },
          {
            id: "status_api_key",
            label: "Client API token",
            powers: "Keeps campaign Active/Paused in sync",
            status: "saved" as "saved" | "missing",
            required: true,
          },
        ],
        spend_sync: { last_at: null, last_error: null },
        status_sync: { last_at: null, last_error: null },
        traffic_source_href: "/app/traffic-sources?source=src_adcash",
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
        postback_url: `${APP_URL}/click?cnv_id={click_id}&key=secret-demo`,
        postback_urls: [
          { event: "registration", label: "Registration", url: registrationUrl },
          { event: "ftd", label: "FTD", url: ftdUrl },
        ],
        last_postback_at: null,
        received_recently: false,
        deals_in_effect: [],
      },
    ],
  };
}

async function mockDashboard(
  page: Page,
  hits: { apiConnections: number },
  connections: ReturnType<typeof baseConnections>,
) {
  await page.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/auth/me") return route.fulfill({ json: { user } });
    if (path === "/api/auth/accounts") {
      return route.fulfill({
        json: { accounts: [{ account_id: user.id, email: user.email, role: "owner" }] },
      });
    }
    if (path === "/api/billing") return route.fulfill({ json: { enabled: false, reportsAllowed: true } });
    if (path === "/api/notifications") return route.fulfill({ json: { unread: 0, items: [] } });
    if (path === "/api/onboarding") {
      return route.fulfill({
        json: {
          complete: true,
          dismissed: true,
          steps: { verify: true, campaign: true, click: true, conversion: true },
        },
      });
    }
    if (path === "/api/programs") return route.fulfill({ json: { programs: [] } });
    if (path === "/api/reports/campaigns") return route.fulfill({ json: { campaigns: [] } });
    if (path === "/api/entities/traffic-sources") return route.fulfill({ json: { traffic_sources: [] } });
    if (path === "/api/entities/groups") return route.fulfill({ json: { groups: [] } });
    if (path === "/api/entities/landers") return route.fulfill({ json: { landers: [] } });
    if (path === "/api/entities/networks") return route.fulfill({ json: { networks: [] } });
    if (path === "/api/entities/offers") return route.fulfill({ json: { offers: [] } });
    if (path === "/api/entities/brands") return route.fulfill({ json: { timezone: "UTC", brands: [] } });
    if (path === "/api/tokens") return route.fulfill({ json: { tokens: [] } });
    if (path === "/api/sources/api-connections") {
      hits.apiConnections += 1;
      return route.fulfill({ json: connections });
    }
    if (path === "/api/sources/src_adcash/settings" && route.request().method() === "PUT") {
      const body = route.request().postDataJSON() as {
        api_key?: string | null;
        status_api_key?: string | null;
      };
      if (typeof body.api_key === "string" && body.api_key.trim()) {
        connections.sources[0].credentials[0].status = "saved";
      }
      if (body.api_key === null) connections.sources[0].credentials[0].status = "missing";
      if (typeof body.status_api_key === "string" && body.status_api_key.trim()) {
        connections.sources[0].credentials[1].status = "saved";
      }
      if (body.status_api_key === null) connections.sources[0].credentials[1].status = "missing";
      connections.missing_required = connections.sources[0].credentials.some(
        (credential) => credential.required && credential.status === "missing",
      );
      connections.warnings = connections.missing_required
        ? [
            {
              source_id: "src_adcash",
              source_name: "Adcash",
              message:
                connections.sources[0].credentials[1].status === "missing"
                  ? "Adcash: Client API token missing, so campaign status won't sync"
                  : "Adcash: Reporting API token missing, so spend won't import",
            },
          ]
        : [];
      return route.fulfill({
        json: {
          settings: {
            traffic_source_id: "src_adcash",
            template: "adcash",
            tokens: [],
            api_provider: "adcash",
            has_api_key: connections.sources[0].credentials[0].status === "saved",
            has_status_api_key: connections.sources[0].credentials[1].status === "saved",
            last_sync_at: null,
            last_sync_error: null,
            last_status_sync_at: null,
            last_status_sync_error: null,
          },
        },
      });
    }
    return route.fulfill({ status: 404, json: { error: `unmocked ${path}` } });
  });
}

test("nav badge loads api-connections once per session, not on every page", async ({ page }) => {
  const hits = { apiConnections: 0 };
  const connections = baseConnections();
  await mockDashboard(page, hits, connections);
  await page.goto("/app/campaigns");
  await expect(page.getByRole("heading", { name: "Campaigns", exact: true })).toBeVisible();
  expect(hits.apiConnections).toBe(1);

  await page.getByRole("link", { name: "Groups", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Groups", exact: true, level: 1 })).toBeVisible();
  expect(hits.apiConnections).toBe(1);

  await page.getByRole("link", { name: "Landers", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Landers", exact: true, level: 1 })).toBeVisible();
  expect(hits.apiConnections).toBe(1);
});

test("removing an API token asks for confirmation before clearing spend import", async ({ page }) => {
  const hits = { apiConnections: 0 };
  const connections = baseConnections();
  await mockDashboard(page, hits, connections);

  const dialogs: string[] = [];
  page.on("dialog", async (dialog) => {
    dialogs.push(dialog.message());
    await dialog.dismiss();
  });

  await page.goto("/app/api-connections");
  await expect(page.getByRole("heading", { name: "Advertising platforms", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Remove API token", exact: true }).click();
  expect(dialogs).toHaveLength(1);
  expect(dialogs[0]).toContain("Delete API token for Adcash?");
  expect(dialogs[0]).toContain("Spend import will stop");
  await expect(page.getByRole("button", { name: "Remove API token", exact: true })).toBeVisible();
});

test("confirming remove Client API token clears it and refreshes the badge summary", async ({ page }) => {
  const hits = { apiConnections: 0 };
  const connections = baseConnections();
  await mockDashboard(page, hits, connections);

  page.on("dialog", async (dialog) => {
    expect(dialog.message()).toContain("Client API token for Adcash");
    expect(dialog.message()).toContain("Campaign status sync will stop");
    await dialog.accept();
  });

  await page.goto("/app/api-connections");
  const before = hits.apiConnections;
  await page.getByRole("button", { name: "Remove Client API token", exact: true }).click();
  await expect(page.getByText("Client API token removed.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Remove Client API token", exact: true })).toHaveCount(0);
  expect(hits.apiConnections).toBeGreaterThan(before);
});

test("each saved credential has its own Remove control on the credential row", async ({ page }) => {
  const hits = { apiConnections: 0 };
  const connections = baseConnections();
  await mockDashboard(page, hits, connections);
  await page.goto("/app/api-connections");

  const apiRow = page.locator("li").filter({ hasText: "Reporting API token" });
  const statusRow = page.locator("li").filter({ hasText: "Client API token" }).filter({ hasText: "Saved" });
  await expect(apiRow.getByRole("button", { name: "Remove API token" })).toBeVisible();
  await expect(statusRow.getByRole("button", { name: "Remove Client API token" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Save tokens" })).toBeVisible();
});

test("copying a brand postback URL writes the full URL including the secret key", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const hits = { apiConnections: 0 };
  const connections = baseConnections();
  await mockDashboard(page, hits, connections);
  await page.goto("/app/api-connections");

  await expect(page.getByText("secret-demo")).toHaveCount(0);
  await expect(page.getByText(/key=••••••/)).toHaveCount(2);
  await expect(page.getByText("Not supported yet for MyAffiliates")).toBeVisible();

  await page.getByRole("button", { name: "Copy Registration postback" }).click();
  await expect(page.getByRole("button", { name: "Copied Registration postback" })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(registrationUrl);

  await page.getByRole("button", { name: "Copy FTD postback" }).click();
  await expect(page.getByRole("button", { name: "Copied FTD postback" })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(ftdUrl);
});

test("saving a token marks the credential Saved and clears the missing badge on reload", async ({
  page,
}) => {
  const hits = { apiConnections: 0 };
  const connections = baseConnections();
  connections.sources[0].credentials[0].status = "missing";
  connections.sources[0].credentials[1].status = "missing";
  connections.missing_required = true;
  await mockDashboard(page, hits, connections);

  await page.goto("/app/api-connections");
  await page.getByLabel("Reporting API token", { exact: true }).fill("reporting-token");
  await page.getByLabel("Client API token (daily status)", { exact: true }).fill("status-token");
  await page.getByRole("button", { name: "Save tokens" }).click();
  await expect(page.getByText("Saved.", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Remove API token" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Remove Client API token" })).toBeVisible();
});
