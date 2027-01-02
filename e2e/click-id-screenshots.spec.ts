import { expect, test, type Page } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import path from "node:path";

const dir = process.env.CLICK_ID_SCREENSHOT_DIR;
const prefix = process.env.CLICK_ID_SCREENSHOT_PREFIX ?? "after";

test.skip(!dir, "Set CLICK_ID_SCREENSHOT_DIR to capture click-ID before/after screenshots");

const viewports = [
  { name: "1280", width: 1280, height: 900 },
  { name: "390", width: 390, height: 844 },
] as const;

const user = {
  id: "usr_clickid_shot",
  email: "clickid@example.com",
  account_id: "usr_clickid_shot",
  account_email: "clickid@example.com",
  role: "owner",
  email_verified: true,
};

const brand = {
  id: "brd_inkabet",
  user_id: user.id,
  name: "Inkabet",
  created_at: Date.now(),
  click_id_param: prefix === "after" ? "payload" : null,
  deals: [
    {
      id: "deal_1",
      brand_id: "brd_inkabet",
      event_type: "ftd",
      amount_cents: 10000,
      currency: "USD",
      revshare_bps: null,
      effective_from: "2026-01-01",
      effective_to: null,
      note: null,
      created_at: Date.now(),
      created_by: user.id,
      created_by_label: user.email,
    },
  ],
};

const brandPlain = {
  ...brand,
  id: "brd_plain",
  name: "PlainBrand",
  click_id_param: null,
  deals: [],
};

const program = {
  id: "prg_clickid",
  user_id: user.id,
  name: "Inkabet Push PE",
  slug: "inkabet_push_pe",
  api_key: "unused",
  campaign_key: "inkabet_push_pe",
  destination_url: "https://record.inkabet.pe/_4GH1L7a-oLyNh3zv6JTtXGNd7ZgqdRLk/1/",
  status: "active",
  traffic_source_id: null,
  group_id: null,
  offer_id: null,
  offer_locked: 0,
  brand_id: "brd_inkabet",
  brand_locked: 1,
  brand_name: "Inkabet",
  tags: null,
  lenient_postbacks: 1,
  created_at: Date.now(),
};

const creatives = [
  {
    id: "cr_warn",
    program_id: program.id,
    name: "Landing without click id",
    destination_url: "https://merchant.example.com/land",
    status: "active",
    tracking_url: "http://127.0.0.1:5184/c/inkabet_push_pe?cr=cr_warn",
    history: [],
    created_at: Date.now(),
  },
  {
    id: "cr_auto",
    program_id: program.id,
    name: "MyAffiliates record link",
    destination_url: "https://record.inkabet.pe/_4GH1L7a-oLyNh3zv6JTtXGNd7ZgqdRLk/1/",
    status: "active",
    tracking_url: "http://127.0.0.1:5184/c/inkabet_push_pe?cr=cr_auto",
    history: [],
    created_at: Date.now(),
  },
];

async function mockApi(page: Page, opts?: { brandParam?: string | null; creativeBrand?: "inkabet" | "plain" }) {
  const activeBrand =
    opts?.creativeBrand === "plain"
      ? brandPlain
      : { ...brand, click_id_param: opts?.brandParam !== undefined ? opts.brandParam : brand.click_id_param };
  const activeProgram = {
    ...program,
    brand_id: activeBrand.id,
    brand_name: activeBrand.name,
  };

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
      return route.fulfill({ json: { programs: [activeProgram] } });
    }
    if (apiPath === `/api/programs/${program.id}` && method === "GET") {
      return route.fulfill({ json: { program: activeProgram } });
    }
    if (apiPath === `/api/programs/${program.id}/tracking`) {
      return route.fulfill({
        json: {
          tracking: {
            postback_url: "http://127.0.0.1:5184/click?cnv_id={click_id}",
            postback_key_required: false,
            campaign_url: "http://127.0.0.1:5184/c/inkabet_push_pe",
            offer_url_macro: "{click_id}",
            redirect_params: ["velo_ref", "click_id"],
            tracking_domain: null,
            inferred_network: null,
          },
        },
      });
    }
    if (apiPath === `/api/programs/${program.id}/stats`) {
      return route.fulfill({
        json: {
          program: activeProgram,
          totals: {
            clicks: 0,
            unique_clicks: 0,
            bot_clicks: 0,
            lp_clicks: 0,
            leads: 0,
            revenue_cents: 0,
            cost_cents: 0,
            profit_cents: 0,
            roi: null,
            epc: 0,
            cr: 0,
            events: {},
          },
          currency: "USD",
          affiliates: [],
        },
      });
    }
    if (apiPath === `/api/campaigns/${program.id}/creatives`) {
      return route.fulfill({ json: { creatives, can_write: true } });
    }
    if (apiPath === "/api/reports/creatives") {
      return route.fulfill({
        json: {
          campaign_id: program.id,
          slot: null,
          param: null,
          macro: null,
          manual_param: "creative",
          currency: "USD",
          compared: null,
          verdict: {
            leader: null,
            status: "insufficient",
            z: null,
            min_clicks: 100,
            threshold: 1.96,
            label: "Not enough data",
          },
          rows: [],
        },
      });
    }
    if (apiPath === "/api/entities/traffic-sources") {
      return route.fulfill({ json: { traffic_sources: [] } });
    }
    if (apiPath === "/api/entities/groups") return route.fulfill({ json: { groups: [] } });
    if (apiPath === "/api/entities/brands") {
      return route.fulfill({ json: { timezone: "UTC", brands: [activeBrand, brandPlain] } });
    }
    if (apiPath === "/api/entities/offers") return route.fulfill({ json: { offers: [] } });
    if (apiPath === "/api/entities/networks") return route.fulfill({ json: { networks: [] } });
    return route.fulfill({ status: 404, json: { error: `unmocked ${method} ${apiPath}` } });
  });
}

async function shot(page: Page, name: string) {
  await mkdir(dir!, { recursive: true });
  await page.screenshot({
    path: path.join(dir!, `${prefix}-${name}.png`),
    fullPage: false,
  });
}

test.describe("click-id screenshots", () => {
  for (const viewport of viewports) {
    test(`brand click-id field ${viewport.name}`, async ({ page }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await mockApi(page);
      await page.goto("/app/offers");
      await expect(page.getByRole("button", { name: "Inkabet" })).toBeVisible();
      await page.getByRole("button", { name: "Inkabet" }).click();
      const drawer = page.locator("dialog.offer-drawer");
      await expect(drawer.getByRole("heading", { name: "Inkabet" })).toBeVisible();
      if (prefix === "after") {
        await expect(drawer.getByLabel("Click-ID parameter")).toBeVisible();
        await drawer.getByLabel("Click-ID parameter").scrollIntoViewIfNeeded();
      } else {
        await drawer.getByLabel("Brand name").scrollIntoViewIfNeeded();
      }
      await shot(page, `brand-drawer-${viewport.name}`);
    });
  }

  test("creatives warning without brand param", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await mockApi(page, { brandParam: null, creativeBrand: "plain" });
    await page.goto(`/app/campaigns/${program.id}/creatives`);
    await expect(page.getByRole("heading", { name: "Creatives", exact: true })).toBeVisible();
    const form = page.locator("form").filter({ has: page.getByRole("button", { name: "Add creative" }) });
    await form.getByLabel("Destination URL").fill("https://merchant.example.com/land");
    if (prefix === "after") {
      await expect(form.locator(".click-id-url-hint.is-warn")).toBeVisible();
    }
    await form.scrollIntoViewIfNeeded();
    await shot(page, "creatives-warning-1280");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(150);
    await shot(page, "creatives-warning-390");
  });

  test("creatives confirmation with brand param and auto-detect", async ({ page }) => {
    test.skip(prefix !== "after", "confirmation hints are new");
    await page.setViewportSize({ width: 1280, height: 900 });
    await mockApi(page, { brandParam: "payload" });
    await page.goto(`/app/campaigns/${program.id}/creatives`);
    await expect(page.getByRole("heading", { name: "Creatives", exact: true })).toBeVisible();
    const form = page.locator("form").filter({ has: page.getByRole("button", { name: "Add creative" }) });
    await form.getByLabel("Destination URL").fill("https://merchant.example.com/land");
    await expect(form.locator(".click-id-url-hint.is-ok")).toBeVisible();
    await form.scrollIntoViewIfNeeded();
    await shot(page, "creatives-brand-hint-1280");

    await form
      .getByLabel("Destination URL")
      .fill("https://record.inkabet.pe/_4GH1L7a-oLyNh3zv6JTtXGNd7ZgqdRLk/1/");
    await expect(form.locator(".click-id-url-hint.is-ok")).toBeVisible();
    await shot(page, "creatives-auto-hint-1280");
  });
});
