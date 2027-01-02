import { expect, test } from "@playwright/test";

const user = {
  id: "usr_split_test", email: "split@example.com", account_id: "usr_split_test",
  account_email: "split@example.com", role: "owner", email_verified: true,
};

const fixtures: Record<string, unknown> = {
  "/api/auth/me": { user },
  "/api/auth/accounts": { accounts: [{ account_id: user.id, email: user.email, role: "owner" }] },
  "/api/billing": { enabled: false, reportsAllowed: true },
  "/api/onboarding": {
    accountId: user.id,
    campaignId: null,
    steps: { verify: true, campaign: true, click: true, conversion: true },
    nextStep: null,
    complete: true,
    dismissed: false,
    emailTips: false,
  },
  "/api/programs": { programs: [] },
  "/api/programs/paused-hits": { paused_hits: [] },
  "/api/programs/unlinked-spend": { suggestions: [] },
  "/api/entities/traffic-sources": { traffic_sources: [] },
  "/api/entities/groups": { groups: [] },
  "/api/entities/brands": { timezone: "UTC", brands: [] },
  "/api/reports/campaigns": { campaigns: [] },
  "/api/notifications": { unread: 0, items: [] },
  "/api/sources/api-connections": {
    missing_required: false,
    warnings: [],
    sources: [],
    brands: [],
    postback_url: "",
  },
};

const isSplitChunk = (url: string) => /\/assets\/(AssistantChat|Dashboard)-[^/]+\.js$/.test(url);

test("public pages do not download the dashboard or assistant chunks", async ({ page }) => {
  const chunks: string[] = [];
  page.on("request", (request) => { if (isSplitChunk(request.url())) chunks.push(request.url()); });
  await page.route("**/api/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    return route.fulfill({ json: path in fixtures ? fixtures[path] : {} });
  });

  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await page.waitForLoadState("networkidle");
  expect(chunks).toEqual([]);

  // The split chunks still load where they are used.
  await page.goto("/app/campaigns");
  await expect(page.getByRole("heading", { name: "Campaigns", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Ask Capve", exact: true })).toBeVisible();
  expect(chunks.some((url) => url.includes("/AssistantChat-"))).toBe(true);
  expect(chunks.some((url) => url.includes("/Dashboard-"))).toBe(true);
});
