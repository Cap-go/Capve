/**
 * Unmocked paused-traffic + mapping-suggestion self-test against a live local Capve (`bun run dev`).
 *
 * Not run in CI — needs migrated local D1, APP_URL=https://capve.app (.dev.vars), and seed data.
 *
 *   bun run db:migrate:local
 *   printf 'APP_URL=https://capve.app\n' > .dev.vars
 *   bun run dev --host 127.0.0.1 --port 5173
 *   bun scripts/seed-paused-spend-real.mjs
 *   REAL_PAUSED_SPEND=1 PAUSED_SPEND_SCREENSHOT_DIR=.github/pr-assets/143 \
 *     bunx playwright test e2e/paused-spend-real.spec.ts --config=playwright.real.config.ts
 */
import { expect, test, type Page } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import path from "node:path";

const enabled = process.env.REAL_PAUSED_SPEND === "1";
const email = process.env.REAL_EMAIL ?? "paused-spend-real@example.com";
const password = process.env.REAL_PASSWORD ?? "CapveSelfTest1!";
const shotDir = process.env.PAUSED_SPEND_SCREENSHOT_DIR;
const baseURL = process.env.REAL_APP_URL ?? "http://127.0.0.1:5173";

test.skip(!enabled, "Set REAL_PAUSED_SPEND=1 against a seeded local app (not for CI)");

test.use({
  baseURL,
  channel: "chrome",
});

const viewports = [
  { name: "1280", width: 1280, height: 900 },
  { name: "820", width: 820, height: 1024 },
  { name: "390", width: 390, height: 844 },
] as const;

const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";

async function assertNoVisibleLocalhost(page: Page) {
  const text = await page.locator("body").innerText();
  expect(text).not.toMatch(/localhost|127\.0\.0\.1/);
}

async function login(page: Page) {
  await page.goto("/login");
  await page.getByLabel(/email/i).fill(email);
  await page.getByLabel(/password/i).fill(password);
  await page.getByRole("button", { name: /sign in|log in|login/i }).click();
  await page.waitForURL(/\/app/, { timeout: 20_000 });
}

async function sessionCookie(page: Page) {
  const cookies = await page.context().cookies();
  const session = cookies.find((c) => c.name === "capve_session")?.value;
  expect(session).toBeTruthy();
  return session!;
}

async function triggerPausedAlerts() {
  const url = new URL("/cdn-cgi/handler/scheduled", baseURL);
  url.searchParams.set("cron", "*/15 * * * *");
  const res = await fetch(url);
  if (!res.ok) {
    const alt = await fetch(`${baseURL}/__scheduled?cron=${encodeURIComponent("*/15 * * * *")}`);
    if (!alt.ok) {
      throw new Error(`scheduled trigger failed: ${res.status} ${await res.text()} / ${alt.status}`);
    }
  }
}

test("real paused traffic, daily alert, mapping suggestions and Ignore", async ({ page, request }) => {
  test.setTimeout(180_000);

  await login(page);
  const session = await sessionCookie(page);
  const auth = { Cookie: `capve_session=${encodeURIComponent(session)}` };

  const programsRes = await request.get("/api/programs", { headers: auth });
  expect(programsRes.ok()).toBeTruthy();
  const programs = (await programsRes.json()) as {
    programs: Array<{ id: string; name: string; campaign_key: string; status: string }>;
  };
  const program = programs.programs.find((p) => p.name === "Adcash — PE_AND");
  expect(program).toBeTruthy();

  const trackingRes = await request.get(`/api/programs/${program!.id}/tracking`, { headers: auth });
  expect(trackingRes.ok()).toBeTruthy();
  const tracking = ((await trackingRes.json()) as { tracking: { campaign_url: string; postback_url: string } })
    .tracking;
  expect(tracking.campaign_url).toMatch(/^https:\/\/capve\.app\/c\/[A-Za-z0-9_-]+$/);
  expect(tracking.postback_url).toMatch(/^https:\/\/capve\.app\/click\?/);
  expect(tracking.campaign_url).not.toMatch(/localhost|127\.0\.0\.1/);
  expect(tracking.postback_url).not.toMatch(/localhost|127\.0\.0\.1/);

  await page.goto(`/app/campaigns/${program!.id}/general`);
  await expect(page.getByLabel("Campaign status")).toBeVisible();
  await page.getByLabel("Campaign status").selectOption("paused");
  await expect(page.getByLabel("Campaign status")).toHaveValue("paused");
  await expect(page.getByText("Paused is an organisational label only")).toBeVisible();
  await expect(page.getByText(/Links return 404/)).toHaveCount(0);
  await page.goto(`/app/campaigns/${program!.id}/tracking`);
  await expect(page.locator("pre.docs-code").filter({ hasText: tracking.campaign_url }).first()).toBeVisible();
  await expect(page.getByText(/https:\/\/capve\.app\/c\//).first()).toBeVisible();
  await assertNoVisibleLocalhost(page);

  const hit = await request.get(`/c/${program!.campaign_key}`, {
    headers: { "User-Agent": BROWSER_UA },
    maxRedirects: 0,
  });
  expect(hit.status()).toBe(302);
  const location = hit.headers()["location"] ?? "";
  expect(location).toContain("record.betsson.co/land");

  await expect
    .poll(async () => {
      const summaryRes = await request.get(`/api/programs/${program!.id}/paused-hits`, { headers: auth });
      const summary = (await summaryRes.json()) as { paused_hits: { hits_today: number; hits_7d: number } };
      return summary.paused_hits.hits_today;
    })
    .toBeGreaterThanOrEqual(1);

  const clicksRes = await request.get(`/api/programs/${program!.id}/clicks`, { headers: auth });
  expect(clicksRes.ok()).toBeTruthy();
  const clicks = (await clicksRes.json()) as { clicks: unknown[] };
  expect(clicks.clicks.length).toBeGreaterThanOrEqual(1);

  await page.goto(`/app/campaigns/${program!.id}/general`);
  await expect(page.getByText(/Paused in Capve but still receiving traffic \(1 visit in the last 7 days\)/)).toBeVisible();
  await expect(page.getByText(/Traffic is still tracked/)).toBeVisible();
  await expect(page.getByText(/\d+ visits in the last 7 days/)).toHaveCount(0);
  await assertNoVisibleLocalhost(page);

  await page.goto("/app/campaigns");
  await expect(page.getByText(/Paused in Capve but still receiving traffic \(1 visit in the last 7 days\)/)).toBeVisible();

  await triggerPausedAlerts();
  await expect
    .poll(async () => {
      const noticesRes = await request.get("/api/notifications", { headers: auth });
      const notices = (await noticesRes.json()) as {
        items: Array<{ type: string; title: string; body: string }>;
      };
      return notices.items.find((item) => item.type === "paused_traffic") ?? null;
    })
    .toBeTruthy();

  await page.goto(`/app/campaigns/${program!.id}/general`);
  await page.getByRole("button", { name: /Notifications/ }).click();
  const notes = page.getByRole("dialog", { name: "Notifications" });
  await expect(notes.getByText("Paused in Capve but still receiving traffic").first()).toBeVisible();
  await expect(notes.getByText(/Traffic is still tracked/).first()).toBeVisible();

  if (shotDir) {
    await mkdir(shotDir, { recursive: true });
    for (const viewport of viewports) {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await page.goto(`/app/campaigns/${program!.id}/general`);
      await expect(page.getByText(/Paused in Capve but still receiving traffic/)).toBeVisible();
      await assertNoVisibleLocalhost(page);
      await page.screenshot({
        path: path.join(shotDir, `paused-after-${viewport.name}.png`),
        fullPage: true,
      });
    }
  }

  const sourcesRes = await request.get("/api/entities/traffic-sources", { headers: auth });
  const sources = (await sourcesRes.json()) as { traffic_sources: Array<{ id: string; name: string }> };
  const adcash = sources.traffic_sources.find((s) => s.name === "Adcash");
  expect(adcash).toBeTruthy();

  const suggRes = await request.get(`/api/sources/${adcash!.id}/mapping-suggestions`, { headers: auth });
  expect(suggRes.ok()).toBeTruthy();
  const suggestions = (await suggRes.json()) as {
    suggestions: Array<{ id: string; external_campaign_id: string; match_kind: string; ignored: number }>;
  };
  expect(suggestions.suggestions.some((s) => s.external_campaign_id === "459729072" && s.match_kind === "landing_url")).toBe(
    true,
  );
  expect(suggestions.suggestions.some((s) => s.external_campaign_id === "459725070" && s.match_kind === "external")).toBe(
    true,
  );

  await page.setViewportSize({ width: 1280, height: 1100 });
  await page.goto("/app/traffic-sources");
  await expect(page.getByRole("heading", { level: 1, name: "Traffic sources" })).toBeVisible();
  await page.locator(`tr[data-source-id="${adcash!.id}"]`).click();
  const card = page.locator(".card").filter({ hasText: "Spending API optional" });
  await expect(card.getByText("Suggested links")).toBeVisible();
  await expect(card.getByText("459729072", { exact: true })).toBeVisible();
  await expect(card.getByText(/matched via landing URL/)).toBeVisible();
  await expect(card.getByText("459729099", { exact: true })).toBeVisible();
  await expect(
    card.getByText(/Couldn't read this campaign's landing URL from the advertising platform/i),
  ).toBeVisible();
  await expect(card.getByText(/Unread Adcash campaign|landing URLs unread/i)).toHaveCount(0);
  const matchedRow = card.locator("li").filter({ hasText: "459729072" });
  const unreadRow = card.locator("li").filter({ hasText: "459729099" });
  await expect(matchedRow.locator(".suggestion-actions")).toBeVisible();
  await expect(unreadRow.locator(".suggestion-actions")).toBeVisible();

  function boxesOverlap(
    a: { x: number; y: number; width: number; height: number },
    b: { x: number; y: number; width: number; height: number },
  ) {
    return !(
      a.x + a.width <= b.x ||
      b.x + b.width <= a.x ||
      a.y + a.height <= b.y ||
      b.y + b.height <= a.y
    );
  }

  // Desktop: Link + Ignore stay grouped on the right.
  {
    await page.setViewportSize({ width: 1280, height: 1400 });
    const actions = matchedRow.locator(".suggestion-actions");
    const link = actions.getByRole("button", { name: /Link to/ });
    const ignore = actions.getByRole("button", { name: "Ignore" });
    const copy = matchedRow.locator(".suggestion-copy");
    const linkBox = await link.boundingBox();
    const ignoreBox = await ignore.boundingBox();
    const actionsBox = await actions.boundingBox();
    const rowBox = await matchedRow.boundingBox();
    const copyBox = await copy.boundingBox();
    expect(linkBox).toBeTruthy();
    expect(ignoreBox).toBeTruthy();
    expect(actionsBox).toBeTruthy();
    expect(rowBox).toBeTruthy();
    expect(copyBox).toBeTruthy();
    expect(Math.abs(linkBox!.y - ignoreBox!.y)).toBeLessThan(8);
    expect(ignoreBox!.x).toBeGreaterThan(linkBox!.x);
    expect(ignoreBox!.x - (linkBox!.x + linkBox!.width)).toBeLessThan(48);
    expect(actionsBox!.x + actionsBox!.width).toBeGreaterThan(rowBox!.x + rowBox!.width - 24);
    expect(boxesOverlap(actionsBox!, copyBox!)).toBe(false);
  }

  // Phone: stack text full-width, then Link+Ignore under it (left). No overlap / overflow.
  {
    await page.setViewportSize({ width: 390, height: 1800 });
    const actions = matchedRow.locator(".suggestion-actions");
    const link = actions.getByRole("button", { name: /Link to/ });
    const ignore = actions.getByRole("button", { name: "Ignore" });
    const copy = matchedRow.locator(".suggestion-copy");
    const id = matchedRow.locator(".mono", { hasText: "459729072" });
    const linkBox = await link.boundingBox();
    const ignoreBox = await ignore.boundingBox();
    const actionsBox = await actions.boundingBox();
    const rowBox = await matchedRow.boundingBox();
    const copyBox = await copy.boundingBox();
    const idBox = await id.boundingBox();
    const cardBox = await card.boundingBox();
    expect(linkBox).toBeTruthy();
    expect(ignoreBox).toBeTruthy();
    expect(actionsBox).toBeTruthy();
    expect(rowBox).toBeTruthy();
    expect(copyBox).toBeTruthy();
    expect(idBox).toBeTruthy();
    expect(cardBox).toBeTruthy();
    expect(copyBox!.width).toBeGreaterThanOrEqual(250);
    // Full-width stack inside the banner — not a one-word column beside "Suggested links".
    expect(copyBox!.width).toBeGreaterThanOrEqual(cardBox!.width * 0.7);
    expect(actionsBox!.y).toBeGreaterThan(copyBox!.y + copyBox!.height - 2);
    expect(Math.abs(actionsBox!.x - copyBox!.x)).toBeLessThan(12);
    expect(Math.abs(linkBox!.y - ignoreBox!.y)).toBeLessThan(8);
    expect(ignoreBox!.x).toBeGreaterThan(linkBox!.x);
    expect(ignoreBox!.x - (linkBox!.x + linkBox!.width)).toBeLessThan(48);
    expect(boxesOverlap(actionsBox!, idBox!)).toBe(false);
    expect(boxesOverlap(actionsBox!, copyBox!)).toBe(false);
    expect(rowBox!.x + rowBox!.width).toBeLessThanOrEqual(cardBox!.x + cardBox!.width + 1);
    expect(copyBox!.x + copyBox!.width).toBeLessThanOrEqual(cardBox!.x + cardBox!.width + 1);
    expect(actionsBox!.x + actionsBox!.width).toBeLessThanOrEqual(cardBox!.x + cardBox!.width + 1);
    const overflow = await matchedRow.evaluate((row) => {
      const copy = row.querySelector(".suggestion-copy") as HTMLElement | null;
      const banner = row.closest(".campaign-alert-banner") as HTMLElement | null;
      return {
        copyScroll: copy?.scrollWidth ?? 0,
        copyClient: copy?.clientWidth ?? 0,
        bannerScroll: banner?.scrollWidth ?? 0,
        bannerClient: banner?.clientWidth ?? 0,
        rowScroll: (row as HTMLElement).scrollWidth,
        rowClient: (row as HTMLElement).clientWidth,
      };
    });
    expect(overflow.copyScroll).toBeLessThanOrEqual(overflow.copyClient + 1);
    expect(overflow.rowScroll).toBeLessThanOrEqual(overflow.rowClient + 1);
    expect(overflow.bannerScroll).toBeLessThanOrEqual(overflow.bannerClient + 1);
  }
  await page.setViewportSize({ width: 1280, height: 1400 });
  const other = card.locator("details").filter({
    hasText: /Other campaigns on this account \(not tracked by Capve\)/,
  });
  await expect(other).toBeVisible();
  await expect(other).not.toHaveAttribute("open");
  await expect(other.locator(".mono", { hasText: "459725070" })).toBeHidden();
  await assertNoVisibleLocalhost(page);

  if (shotDir) {
    for (const viewport of viewports) {
      await page.setViewportSize({
        width: viewport.width,
        height: viewport.width === 390 ? 1800 : viewport.width === 820 ? 1600 : 1400,
      });
      await page.goto("/app/traffic-sources");
      await page.locator(`tr[data-source-id="${adcash!.id}"]`).click();
      await expect(card.getByText("Suggested links")).toBeVisible();
      await expect(other).not.toHaveAttribute("open");
      await assertNoVisibleLocalhost(page);
      await card.evaluate((el) => {
        const top = el.getBoundingClientRect().top + window.scrollY - 16;
        window.scrollTo(0, Math.max(0, top));
      });
      await card.screenshot({ path: path.join(shotDir, `spend-after-${viewport.name}.png`) });
    }
    await page.setViewportSize({ width: 1280, height: 1100 });
    await page.goto("/app/traffic-sources");
    await page.locator(`tr[data-source-id="${adcash!.id}"]`).click();
    await other.locator("summary").click();
    await expect(other).toHaveAttribute("open");
    await expect(other.locator(".mono", { hasText: "459725070" })).toBeVisible();
    await card.evaluate((el) => {
      const top = el.getBoundingClientRect().top + window.scrollY - 96;
      window.scrollTo(0, Math.max(0, top));
    });
    await card.screenshot({ path: path.join(shotDir, "spend-after-other-expanded-1280.png") });
  }

  await other.locator("summary").click().catch(() => {});
  if (!(await other.getAttribute("open"))) {
    await other.locator("summary").click();
  }
  await other.getByRole("button", { name: "Ignore" }).click();
  await expect(other.locator(".mono", { hasText: "459725070" })).toHaveCount(0);
  await expect(card.getByText(/Ignored other campaigns/)).toBeVisible();

  const afterIgnore = await request.get(`/api/sources/${adcash!.id}/mapping-suggestions`, { headers: auth });
  const ignored = (await afterIgnore.json()) as {
    suggestions: Array<{ external_campaign_id: string; ignored: number }>;
  };
  expect(ignored.suggestions.find((s) => s.external_campaign_id === "459725070")?.ignored).toBe(1);

  await page.goto("/app/campaigns");
  await expect(page.getByText(/not linked to (a Capve campaign|Capve campaigns)/)).toBeVisible();
});
