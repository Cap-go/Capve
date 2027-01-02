import type { Page } from "@playwright/test";

export const offersUser = {
  id: "usr_offers_test",
  email: "offers@example.com",
  account_id: "usr_offers_test",
  account_email: "offers@example.com",
  role: "owner",
  email_verified: true,
};

type Deal = {
  id: string;
  brand_id: string;
  event_type: string;
  amount_cents: number;
  currency: string;
  revshare_bps: number | null;
  effective_from: string;
  effective_to: string | null;
  note: string | null;
  created_at: number;
  created_by: string;
  created_by_label: string;
};

type Brand = {
  id: string;
  user_id: string;
  name: string;
  created_at: number;
  deals: Deal[];
};

function sameTerms(open: Deal, body: { amount_cents?: number; currency?: string; revshare_bps?: number | null }) {
  return (
    open.amount_cents === (body.amount_cents ?? 0) &&
    open.currency === (body.currency ?? "USD") &&
    (open.revshare_bps ?? null) === (body.revshare_bps ?? null)
  );
}

/** Mock dashboard APIs for the Offers page, including create-brand + change-deal. */
export async function mockOffersApi(page: Page, brands: Brand[] = []) {
  const store = { brands };
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();

    if (path === "/api/auth/me") return route.fulfill({ json: { user: offersUser } });
    if (path === "/api/auth/accounts") {
      return route.fulfill({
        json: { accounts: [{ account_id: offersUser.id, email: offersUser.email, role: "owner" }] },
      });
    }
    if (path === "/api/billing") return route.fulfill({ json: { enabled: false, reportsAllowed: true } });
    if (path === "/api/programs") return route.fulfill({ json: { programs: [] } });
    if (path === "/api/notifications") return route.fulfill({ json: { unread: 0, items: [] } });
    if (path === "/api/sources/api-connections") {
      return route.fulfill({
        json: { missing_required: false, warnings: [], sources: [], brands: [], postback_url: "" },
      });
    }
    if (path === "/api/onboarding") return route.fulfill({ json: { complete: true, dismissed: true } });
    if (path === "/api/entities/offers") return route.fulfill({ json: { offers: [] } });
    if (path === "/api/entities/networks") return route.fulfill({ json: { networks: [] } });
    if (path === "/api/entities/brands" && method === "GET") {
      return route.fulfill({ json: { timezone: "UTC", brands: store.brands } });
    }
    if (path === "/api/entities/brands" && method === "POST") {
      const body = request.postDataJSON() as { name?: string };
      const name = (body.name ?? "").trim();
      const existing = store.brands.find((brand) => brand.name.toLowerCase() === name.toLowerCase());
      if (existing) {
        return route.fulfill({ status: 409, json: { error: `A brand named "${name}" already exists` } });
      }
      const brand: Brand = {
        id: `brd_${store.brands.length + 1}`,
        user_id: offersUser.id,
        name,
        created_at: Date.now(),
        deals: [],
      };
      store.brands = [...store.brands, brand];
      return route.fulfill({ status: 201, json: { brand } });
    }
    const dealMatch = path.match(/^\/api\/entities\/brands\/([^/]+)\/deals$/);
    if (dealMatch && method === "POST") {
      const brandId = dealMatch[1];
      const brand = store.brands.find((row) => row.id === brandId);
      if (!brand) return route.fulfill({ status: 404, json: { error: "Brand not found" } });
      const body = request.postDataJSON() as {
        event_type?: string;
        amount_cents?: number;
        currency?: string;
        revshare_bps?: number | null;
        effective_from?: string;
        note?: string;
      };
      const open = brand.deals.find((deal) => deal.event_type === body.event_type && deal.effective_to == null);
      if (open && (body.effective_from ?? "") <= open.effective_from) {
        const error = sameTerms(open, body)
          ? `This deal is already active from ${open.effective_from}`
          : `Start date must be after the current deal's start (${open.effective_from}). The first deal can start in the past; a later change keeps that history.`;
        return route.fulfill({ status: 409, json: { error } });
      }
      const deal: Deal = {
        id: `deal_${brand.deals.length + 1}`,
        brand_id: brandId,
        event_type: body.event_type ?? "ftd",
        amount_cents: body.amount_cents ?? 0,
        currency: body.currency ?? "USD",
        revshare_bps: body.revshare_bps ?? null,
        effective_from: body.effective_from ?? "2026-12-01",
        effective_to: null,
        note: body.note ?? null,
        created_at: Date.now(),
        created_by: offersUser.id,
        created_by_label: "Offers Tester",
      };
      brand.deals = [deal, ...brand.deals];
      return route.fulfill({ status: 201, json: { deal, closed: null } });
    }
    return route.fulfill({ json: {} });
  });
}

export async function fillNewRevshareDeal(page: Page, name: string, percent: string, from: string) {
  await page.getByRole("combobox", { name: "Brand" }).fill(name);
  await page.getByRole("combobox", { name: "Event" }).selectOption("revshare");
  await page.getByRole("spinbutton", { name: "RS %" }).fill(percent);
  await page.getByRole("textbox", { name: "Start date" }).fill(from);
}

export async function saveNewDeal(page: Page) {
  await page.getByRole("button", { name: "Save deal" }).click();
}
