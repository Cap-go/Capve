import { env, fetchMock, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { campaignListBrandIdSql, conversionBrandIdSql } from "../worker/lib/deal-revenue";
import { localWaeUpdateClickCreatedAt } from "../worker/lib/wae-local";
import { BROWSER_HEADERS, registerTestUser } from "./helpers";
import { initSql } from "./schema";

const MERCHANT = "https://merchant.example.com/yesplay";
const UA = BROWSER_HEADERS;

let authHeaders: Record<string, string>;

async function json<T>(response: Response): Promise<T> {
  return response.json() as Promise<T>;
}

async function api(method: string, path: string, body?: unknown) {
  return SELF.fetch(`http://localhost${path}`, {
    method,
    headers: authHeaders,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function post<T>(path: string, body: unknown, status = 201): Promise<T> {
  const res = await api("POST", path, body);
  const data = await json<T>(res);
  expect(res.status, JSON.stringify(data)).toBe(status);
  return data;
}

type MoneyRow = {
  key: string | null;
  label: string;
  currency: string;
  revenue_by_currency: Record<string, number>;
  profit_by_currency: Record<string, number> | null;
  metrics: { revenue_cents: number; cost_cents: number; profit_cents: number | null; roi: number | null; clicks: number };
  events: Record<string, number>;
};

async function grouped(programId: string, query = ""): Promise<MoneyRow> {
  const res = await api("GET", `/api/reports/grouped?by=campaign&campaign_id=${programId}${query}`);
  const data = await json<{ rows: MoneyRow[] }>(res);
  expect(res.status, JSON.stringify(data)).toBe(200);
  expect(data.rows).toHaveLength(1);
  return data.rows[0];
}

async function setup(name: string) {
  const { program } = await post<{ program: { id: string } }>("/api/programs", {
    name,
    destination_url: MERCHANT,
  });
  const { traffic_source } = await post<{ traffic_source: { id: string } }>("/api/entities/traffic-sources", {
    name: `${name} source`,
    cost_type: "cpc",
    default_cost_cents: 50,
  });
  await env.DB.prepare("UPDATE programs SET traffic_source_id = ? WHERE id = ?")
    .bind(traffic_source.id, program.id)
    .run();
  await env.DB.prepare(
    `INSERT INTO traffic_source_settings (traffic_source_id, user_id, template, tokens, updated_at)
     SELECT ?, user_id, NULL, ?, ?
     FROM programs WHERE id = ?
     ON CONFLICT(traffic_source_id) DO UPDATE SET tokens = excluded.tokens`,
  )
    .bind(
      traffic_source.id,
      JSON.stringify([{ param: "creativeid", name: "Creative", slot: "sub1" }]),
      Date.now(),
      program.id,
    )
    .run();
  const { brand } = await post<{ brand: { id: string } }>("/api/entities/brands", { name });
  const { offer } = await post<{ offer: { id: string; brand_id: string } }>("/api/entities/offers", {
    name,
    url: "https://yesplay.example/offer",
    payout_cents: 0,
    brand_id: brand.id,
  });
  await post(`/api/programs/${program.id}/paths`, {
    name: "Offer",
    flow_type: "offer",
    offer_id: offer.id,
  });
  const { affiliate } = await post<{ affiliate: { code: string } }>(
    `/api/programs/${program.id}/affiliates`,
    { name: "Partner" },
  );
  return { program, offer, brand, affiliate };
}

async function click(code: string, creative = "banner-a"): Promise<string> {
  const res = await SELF.fetch(`http://localhost/r/${code}?creativeid=${creative}`, {
    redirect: "manual",
    headers: UA,
  });
  expect(res.status).toBe(302);
  return new URL(res.headers.get("Location")!).searchParams.get("click_id")!;
}

async function postback(query: string) {
  const res = await SELF.fetch(`http://localhost/click?${query}`);
  const data = await json<{ status: string; conversion: { amount_cents: number; currency: string } }>(res);
  expect(res.status, JSON.stringify(data)).toBe(200);
  return data;
}

function at(iso: string): number {
  return Date.parse(iso);
}

/** Report `from`/`to` covering the given click/conversion timestamps (Unix ms). */
function reportRange(...times: number[]): string {
  expect(times.length).toBeGreaterThan(0);
  const from = Math.min(...times) - 60_000;
  const to = Math.max(...times) + 60_000;
  return `from=${from}&to=${to}`;
}

function rangeQuery(...times: number[]): string {
  return `&${reportRange(...times)}`;
}

async function clickTime(clickId: string): Promise<number> {
  const row = await env.DB.prepare("SELECT created_at FROM converted_clicks WHERE id = ?")
    .bind(clickId)
    .first<{ created_at: number }>();
  expect(row?.created_at, `missing converted_clicks.created_at for ${clickId}`).toEqual(expect.any(Number));
  return row!.created_at;
}

describe("offer deals", () => {
  beforeAll(async () => {
    for (const statement of initSql.split(";").map((part) => part.trim()).filter(Boolean)) {
      await env.DB.prepare(statement).run();
    }
    ({ authHeaders } = await registerTestUser());
    const settings = await api("PUT", "/api/settings", { timezone: "Atlantic/Madeira" });
    expect(settings.status).toBe(200);
  });

  it("keeps history, fills zero payouts, and does not mix currencies", async () => {
    const yes = await setup("YesPlay");
    const euro = await setup("EuroOffer");

    const janFtd = await click(yes.affiliate.code);
    const febFtd = await click(yes.affiliate.code);
    const explicit = await click(yes.affiliate.code);
    const zero = await click(yes.affiliate.code);
    const euroReg = await click(euro.affiliate.code, "banner-eur");
    const euroExplicit = await click(euro.affiliate.code, "banner-eur");

    expect((await postback(`cnv_id=${janFtd}&event=ftd`)).conversion.amount_cents).toBe(0);
    expect((await postback(`cnv_id=${febFtd}&event=ftd`)).conversion.amount_cents).toBe(0);
    expect((await postback(`cnv_id=${explicit}&event=ftd&payout=7`)).conversion.amount_cents).toBe(700);
    expect((await postback(`cnv_id=${zero}&event=ftd&payout=0`)).conversion.amount_cents).toBe(0);
    expect((await postback(`cnv_id=${euroReg}&event=registration`)).conversion.amount_cents).toBe(0);
    expect((await postback(`cnv_id=${euroExplicit}&event=ftd&payout=3&cnv_currency=USD`)).conversion.amount_cents).toBe(300);

    async function backdate(clickId: string, iso: string, event?: string) {
      const ms = at(iso);
      localWaeUpdateClickCreatedAt(clickId, ms);
      await env.DB.prepare("UPDATE converted_clicks SET created_at = ? WHERE id = ?").bind(ms, clickId).run();
      const sql = event
        ? "UPDATE conversions SET created_at = ? WHERE click_id = ? AND event = ?"
        : "UPDATE conversions SET created_at = ? WHERE click_id = ?";
      const stmt = env.DB.prepare(sql).bind(ms, clickId, ...(event ? [event] : []));
      await stmt.run();
    }
    await backdate(janFtd, "2026-01-15T12:00:00Z", "ftd");
    await backdate(febFtd, "2026-02-15T12:00:00Z", "ftd");
    await backdate(explicit, "2026-01-20T12:00:00Z");
    await backdate(zero, "2026-01-21T12:00:00Z");
    await backdate(euroReg, "2026-01-10T12:00:00Z");
    await backdate(euroExplicit, "2026-01-11T12:00:00Z");

    const before = await grouped(yes.program.id, "&from=2026-01-01&to=2026-02-28");
    expect(before.revenue_by_currency).toEqual({ USD: 700 });

    const first = await post<{ deal: { id: string; amount_cents: number; effective_to: string | null; created_by_label: string } }>(
      `/api/entities/offers/${yes.offer.id}/deals`,
      {
        event_type: "ftd",
        amount_cents: 1500,
        currency: "USD",
        effective_from: "2026-01-01",
        note: "YesPlay $15 per FTD",
      },
    );
    expect(first.deal.amount_cents).toBe(1500);
    expect(first.deal.effective_to).toBeNull();
    expect(first.deal.created_by_label).toBe("Test User");

    const afterFirst = await grouped(yes.program.id, "&from=2026-01-01&to=2026-02-28");
    // January and February both sit under the $15 deal. Explicit $7 is kept.
    expect(afterFirst.revenue_by_currency).toEqual({ USD: 1500 + 1500 + 700 + 1500 });

    const changed = await post<{
      deal: { amount_cents: number; effective_from: string; effective_to: string | null };
      closed: { amount_cents: number; effective_to: string | null } | null;
    }>(`/api/entities/offers/${yes.offer.id}/deals`, {
      event_type: "ftd",
      amount_cents: 2000,
      currency: "USD",
      effective_from: "2026-02-01",
      note: "Raised to $20",
    });
    expect(changed.closed?.amount_cents).toBe(1500);
    expect(changed.closed?.effective_to).toBe("2026-01-31");
    expect(changed.deal.amount_cents).toBe(2000);
    expect(changed.deal.effective_from).toBe("2026-02-01");

    const stored = await env.DB.prepare(
      "SELECT amount_cents FROM conversions WHERE click_id IN (?, ?) AND event = 'ftd' ORDER BY click_id",
    )
      .bind(janFtd, febFtd)
      .all<{ amount_cents: number }>();
    expect(stored.results.every((row) => row.amount_cents === 0)).toBe(true);

    const january = await grouped(yes.program.id, "&from=2026-01-01&to=2026-01-31");
    const february = await grouped(yes.program.id, "&from=2026-02-01&to=2026-02-28");
    expect(january.revenue_by_currency).toEqual({ USD: 1500 + 700 + 1500 });
    expect(february.revenue_by_currency).toEqual({ USD: 2000 });
    expect(january.metrics.revenue_cents).toBe(3700);
    expect(february.metrics.revenue_cents).toBe(2000);

    const sameStart = await api("POST", `/api/entities/offers/${yes.offer.id}/deals`, {
      event_type: "ftd",
      amount_cents: 2500,
      currency: "USD",
      effective_from: "2026-02-01",
    });
    expect(sameStart.status).toBe(409);
    expect(await json<{ error: string }>(sameStart)).toMatchObject({
      error: "Start date must be after the current deal's start (2026-02-01). The first deal can start in the past; a later change keeps that history.",
    });
    const sameTerms = await api("POST", `/api/entities/offers/${yes.offer.id}/deals`, {
      event_type: "ftd",
      amount_cents: 2000,
      currency: "USD",
      effective_from: "2026-02-01",
    });
    expect(sameTerms.status).toBe(409);
    expect(await json<{ error: string }>(sameTerms)).toEqual({
      error: "This deal is already active from 2026-02-01",
    });
    const earlier = await api("POST", `/api/entities/offers/${yes.offer.id}/deals`, {
      event_type: "ftd",
      amount_cents: 2500,
      currency: "USD",
      effective_from: "2026-01-15",
    });
    expect(earlier.status).toBe(409);
    const revshareBadAmount = await api("POST", `/api/entities/offers/${yes.offer.id}/deals`, {
      event_type: "revshare",
      amount_cents: 100,
      currency: "USD",
      revshare_bps: 2500,
      effective_from: "2026-03-01",
    });
    expect(revshareBadAmount.status).toBe(400);

    const history = await json<{
      timezone: string;
      deals: Array<{
        event_type: string;
        amount_cents: number;
        currency: string;
        effective_from: string;
        effective_to: string | null;
        note: string | null;
      }>;
    }>(await api("GET", `/api/entities/offers/${yes.offer.id}/deals`));
    expect(history.timezone).toBe("Atlantic/Madeira");
    const ftd = history.deals.filter((deal) => deal.event_type === "ftd");
    expect(ftd.map((deal) => [deal.effective_from, deal.effective_to, deal.amount_cents, deal.currency])).toEqual([
      ["2026-02-01", null, 2000, "USD"],
      ["2026-01-01", "2026-01-31", 1500, "USD"],
    ]);
    expect(ftd[1]?.note).toBe("YesPlay $15 per FTD");

    await post(`/api/entities/offers/${euro.offer.id}/deals`, {
      event_type: "registration",
      amount_cents: 1000,
      currency: "EUR",
      effective_from: "2026-01-01",
      note: "€10 per registration",
    });

    const euroRow = await grouped(euro.program.id, "&from=2026-01-01&to=2026-01-31");
    expect(euroRow.revenue_by_currency).toEqual({ EUR: 1000, USD: 300 });
    expect(euroRow.metrics.revenue_cents).not.toBe(1300);
    // No ECB rate is stored, so the USD slice cannot become EUR. The cell is empty, not a mixed total.
    expect(euroRow.metrics.profit_cents).toBeNull();
    expect(euroRow.metrics.roi).toBeNull();
    expect(euroRow.profit_by_currency).toBeNull();

    const yesRow = await grouped(yes.program.id, "&from=2026-01-01&to=2026-02-28");
    expect(yesRow.revenue_by_currency).toEqual({ USD: 5700 });
    expect(yesRow.metrics.cost_cents).toBe(200);
    // USD revenue and USD cost need a rate before profit can be euros. This fixture stores none.
    expect(yesRow.metrics.profit_cents).toBeNull();
    expect(yesRow.metrics.roi).toBeNull();
    expect(yesRow.profit_by_currency).toBeNull();

    const campaignsRes = await api("GET", "/api/reports/campaigns?from=2026-01-01&to=2026-02-28");
    const { campaigns } = await json<{
      campaigns: Array<{ id: string; revenue_by_currency: Record<string, number>; metrics: { revenue_cents: number } }>;
    }>(campaignsRes);
    const totals: Record<string, number> = {};
    for (const campaign of campaigns) {
      for (const [code, cents] of Object.entries(campaign.revenue_by_currency)) {
        totals[code] = (totals[code] ?? 0) + cents;
      }
    }
    expect(totals).toEqual({ USD: 6000, EUR: 1000 });
    const mixed = campaigns.find((campaign) => campaign.id === euro.program.id);
    expect(mixed?.metrics.revenue_cents).toBe(300);

    const trends = await json<{ trends: Array<{ date: string; revenue_by_currency: Record<string, number> }> }>(
      await api("GET", `/api/reports/campaigns/${yes.program.id}/trends?from=2026-01-01&to=2026-02-28`),
    );
    const byDate = Object.fromEntries(trends.trends.map((point) => [point.date, point.revenue_by_currency]));
    expect(byDate["2026-01-15"]).toEqual({ USD: 1500 });
    expect(byDate["2026-02-15"]).toEqual({ USD: 2000 });

    const creatives = await json<{
      rows: Array<{
        creative: string | null;
        revenue_cents: number;
        revenue_currency: string | null;
        revenue_by_currency: Record<string, number> | null;
      }>;
    }>(await api("GET", `/api/reports/creatives?campaign_id=${yes.program.id}&from=2026-01-01&to=2026-02-28`));
    const banner = creatives.rows.find((row) => row.creative === "banner-a");
    expect(banner?.revenue_cents).toBe(5700);
    expect(banner?.revenue_currency).toBe("USD");
    expect(banner?.revenue_by_currency).toBeNull();

    const log = await json<{
      conversions: Array<{ click_id: string | null; amount_cents: number; revenue_cents: number; revenue_currency: string }>;
    }>(await api("GET", `/api/programs/${yes.program.id}/conversions?from=2026-01-01&to=2026-02-28`));
    const logged = log.conversions.find((row) => row.click_id === janFtd);
    expect(logged?.amount_cents).toBe(0);
    expect(logged?.revenue_cents).toBe(1500);
    expect(logged?.revenue_currency).toBe("USD");

    const csv = await (await api("GET", `/api/reports/conversions.csv?program_id=${yes.program.id}&from=2026-01-01&to=2026-02-28`)).text();
    expect(csv.split("\n")[0]).toContain("payout");
    expect(csv).toContain("15.00,USD,0.00");
    expect(csv).toContain("20.00,USD,0.00");
    expect(csv).toContain("7.00,USD,7.00");

    const campaignCsv = await (await api("GET", "/api/reports/campaigns.csv?from=2026-01-01&to=2026-02-28")).text();
    const euroLine = campaignCsv.split("\n").find((line) => line.startsWith("EuroOffer"));
    expect(euroLine).toContain("10.00 EUR + 3.00 USD");
    expect(euroLine).not.toContain("13.00");

    const stats = await json<{
      totals: { revenue_cents: number; revenue_by_currency: Record<string, number> };
      affiliates: Array<{ revenue_by_currency: Record<string, number> }>;
    }>(await api("GET", `/api/programs/${euro.program.id}/stats`));
    expect(stats.totals.revenue_by_currency).toEqual({ EUR: 1000, USD: 300 });
    expect(stats.totals.revenue_cents).not.toBe(1300);
    expect(stats.affiliates[0]?.revenue_by_currency).toEqual({ EUR: 1000, USD: 300 });
  });

  it("keeps the stored payout and currency on outgoing postbacks when a deal fills revenue", async () => {
    const sent: string[] = [];
    fetchMock.activate();
    fetchMock
      .get("https://source.example.com")
      .intercept({
        path: (path) => {
          sent.push(path);
          return true;
        },
      })
      .reply(200, "ok")
      .persist();
    try {
      const { program, offer, affiliate } = await setup("Source YesPlay");
      const source = await env.DB.prepare("SELECT traffic_source_id AS id FROM programs WHERE id = ?")
        .bind(program.id)
        .first<{ id: string }>();
      await post("/api/postbacks", {
        traffic_source_id: source!.id,
        url: "https://source.example.com/pb?p={payout}&c={currency}",
      });
      await post(`/api/entities/offers/${offer.id}/deals`, {
        event_type: "ftd",
        amount_cents: 1500,
        currency: "EUR",
        effective_from: "2026-01-01",
        note: "15 EUR per FTD",
      });
      const clickId = await click(affiliate.code, "source-banner");
      const incoming = await postback(`cnv_id=${clickId}&event=ftd&payout=0`);
      expect(incoming.conversion.amount_cents).toBe(0);
      expect(incoming.conversion.currency).toBe("USD");

      await vi.waitFor(() => expect(sent).toHaveLength(1));
      const url = new URL(`https://source.example.com${sent[0]}`);
      expect(url.searchParams.get("p")).toBe("0");
      expect(url.searchParams.get("c")).toBe("USD");

      const row = await grouped(program.id, rangeQuery(await clickTime(clickId)));
      expect(row.revenue_by_currency).toEqual({ EUR: 1500 });
    } finally {
      fetchMock.deactivate();
    }
  });

  it("uses the Madeira calendar day, so a late UTC conversion can fall on the next deal", async () => {
    const { program, offer, affiliate } = await setup("Summer YesPlay");
    const late = await click(affiliate.code, "summer");
    const early = await click(affiliate.code, "summer");
    await postback(`cnv_id=${late}&event=ftd`);
    await postback(`cnv_id=${early}&event=ftd`);
    localWaeUpdateClickCreatedAt(late, at("2026-07-15T23:30:00Z"));
    await env.DB.prepare("UPDATE converted_clicks SET created_at = ? WHERE id = ?").bind(at("2026-07-15T23:30:00Z"), late).run();
    await env.DB.prepare("UPDATE conversions SET created_at = ? WHERE click_id = ?")
      .bind(at("2026-07-15T23:30:00Z"), late)
      .run();
    localWaeUpdateClickCreatedAt(early, at("2026-07-15T22:30:00Z"));
    await env.DB.prepare("UPDATE converted_clicks SET created_at = ? WHERE id = ?").bind(at("2026-07-15T22:30:00Z"), early).run();
    await env.DB.prepare("UPDATE conversions SET created_at = ? WHERE click_id = ?")
      .bind(at("2026-07-15T22:30:00Z"), early)
      .run();
    await post(`/api/entities/offers/${offer.id}/deals`, {
      event_type: "ftd",
      amount_cents: 1500,
      currency: "USD",
      effective_from: "2026-07-16",
    });

    const row = await grouped(program.id, "&from=2026-07-01&to=2026-07-31");
    expect(row.revenue_by_currency).toEqual({ USD: 1500 });

    const dates = await json<{ rows: Array<{ key: string | null; revenue_by_currency: Record<string, number> }> }>(
      await api("GET", `/api/reports/grouped?by=date&campaign_id=${program.id}&from=2026-07-01&to=2026-07-31`),
    );
    const days = Object.fromEntries(dates.rows.map((day) => [day.key, day.revenue_by_currency]));
    expect(days["2026-07-16"]).toEqual({ USD: 1500 });
    expect(days["2026-07-15"]?.USD ?? 0).toBe(0);
  });

  it("keeps the brand deal when one of its offers is deleted", async () => {
    const { brand } = await post<{ brand: { id: string } }>("/api/entities/brands", { name: "Unused brand" });
    const { offer } = await post<{ offer: { id: string } }>("/api/entities/offers", {
      name: "Unused",
      url: "https://unused.example/offer",
      payout_cents: 0,
      brand_id: brand.id,
    });
    await post(`/api/entities/brands/${brand.id}/deals`, {
      event_type: "registration",
      amount_cents: 100,
      currency: "EUR",
      effective_from: "2026-01-01",
    });
    const removed = await api("DELETE", `/api/entities/offers/${offer.id}`);
    expect(removed.status).toBe(200);
    const left = await env.DB.prepare("SELECT COUNT(*) AS n FROM deals WHERE brand_id = ?")
      .bind(brand.id)
      .first<{ n: number }>();
    expect(left?.n).toBe(1);
    const blocked = await api("DELETE", `/api/entities/brands/${brand.id}`);
    expect(blocked.status).toBe(200);
    const gone = await env.DB.prepare("SELECT COUNT(*) AS n FROM deals WHERE brand_id = ?")
      .bind(brand.id)
      .first<{ n: number }>();
    expect(gone?.n).toBe(0);
  });

  it("prices a direct destination campaign from the shared brand deal and hints when nothing is linked", async () => {
    const { brand } = await post<{ brand: { id: string } }>("/api/entities/brands", { name: "YesPlay Direct" });
    const and = await post<{ offer: { id: string } }>("/api/entities/offers", {
      name: "YesPlay AND",
      url: "https://track.example/y9fnhxx4e?click_id={click_id}",
      payout_cents: 1500,
      brand_id: brand.id,
    });
    const dsk = await post<{ offer: { id: string } }>("/api/entities/offers", {
      name: "YesPlay DSK",
      url: "https://track.example/ysrbgh8c2",
      payout_cents: 1500,
      brand_id: brand.id,
    });
    await post(`/api/entities/brands/${brand.id}/deals`, {
      event_type: "ftd",
      amount_cents: 1500,
      currency: "USD",
      effective_from: "2026-12-01",
      note: "YesPlay $15 per FTD",
    });

    const matched = await post<{ program: { id: string; offer_id: string | null; offer_locked: number } }>("/api/programs", {
      name: "yesplay_and_direct",
      destination_url: "https://track.example/y9fnhxx4e?sub={clickid}",
    });
    expect(matched.program.offer_id).toBe(and.offer.id);
    expect(matched.program.offer_locked).toBe(0);
    const { affiliate } = await post<{ affiliate: { code: string } }>(`/api/programs/${matched.program.id}/affiliates`, {
      name: "Direct",
    });
    const clickId = await click(affiliate.code, "direct-banner");
    const incoming = await postback(`cnv_id=${clickId}&event=ftd&payout=0`);
    expect(incoming.conversion.amount_cents).toBe(0);
    const matchedAt = await clickTime(clickId);
    const row = await grouped(matched.program.id, rangeQuery(matchedAt));
    expect(row.revenue_by_currency).toEqual({ USD: 1500 });

    const typo = await post<{ program: { id: string; offer_id: string | null } }>("/api/programs", {
      name: "yesplay_and_copy",
      destination_url: "https://track.example/ysrbgh8c2r",
    });
    expect(typo.program.offer_id).toBeNull();
    const typoAffiliate = await post<{ affiliate: { code: string } }>(`/api/programs/${typo.program.id}/affiliates`, {
      name: "Typo",
    });
    const typoClick = await click(typoAffiliate.affiliate.code, "typo-banner");
    expect((await postback(`cnv_id=${typoClick}&event=ftd&payout=0`)).conversion.amount_cents).toBe(0);
    const typoAt = await clickTime(typoClick);
    const open = await grouped(typo.program.id, rangeQuery(typoAt));
    expect(open.metrics.revenue_cents).toBe(0);
    const campaigns = await json<{
      campaigns: Array<{ id: string; revenue_hint: string | null; revenue_by_currency: Record<string, number> }>;
    }>(await api("GET", `/api/reports/campaigns?${reportRange(matchedAt, typoAt)}`));
    expect(campaigns.campaigns.find((campaign) => campaign.id === typo.program.id)?.revenue_hint).toBe("no_brand");

    const chosen = await api("PATCH", `/api/programs/${typo.program.id}`, {
      offer_id: dsk.offer.id,
      offer_locked: 1,
    });
    expect(chosen.status).toBe(200);
    const priced = await grouped(typo.program.id, rangeQuery(typoAt));
    expect(priced.revenue_by_currency).toEqual({ USD: 1500 });
    const after = await json<{
      campaigns: Array<{ id: string; revenue_hint: string | null }>;
    }>(await api("GET", `/api/reports/campaigns?${reportRange(matchedAt, typoAt)}`));
    expect(after.campaigns.find((campaign) => campaign.id === typo.program.id)?.revenue_hint).toBeNull();

    const shared = await post<{ offer: { id: string } }>("/api/entities/offers", {
      name: "YesPlay IOS",
      url: "https://track.example/yavzamcgc",
      payout_cents: 0,
      brand_id: brand.id,
    });
    const ios = await post<{ program: { id: string; offer_id: string | null } }>("/api/programs", {
      name: "yesplay_ios_direct",
      destination_url: "https://track.example/yavzamcgc/",
    });
    expect(ios.program.offer_id).toBe(shared.offer.id);

    const cleared = await post<{ program: { id: string; offer_id: string | null; offer_locked: number } }>("/api/programs", {
      name: "yesplay_and_none",
      destination_url: "https://track.example/y9fnhxx4e?sub={clickid}",
      offer_locked: 1,
      offer_id: null,
    });
    expect(cleared.program.offer_id).toBeNull();
    expect(cleared.program.offer_locked).toBe(1);
    const noneAffiliate = await post<{ affiliate: { code: string } }>(`/api/programs/${cleared.program.id}/affiliates`, {
      name: "None",
    });
    const noneClick = await click(noneAffiliate.affiliate.code, "none-banner");
    expect((await postback(`cnv_id=${noneClick}&event=ftd&payout=0`)).conversion.amount_cents).toBe(0);
    const noneAt = await clickTime(noneClick);
    const unpriced = await grouped(cleared.program.id, rangeQuery(noneAt));
    expect(unpriced.metrics.revenue_cents).toBe(0);
    expect(unpriced.revenue_by_currency.USD ?? 0).toBe(0);
    const noneLog = await json<{
      conversions: Array<{ revenue_cents: number; revenue_currency: string; amount_cents: number }>;
    }>(await api("GET", `/api/programs/${cleared.program.id}/conversions?${reportRange(noneAt)}`));
    expect(noneLog.conversions[0]?.amount_cents).toBe(0);
    expect(noneLog.conversions[0]?.revenue_cents).toBe(0);
    const noneCsv = await (
      await api("GET", `/api/reports/conversions.csv?program_id=${cleared.program.id}&${reportRange(noneAt)}`)
    ).text();
    expect(noneCsv).toContain("0.00,USD,0.00");
    const noneCreatives = await json<{ rows: Array<{ creative: string | null; revenue_cents: number }> }>(
      await api("GET", `/api/reports/creatives?campaign_id=${cleared.program.id}&${reportRange(noneAt)}`),
    );
    expect(noneCreatives.rows.find((row) => row.creative === "none-banner")?.revenue_cents ?? 0).toBe(0);
    const noneCampaigns = await json<{
      campaigns: Array<{ id: string; revenue_hint: string | null; revenue_by_currency: Record<string, number> }>;
    }>(await api("GET", `/api/reports/campaigns?${reportRange(matchedAt, typoAt, noneAt)}`));
    const noneRow = noneCampaigns.campaigns.find((campaign) => campaign.id === cleared.program.id);
    expect(noneRow?.revenue_hint).toBe("no_brand");
    expect(noneRow?.revenue_by_currency.USD ?? 0).toBe(0);

    const stillMatched = await grouped(matched.program.id, rangeQuery(matchedAt));
    expect(stillMatched.revenue_by_currency).toEqual({ USD: 1500 });
  });

  it("applies revenue share % and hybrid FTD + RS % without mixing currencies", async () => {
    const rsOnly = await setup("RS Only");
    await post(`/api/entities/offers/${rsOnly.offer.id}/deals`, {
      event_type: "revshare",
      amount_cents: 0,
      currency: "USD",
      revshare_bps: 2500,
      effective_from: "2026-01-01",
      note: "25% RS",
    });
    const sameRs = await api("POST", `/api/entities/offers/${rsOnly.offer.id}/deals`, {
      event_type: "revshare",
      amount_cents: 0,
      currency: "USD",
      revshare_bps: 2500,
      effective_from: "2026-01-01",
    });
    expect(sameRs.status).toBe(409);
    expect(await json<{ error: string }>(sameRs)).toEqual({
      error: "This deal is already active from 2026-01-01",
    });
    const depositClick = await click(rsOnly.affiliate.code, "rs-banner");
    expect((await postback(`cnv_id=${depositClick}&event=deposit&payout=100`)).conversion.amount_cents).toBe(10000);
    const zeroShare = await click(rsOnly.affiliate.code, "rs-banner");
    expect((await postback(`cnv_id=${zeroShare}&event=deposit&payout=0`)).conversion.amount_cents).toBe(0);
    const rsRow = await grouped(
      rsOnly.program.id,
      rangeQuery(await clickTime(depositClick), await clickTime(zeroShare)),
    );
    expect(rsRow.revenue_by_currency).toEqual({ USD: 2500 });

    const hybrid = await setup("Hybrid YesPlay");
    await post(`/api/entities/offers/${hybrid.offer.id}/deals`, {
      event_type: "ftd",
      amount_cents: 1500,
      currency: "USD",
      revshare_bps: 3000,
      effective_from: "2026-01-01",
      note: "$15 FTD + 30% RS",
    });
    const ftdWithAmount = await click(hybrid.affiliate.code, "hyb");
    expect((await postback(`cnv_id=${ftdWithAmount}&event=ftd&payout=50`)).conversion.amount_cents).toBe(5000);
    const ftdZero = await click(hybrid.affiliate.code, "hyb");
    expect((await postback(`cnv_id=${ftdZero}&event=ftd&payout=0`)).conversion.amount_cents).toBe(0);
    const laterDeposit = await click(hybrid.affiliate.code, "hyb");
    expect((await postback(`cnv_id=${laterDeposit}&event=deposit&payout=200`)).conversion.amount_cents).toBe(20000);
    const mismatch = await click(hybrid.affiliate.code, "hyb");
    expect(
      (await postback(`cnv_id=${mismatch}&event=ftd&payout=40&cnv_currency=EUR`)).conversion.amount_cents,
    ).toBe(4000);

    const hybridAt = [
      await clickTime(ftdWithAmount),
      await clickTime(ftdZero),
      await clickTime(laterDeposit),
      await clickTime(mismatch),
    ];
    const hybridRow = await grouped(hybrid.program.id, rangeQuery(...hybridAt));
    // FTD $50 → $15 + 30%*$50 = $30; FTD $0 → $15; deposit $200 → 30% = $60; FTD EUR mismatch → $15 only.
    expect(hybridRow.revenue_by_currency).toEqual({ USD: 3000 + 1500 + 6000 + 1500 });
    expect(hybridRow.revenue_by_currency.EUR ?? 0).toBe(0);

    const history = await json<{
      deals: Array<{ event_type: string; amount_cents: number; revshare_bps: number | null }>;
    }>(await api("GET", `/api/entities/offers/${hybrid.offer.id}/deals`));
    expect(history.deals[0]).toMatchObject({
      event_type: "ftd",
      amount_cents: 1500,
      revshare_bps: 3000,
    });

    const raised = await post<{
      deal: { amount_cents: number; revshare_bps: number | null; effective_from: string };
      closed: { effective_to: string | null; revshare_bps: number | null } | null;
    }>(`/api/entities/offers/${hybrid.offer.id}/deals`, {
      event_type: "ftd",
      amount_cents: 2000,
      currency: "USD",
      revshare_bps: 2500,
      effective_from: "2026-06-01",
    });
    expect(raised.closed?.effective_to).toBe("2026-05-31");
    expect(raised.closed?.revshare_bps).toBe(3000);
    expect(raised.deal).toMatchObject({ amount_cents: 2000, revshare_bps: 2500, effective_from: "2026-06-01" });

    const afterRaise = await click(hybrid.affiliate.code, "hyb");
    await postback(`cnv_id=${afterRaise}&event=ftd&payout=0`);
    const juneAt = at("2026-06-15T12:00:00Z");
    localWaeUpdateClickCreatedAt(afterRaise, juneAt);
    await env.DB.prepare("UPDATE converted_clicks SET created_at = ? WHERE id = ?")
      .bind(juneAt, afterRaise)
      .run();
    await env.DB.prepare("UPDATE conversions SET created_at = ? WHERE click_id = ?")
      .bind(juneAt, afterRaise)
      .run();
    const june = await grouped(hybrid.program.id, rangeQuery(juneAt));
    expect(june.revenue_by_currency).toEqual({ USD: 2000 });

    const cpaOnly = await setup("CPA Still Wins");
    await post(`/api/entities/offers/${cpaOnly.offer.id}/deals`, {
      event_type: "ftd",
      amount_cents: 1500,
      currency: "USD",
      effective_from: "2026-01-01",
    });
    const explicit = await click(cpaOnly.affiliate.code, "cpa");
    expect((await postback(`cnv_id=${explicit}&event=ftd&payout=7`)).conversion.amount_cents).toBe(700);
    const missing = await click(cpaOnly.affiliate.code, "cpa");
    expect((await postback(`cnv_id=${missing}&event=ftd`)).conversion.amount_cents).toBe(0);
    const cpaRow = await grouped(
      cpaOnly.program.id,
      rangeQuery(await clickTime(explicit), await clickTime(missing)),
    );
    expect(cpaRow.revenue_by_currency).toEqual({ USD: 700 + 1500 });

    const regBlocked = await api("POST", `/api/entities/offers/${cpaOnly.offer.id}/deals`, {
      event_type: "registration",
      amount_cents: 500,
      currency: "USD",
      revshare_bps: 1000,
      effective_from: "2026-02-01",
    });
    expect(regBlocked.status).toBe(400);
  });

  it("looks up a conversion brand by click primary key and does not scan campaign clicks for the list hint", async () => {
    const hint = campaignListBrandIdSql();
    expect(hint).toContain("offer_locked = 0");
    expect(hint).not.toMatch(/\b(clicks|conversions)\b/i);
    const hintPlan = JSON.stringify(
      await env.DB.prepare(`EXPLAIN QUERY PLAN SELECT ${hint} AS revenue_brand_id FROM programs p WHERE p.id = ?`)
        .bind("prg_plan")
        .raw(),
    );
    expect(hintPlan).not.toContain("idx_clicks_program");
    expect(hintPlan).not.toMatch(/SCAN (ck|clicks|c)\b/);

    const revenue = conversionBrandIdSql("cv");
    expect(revenue).toContain("cl.id = cv.click_id");
    expect(revenue).toContain("pr.offer_locked = 0");
    const revenuePlan = JSON.stringify(
      await env.DB.prepare(`EXPLAIN QUERY PLAN SELECT ${revenue} AS brand_id FROM conversions cv WHERE cv.id = ?`)
        .bind("cv_plan")
        .raw(),
    );
    expect(revenuePlan).toContain("sqlite_autoindex_converted_clicks_1");
    expect(revenuePlan).not.toContain("idx_clicks_program");

    const bidding = conversionBrandIdSql("conv");
    expect(bidding).toContain("cl.id = conv.click_id");
    const biddingPlan = JSON.stringify(
      await env.DB.prepare(`EXPLAIN QUERY PLAN SELECT ${bidding} AS brand_id FROM conversions conv WHERE conv.id = ?`)
        .bind("cv_bid")
        .raw(),
    );
    expect(biddingPlan).toContain("sqlite_autoindex_converted_clicks_1");
    expect(biddingPlan).not.toContain("idx_clicks_program");

    const path = await setup("Locked none path");
    await post(`/api/entities/brands/${path.brand.id}/deals`, {
      event_type: "ftd",
      amount_cents: 1500,
      currency: "USD",
      effective_from: "2026-12-01",
    });
    const locked = await api("PATCH", `/api/programs/${path.program.id}`, { offer_locked: 1, offer_id: null });
    expect(locked.status).toBe(200);
    const pathClick = await click(path.affiliate.code, "path-banner");
    expect((await postback(`cnv_id=${pathClick}&event=ftd&payout=0`)).conversion.amount_cents).toBe(0);
    const pathRow = await grouped(path.program.id, rangeQuery(await clickTime(pathClick)));
    expect(pathRow.revenue_by_currency).toEqual({ USD: 1500 });
  });
});
