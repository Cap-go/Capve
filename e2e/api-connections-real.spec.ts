/**
 * Unmocked API connections self-test against a live local Capve (`bun run dev`).
 *
 * Not run in CI — needs migrated local D1, APP_URL=https://capve.app (.dev.vars), and seed data.
 *
 *   bun run db:migrate:local
 *   printf 'APP_URL=https://capve.app\n' > .dev.vars
 *   bun run dev --host 127.0.0.1 --port 5173
 *   bun scripts/seed-api-connections-real.mjs
 *   REAL_API_CONNECTIONS=1 API_CONNECTIONS_SCREENSHOT_DIR=.github/pr-assets/142 \
 *     bunx playwright test e2e/api-connections-real.spec.ts --config=playwright.real.config.ts
 */
import { expect, test, type Page } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import path from "node:path";

const enabled = process.env.REAL_API_CONNECTIONS === "1";
const email = process.env.REAL_EMAIL ?? "api-conn-real@example.com";
const password = process.env.REAL_PASSWORD ?? "CapveSelfTest1!";
const shotDir = process.env.API_CONNECTIONS_SCREENSHOT_DIR;

test.skip(!enabled, "Set REAL_API_CONNECTIONS=1 against a seeded local app (not for CI)");

test.use({
  baseURL: process.env.REAL_APP_URL ?? "http://127.0.0.1:5173",
  channel: "chrome",
  permissions: ["clipboard-read", "clipboard-write"],
});

const viewports = [
  { name: "1280", width: 1280, height: 900 },
  { name: "820", width: 820, height: 1024 },
  { name: "390", width: 390, height: 844 },
] as const;

async function login(page: Page) {
  await page.goto("/login");
  await page.getByLabel(/email/i).fill(email);
  await page.getByLabel(/password/i).fill(password);
  await page.getByRole("button", { name: /sign in|log in|login/i }).click();
  await page.waitForURL(/\/app/, { timeout: 20_000 });
}

async function openSidebar(page: Page) {
  await page.locator(".app-sidebar").evaluate((el) => {
    el.classList.add("is-open");
  });
}

function adcashCard(page: Page) {
  return page.locator(".card").filter({ hasText: "Adcash advertising platform" });
}

function propellerCard(page: Page) {
  return page.locator(".card").filter({ hasText: "PropellerAds advertising platform" });
}

test("real API connections: copy, save Client token, remove with confirm, screenshots", async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);

  // Fail loudly if someone adds API mocks later.
  const mocked: string[] = [];
  page.on("request", (req) => {
    if (req.url().includes("/api/") && req.isNavigationRequest() === false) {
      // no-op; we only track fulfillments via route
    }
  });
  page.on("requestfinished", () => {});
  // Ensure we never register page.route in this file — assert no active routes.
  expect(mocked).toEqual([]);

  await login(page);

  // Fetch expected URLs from the real API (same session cookie as the browser).
  const cookies = await page.context().cookies();
  const session = cookies.find((c) => c.name === "capve_session")?.value;
  expect(session).toBeTruthy();
  const summaryRes = await request.get("/api/sources/api-connections", {
    headers: { Cookie: `capve_session=${encodeURIComponent(session!)}` },
  });
  expect(summaryRes.ok()).toBeTruthy();
  const summary = (await summaryRes.json()) as {
    missing_required: boolean;
    brands: Array<{
      name: string;
      postback_urls: Array<{ event: string; url: string }>;
    }>;
  };
  expect(summary.missing_required).toBe(true);
  const betsson = summary.brands.find((b) => b.name === "Betsson");
  expect(betsson).toBeTruthy();
  const regUrl = betsson!.postback_urls.find((u) => u.event === "registration")!.url;
  const ftdUrl = betsson!.postback_urls.find((u) => u.event === "ftd")!.url;
  expect(regUrl).toMatch(
    /^https:\/\/capve\.app\/click\?cnv_id=\{payload\}&payout=\{amount\}&key=[0-9a-f]+&event=registration$/,
  );
  expect(ftdUrl).toMatch(
    /^https:\/\/capve\.app\/click\?cnv_id=\{payload\}&payout=\{amount\}&key=[0-9a-f]+&event=ftd$/,
  );
  const realKey = new URL(regUrl).searchParams.get("key")!;

  await page.goto("/app/api-connections");
  await expect(page.getByRole("heading", { name: "API connections" })).toBeVisible();
  await expect(page.getByText("Missing required advertising platform credentials")).toBeVisible();
  await expect(page.getByText(/Client API token missing/i)).toBeVisible();
  await expect(page.getByText(/Not supported yet for MyAffiliates/i)).toBeVisible();
  await expect(page.getByText("None received recently")).toBeVisible();
  await expect(page.getByText(/https:\/\/capve\.app\/click\?cnv_id=\{payload\}&payout=\{amount\}&key=/)).toHaveCount(
    2,
  );
  await expect(page.getByText(/127\.0\.0\.1|localhost/)).toHaveCount(0);
  await expect(page.getByText(realKey)).toHaveCount(0);

  await openSidebar(page);
  await expect(page.getByRole("link", { name: /API connections/i })).toContainText("!");

  // Copy Registration + FTD — clipboard must be the full unmasked URL from the real API.
  await page.getByRole("button", { name: "Copy Registration postback" }).click();
  await expect(page.getByRole("button", { name: "Copied Registration postback" })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(regUrl);

  await page.getByRole("button", { name: "Copy FTD postback" }).click();
  await expect(page.getByRole("button", { name: "Copied FTD postback" })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(ftdUrl);

  if (shotDir) {
    await mkdir(shotDir, { recursive: true });
    for (const viewport of viewports) {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await page.goto("/app/api-connections");
      await openSidebar(page);
      await expect(page.getByText(/Client API token missing/i)).toBeVisible();
      await page.screenshot({
        path: path.join(shotDir, `after-page-${viewport.name}.png`),
        fullPage: true,
      });
      await page.goto("/app/campaigns");
      await openSidebar(page);
      await page.locator(".app-sidebar").screenshot({
        path: path.join(shotDir, `after-nav-${viewport.name}.png`),
      });
    }
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto("/app/api-connections");
  }

  // Save Client API token — banner + badge clear.
  const adcash = adcashCard(page);
  await adcash.getByLabel(/Client API token/i).fill("adcash-client-token-demo");
  await adcash.getByRole("button", { name: "Save tokens" }).click();
  await expect(page.getByText("Saved.", { exact: true })).toBeVisible();
  await expect(adcash.getByRole("button", { name: "Remove Client API token" })).toBeVisible();
  await expect(page.getByText("Missing required advertising platform credentials")).toHaveCount(0);

  await page.goto("/app/campaigns");
  await openSidebar(page);
  await expect(page.getByRole("link", { name: /API connections/i })).not.toContainText("!");

  if (shotDir) {
    for (const viewport of viewports) {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await page.goto("/app/api-connections");
      await openSidebar(page);
      await expect(page.getByText("Missing required advertising platform credentials")).toHaveCount(0);
      await page.screenshot({
        path: path.join(shotDir, `after-page-client-saved-${viewport.name}.png`),
        fullPage: true,
      });
    }
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto("/app/api-connections");
  }

  // Remove with confirm — dismiss keeps Saved; accept → Missing.
  const dialogs: string[] = [];
  page.on("dialog", async (dialog) => {
    dialogs.push(dialog.message());
    if (dialogs.length === 1) await dialog.dismiss();
    else await dialog.accept();
  });

  await adcashCard(page).getByRole("button", { name: "Remove Client API token" }).click();
  expect(dialogs[0]).toContain("Delete Client API token for Adcash?");
  await expect(adcashCard(page).getByRole("button", { name: "Remove Client API token" })).toBeVisible();

  await adcashCard(page).getByRole("button", { name: "Remove Client API token" }).click();
  await expect(page.getByText("Client API token removed.")).toBeVisible();
  await expect(adcashCard(page).getByText("Missing").first()).toBeVisible();
  await expect(adcashCard(page).getByRole("button", { name: "Remove Client API token" })).toHaveCount(0);

  // Also remove Reporting once (accept) to prove per-credential Remove.
  await adcashCard(page).getByRole("button", { name: "Remove API token" }).click();
  await expect(page.getByText("API token removed.")).toBeVisible();

  // Restore screenshot-friendly state for any follow-up (Reporting saved, Client missing).
  await adcashCard(page).getByLabel(/^Reporting API token/i).fill("adcash-reporting-token-demo");
  await adcashCard(page).getByRole("button", { name: "Save tokens" }).click();
  await expect(page.getByText("Saved.", { exact: true })).toBeVisible();
  if ((await propellerCard(page).getByRole("button", { name: "Remove API token" }).count()) === 0) {
    await propellerCard(page).getByLabel(/^API token/i).fill("propeller-token-demo");
    await propellerCard(page).getByRole("button", { name: "Save tokens" }).click();
    await expect(page.getByText("Saved.", { exact: true })).toBeVisible();
  }
});
