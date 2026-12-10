import { env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import {
  finalizeCost,
  formatMoneyTotalsPlain,
  combinedRoi,
  euroProfit,
  likeCurrencyProfit,
  normalizeCurrency,
  singleCurrencyCode,
} from "../shared/currency";
import { formatMoney, formatMoneyTotals, formatProfit } from "../src/lib/api";
import { BROWSER_HEADERS, registerTestUser } from "./helpers";
import migration from "../migrations/0038_traffic_source_currency.sql?raw";
import spendCurrencyMigration from "../migrations/0040_daily_stats_currency.sql?raw";
import { initSql } from "./schema";

describe("currency labels", () => {
  it("accepts ISO codes and rejects everything else", () => {
    expect(normalizeCurrency("eur")).toBe("EUR");
    expect(normalizeCurrency(" USD ")).toBe("USD");
    expect(normalizeCurrency("US")).toBeNull();
    expect(normalizeCurrency("EURO")).toBeNull();
    expect(normalizeCurrency(840)).toBeNull();
  });

  it("does not add different currencies into one total", () => {
    const mixed = finalizeCost({ EUR: 2275.4, USD: 7771.2 });
    expect(mixed.cost_currency).toBeNull();
    expect(mixed.cost_cents).toBe(0);
    expect(mixed.cost_by_currency).toEqual({ EUR: 2275, USD: 7771 });
    expect(formatMoneyTotalsPlain(mixed.cost_by_currency)).toBe("22.75 EUR + 77.71 USD");
    expect(singleCurrencyCode(mixed.cost_by_currency)).toBe("");

    const one = finalizeCost({ EUR: 2275 });
    expect(one.cost_currency).toBe("EUR");
    expect(one.cost_cents).toBe(2275);
    expect(formatMoneyTotalsPlain(one.cost_by_currency)).toBe("22.75");
    expect(singleCurrencyCode(one.cost_by_currency)).toBe("EUR");
  });

  it("formats mixed totals with each currency's symbol", () => {
    const by = { EUR: 2275, USD: 7771 };
    expect(formatMoneyTotals(by)).toBe(`${formatMoney(2275, "EUR")} + ${formatMoney(7771, "USD")}`);
    expect(formatMoneyTotals({ EUR: 2275 })).toBe(formatMoney(2275, "EUR"));
  });

  it("combines profit only when the currencies match", () => {
    expect(likeCurrencyProfit({ USD: 10000 }, { USD: 2500 }, "USD")).toEqual({
      profitBy: { USD: 7500 },
      roi: 300,
    });
    expect(likeCurrencyProfit({ USD: 10000 }, { EUR: 2500 }, "EUR")).toEqual({
      profitBy: null,
      roi: null,
    });
    expect(likeCurrencyProfit({ EUR: 5000, USD: 1000 }, { EUR: 2000, USD: 400 }, "USD")).toEqual({
      profitBy: { EUR: 3000, USD: 600 },
      roi: null,
    });
    // Imported spend can differ from click cost. ROI uses revenue minus profit.
    expect(combinedRoi({ USD: 6500 }, { USD: 8000 })).toBe(433.33);
    expect(combinedRoi({ EUR: 3000, USD: 600 }, { EUR: 5000, USD: 1000 })).toBeNull();
    expect(combinedRoi(null, { USD: 8000 })).toBeNull();
    // Converted EUR profit has no EUR revenue, so the total cannot rebuild one ROI.
    expect(combinedRoi({ EUR: 3045 }, { USD: 5000 })).toBeNull();
  });

  it("converts USD revenue and USD cost into EUR at each day's rate and does not invent one", () => {
    const rates = new Map([
      ["2026-12-01", { rate: 1.1, sourceDate: "2026-12-01" }],
      ["2026-12-03", { rate: 1.25, sourceDate: "2026-12-03" }],
    ]);
    expect(
      euroProfit({
        revenueBy: { USD: 1100 + 1250 },
        revenueByDay: [
          { date: "2026-12-01", currency: "USD", cents: 1100 },
          { date: "2026-12-03", currency: "USD", cents: 1250 },
        ],
        costBy: { EUR: 500 },
        costByDay: [],
        rates,
      }),
    ).toEqual({ profitBy: { EUR: 1000 + 1000 - 500 }, roi: 300 });

    // Dec 2 has no row. The latest earlier rate (Dec 1, 1.10) converts that day.
    const gap = euroProfit({
      revenueBy: { USD: 1100 },
      revenueByDay: [{ date: "2026-12-02", currency: "USD", cents: 1100 }],
      costBy: { EUR: 0 },
      costByDay: [],
      rates,
    });
    expect(gap).toEqual({ profitBy: { EUR: 1000 }, roi: null });

    // No rate anywhere: no euro profit, and the dollars are not left beside it.
    const none = euroProfit({
      revenueBy: { USD: 10000 },
      revenueByDay: [{ date: "2026-12-02", currency: "USD", cents: 10000 }],
      costBy: { EUR: 2500 },
      costByDay: [],
      rates: new Map(),
    });
    expect(none.profitBy).toBeNull();
    expect(none.roi).toBeNull();
    expect(formatProfit(none.profitBy)).toBe("—");
    expect(formatProfit({ EUR: 0 }, "USD")).toBe(formatMoney(0, "EUR"));

    // EUR revenue stays. Undated USD uses the newest loaded rate (Dec 3, 1.25).
    expect(
      euroProfit({
        revenueBy: { EUR: 1000, USD: 300 },
        revenueByDay: [],
        costBy: { EUR: 100 },
        costByDay: [],
        rates,
      }),
    ).toEqual({ profitBy: { EUR: 1000 + Math.round(300 / 1.25) - 100 }, roi: 1140 });

    // Same-currency USD is converted too. Both sides use Dec 1's rate.
    const usd = euroProfit({
      revenueBy: { USD: 4000 },
      revenueByDay: [{ date: "2026-12-01", currency: "USD", cents: 4000 }],
      costBy: { USD: 150 },
      costByDay: [{ date: "2026-12-01", currency: "USD", cents: 150 }],
      rates,
    });
    const usdCost = Math.round(150 / 1.1);
    const usdProfit = Math.round(4000 / 1.1) - usdCost;
    expect(usd).toEqual({
      profitBy: { EUR: usdProfit },
      roi: Math.round((usdProfit / usdCost) * 100 * 100) / 100,
    });

    // Cost days are converted separately. One rate on the $23.50 total would not be −€20.00.
    expect(
      euroProfit({
        revenueBy: {},
        revenueByDay: [],
        costBy: { USD: 1100 + 1250 },
        costByDay: [
          { date: "2026-12-01", currency: "USD", cents: 1100 },
          { date: "2026-12-03", currency: "USD", cents: 1250 },
        ],
        rates,
      }),
    ).toEqual({ profitBy: { EUR: -2000 }, roi: -100 });
  });

  it("migration defaults an existing traffic source to USD", async () => {
    expect(migration).toContain("ADD COLUMN currency TEXT NOT NULL DEFAULT 'USD'");
    await env.DB.exec(`
      DROP TABLE IF EXISTS traffic_sources_currency_probe;
      CREATE TABLE traffic_sources_currency_probe (id TEXT PRIMARY KEY, name TEXT NOT NULL);
      INSERT INTO traffic_sources_currency_probe (id, name) VALUES ('old', 'Adcash');
    `);
    const sql = migration
      .replaceAll("traffic_sources", "traffic_sources_currency_probe")
      .split("\n")
      .filter((line) => line.trim() && !line.trim().startsWith("--"))
      .join("\n");
    await env.DB.exec(sql);
    const row = await env.DB.prepare(
      "SELECT currency FROM traffic_sources_currency_probe WHERE id = 'old'",
    ).first<{ currency: string }>();
    expect(row?.currency).toBe("USD");
    await env.DB.exec("DROP TABLE traffic_sources_currency_probe");
  });
});

describe("traffic source currency on reports", () => {
  let headers: Record<string, string>;

  beforeAll(async () => {
    for (const statement of initSql.split(";").map((part) => part.trim()).filter(Boolean)) {
      await env.DB.prepare(statement).run();
    }
    ({ authHeaders: headers } = await registerTestUser());
  });

  async function source(name: string, currency: string, defaultCost: number) {
    const res = await SELF.fetch("http://localhost/api/entities/traffic-sources", {
      method: "POST",
      headers,
      body: JSON.stringify({ name, cost_type: "cpc", default_cost_cents: defaultCost, currency }),
    });
    expect(res.status).toBe(201);
    return (await res.json<{ traffic_source: { id: string; currency: string } }>()).traffic_source;
  }

  async function campaign(name: string, sourceId: string) {
    const res = await SELF.fetch("http://localhost/api/programs", {
      method: "POST",
      headers,
      body: JSON.stringify({
        name,
        destination_url: "https://merchant.example/offer",
        traffic_source_id: sourceId,
      }),
    });
    expect(res.status).toBe(201);
    const body = await res.json<{ program: { id: string }; convert_secret: string }>();
    const affiliateRes = await SELF.fetch(`http://localhost/api/programs/${body.program.id}/affiliates`, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: `${name} affiliate` }),
    });
    expect(affiliateRes.status).toBe(201);
    const affiliate = await affiliateRes.json<{ affiliate: { code: string } }>();
    const click = await SELF.fetch(`http://localhost/r/${affiliate.affiliate.code}`, {
      redirect: "manual",
      headers: BROWSER_HEADERS,
    });
    expect(click.status).toBe(302);
    return { ...body, code: affiliate.affiliate.code };
  }

  it("stores the source currency and labels cost and spend with it", async () => {
    const omitted = await SELF.fetch("http://localhost/api/entities/traffic-sources", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Default currency" }),
    });
    expect(omitted.status).toBe(201);
    expect((await omitted.json<{ traffic_source: { currency: string } }>()).traffic_source.currency).toBe("USD");

    const invalid = await SELF.fetch("http://localhost/api/entities/traffic-sources", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Bad currency", currency: "euro" }),
    });
    expect(invalid.status).toBe(400);

    const eur = await source("Adcash", "eur", 2275);
    expect(eur.currency).toBe("EUR");
    const usd = await source("PropellerAds", "USD", 7771);
    const eurCampaign = await campaign("EUR campaign", eur.id);
    const usdCampaign = await campaign("USD campaign", usd.id);

    const eurConvert = await SELF.fetch("http://localhost/api/v1/convert", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Program-Secret": eurCampaign.convert_secret },
      body: JSON.stringify({ order_id: `eur_${Date.now()}`, amount: 50, currency: "USD", affiliate_code: eurCampaign.code }),
    });
    expect(eurConvert.status).toBe(200);
    const usdConvert = await SELF.fetch("http://localhost/api/v1/convert", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Program-Secret": usdCampaign.convert_secret },
      body: JSON.stringify({ order_id: `usd_${Date.now()}`, amount: 80, currency: "USD", affiliate_code: usdCampaign.code }),
    });
    expect(usdConvert.status).toBe(200);

    const today = new Date().toISOString().slice(0, 10);
    const user = await env.DB.prepare("SELECT user_id FROM programs WHERE id = ?").bind(eurCampaign.program.id).first<{ user_id: string }>();
    await env.DB.prepare(
      `INSERT INTO traffic_source_daily_stats
       (id, user_id, program_id, traffic_source_id, date, external_campaign_id, impressions, spend_cents, origin, created_at, updated_at)
       VALUES ('stat_eur', ?, ?, ?, ?, 'ext', 10, 1500, 'api', ?, ?)`,
    )
      .bind(user!.user_id, eurCampaign.program.id, eur.id, today, Date.now(), Date.now())
      .run();
    await env.DB.prepare(
      `INSERT INTO fx_rates (rate_date, pair, rate, source_date, fetched_at) VALUES (?, 'EURUSD', 1.1, ?, ?)
       ON CONFLICT(rate_date, pair) DO UPDATE SET rate = excluded.rate, source_date = excluded.source_date`,
    )
      .bind(today, today, Date.now())
      .run();

    const report = await SELF.fetch("http://localhost/api/reports/campaigns", { headers });
    expect(report.status).toBe(200);
    const { campaigns } = await report.json<{
      campaigns: Array<{
        id: string;
        cost_currency: string | null;
        cost_by_currency: Record<string, number>;
        profit_by_currency: Record<string, number> | null;
        imported_spend_cents: number | null;
        spend_eur_cents: number | null;
        spend_usd_cents: number | null;
        spend_native: string | null;
        metrics: { cost_cents: number; profit_cents: number | null; roi: number | null };
      }>;
    }>();
    const eurRow = campaigns.find((row) => row.id === eurCampaign.program.id)!;
    const usdRow = campaigns.find((row) => row.id === usdCampaign.program.id)!;
    expect(eurRow.cost_currency).toBe("EUR");
    expect(eurRow.cost_by_currency).toEqual({ EUR: 2275 });
    expect(eurRow.metrics.cost_cents).toBe(2275);
    expect(eurRow.imported_spend_cents).toBe(1500);
    expect(eurRow.spend_native).toBe("EUR");
    expect(eurRow.spend_eur_cents).toBe(1500);
    expect(eurRow.spend_usd_cents).toBe(1650);
    expect(usdRow.spend_eur_cents).toBeNull();
    expect(usdRow.spend_usd_cents).toBeNull();
    // $50 at 1.10 is €45.45. Imported €15 replaces the click cost on that day.
    expect(eurRow.profit_by_currency).toEqual({ EUR: Math.round(5000 / 1.1) - 1500 });
    expect(eurRow.metrics.profit_cents).toBe(Math.round(5000 / 1.1) - 1500);
    expect(eurRow.metrics.roi).toBe(203);
    const groupedFx = await SELF.fetch(
      `http://localhost/api/reports/grouped?by=campaign&campaign_id=${eurCampaign.program.id}`,
      { headers },
    );
    expect(groupedFx.status).toBe(200);
    const groupedBody = await groupedFx.json<{
      rows: Array<{ profit_by_currency: Record<string, number> | null }>;
    }>();
    // Grouped rows subtract click cost, not imported spend.
    expect(groupedBody.rows[0]?.profit_by_currency).toEqual({ EUR: Math.round(5000 / 1.1) - 2275 });
    const trendsRes = await SELF.fetch(
      `http://localhost/api/reports/campaigns/${eurCampaign.program.id}/trends`,
      { headers },
    );
    const trendsBody = await trendsRes.json<{
      trends: Array<{ date: string; profit_by_currency: Record<string, number> | null }>;
    }>();
    expect(trendsBody.trends.find((point) => point.date === today)?.profit_by_currency).toEqual({
      EUR: Math.round(5000 / 1.1) - 1500,
    });
    expect(usdRow.cost_currency).toBe("USD");
    expect(usdRow.cost_by_currency).toEqual({ USD: 7771 });
    const usdEurCost = Math.round(7771 / 1.1);
    const usdEurProfit = Math.round(8000 / 1.1) - usdEurCost;
    expect(usdRow.profit_by_currency).toEqual({ EUR: usdEurProfit });
    expect(usdRow.metrics.profit_cents).toBe(usdEurProfit);
    expect(usdRow.metrics.roi).toBe(Math.round((usdEurProfit / usdEurCost) * 100 * 100) / 100);

    const grouped = await SELF.fetch("http://localhost/api/reports/grouped?by=bot", { headers });
    const { rows } = await grouped.json<{
      rows: Array<{ cost_currency: string | null; cost_by_currency: Record<string, number>; metrics: { cost_cents: number } }>;
    }>();
    const mixed = rows.find((row) => row.cost_by_currency.EUR && row.cost_by_currency.USD);
    expect(mixed?.cost_currency).toBeNull();
    expect(mixed?.metrics.cost_cents).toBe(0);
    expect(mixed?.cost_by_currency.EUR).toBe(2275);
    expect(mixed?.cost_by_currency.USD).toBe(7771);

    const csvRes = await SELF.fetch("http://localhost/api/reports/campaigns.csv", { headers });
    const csv = await csvRes.text();
    expect(csv).toContain("Cost currency");
    expect(csv).toContain("Spend EUR");
    expect(csv).toContain("Spend USD");
    const eurLine = csv.split("\n").find((line) => line.includes("EUR campaign"));
    expect(eurLine).toContain("15.00");
    expect(eurLine).toContain("16.50");
    expect(eurLine).toContain("EUR");
    expect(eurLine).not.toMatch(/,22\.75,USD,/);
  });

  it("labels PropellerAds imported spend with the source currency", async () => {
    const created = await SELF.fetch("http://localhost/api/sources/from-template", {
      method: "POST",
      headers,
      body: JSON.stringify({ template_id: "propellerads", name: "Propeller wallet" }),
    });
    expect(created.status).toBe(201);
    const { traffic_source } = await created.json<{ traffic_source: { id: string; currency: string } }>();
    expect(traffic_source.currency).toBe("USD");

    const made = await campaign("Propeller campaign", traffic_source.id);
    const convert = await SELF.fetch("http://localhost/api/v1/convert", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Program-Secret": made.convert_secret },
      body: JSON.stringify({
        order_id: `prop_${Date.now()}`,
        amount: 40,
        currency: "USD",
        affiliate_code: made.code,
      }),
    });
    expect(convert.status).toBe(200);

    const today = new Date().toISOString().slice(0, 10);
    const user = await env.DB.prepare("SELECT user_id FROM programs WHERE id = ?")
      .bind(made.program.id)
      .first<{ user_id: string }>();
    await env.DB.prepare(
      `INSERT INTO traffic_source_daily_stats
       (id, user_id, program_id, traffic_source_id, date, external_campaign_id, impressions, spend_cents, origin, created_at, updated_at)
       VALUES ('stat_prop', ?, ?, ?, ?, 'ext', 4, 150, 'api', ?, ?)`,
    )
      .bind(user!.user_id, made.program.id, traffic_source.id, today, Date.now(), Date.now())
      .run();
    await env.DB.prepare(
      `INSERT INTO fx_rates (rate_date, pair, rate, source_date, fetched_at) VALUES (?, 'EURUSD', 1.25, ?, ?)
       ON CONFLICT(rate_date, pair) DO UPDATE SET rate = excluded.rate, source_date = excluded.source_date`,
    )
      .bind(today, today, Date.now())
      .run();

    const report = await SELF.fetch("http://localhost/api/reports/campaigns", { headers });
    const { campaigns } = await report.json<{
      campaigns: Array<{
        id: string;
        cost_currency: string | null;
        imported_spend_cents: number | null;
        spend_eur_cents: number | null;
        spend_usd_cents: number | null;
        spend_native: string | null;
        profit_by_currency: Record<string, number> | null;
      }>;
    }>();
    const row = campaigns.find((item) => item.id === made.program.id)!;
    expect(row.cost_currency).toBe("USD");
    expect(row.imported_spend_cents).toBe(150);
    expect(row.spend_native).toBe("USD");
    expect(row.spend_usd_cents).toBe(150);
    expect(row.spend_eur_cents).toBe(120);
    expect(row.profit_by_currency).toEqual({ EUR: Math.round(4000 / 1.25) - Math.round(150 / 1.25) });

    const relabel = await SELF.fetch(`http://localhost/api/entities/traffic-sources/${traffic_source.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ currency: "EUR" }),
    });
    expect(relabel.status).toBe(200);
    const after = await SELF.fetch("http://localhost/api/reports/campaigns", { headers });
    const { campaigns: next } = await after.json<{
      campaigns: Array<{
        id: string;
        cost_currency: string | null;
        profit_by_currency: Record<string, number> | null;
        spend_eur_cents: number | null;
        spend_usd_cents: number | null;
        spend_native: string | null;
      }>;
    }>();
    const relabeled = next.find((item) => item.id === made.program.id)!;
    expect(relabeled.cost_currency).toBe("EUR");
    // $40 at 1.25 is €32. The imported 150 cents are now labeled EUR.
    expect(relabeled.profit_by_currency).toEqual({ EUR: Math.round(4000 / 1.25) - 150 });
    expect(relabeled.spend_native).toBe("EUR");
    expect(relabeled.spend_eur_cents).toBe(150);
    expect(relabeled.spend_usd_cents).toBe(188);
  });

  it("shows Adcash spend in EUR and PropellerAds spend in USD without adding them", async () => {
    const usd = await source("Adcash account still USD", "USD", 0);
    const eur = await source("Propeller account set to EUR", "EUR", 0);
    const adcashCampaign = await campaign("Adcash YesPlay AND", usd.id);
    const propellerCampaign = await campaign("Propeller YesPlay IOS", eur.id);
    const mixedCampaign = await campaign("Mixed wallets", usd.id);
    const day = "2026-12-05";
    const owner = await env.DB.prepare("SELECT user_id FROM programs WHERE id = ?")
      .bind(adcashCampaign.program.id)
      .first<{ user_id: string }>();
    const insert = async (
      id: string,
      programId: string,
      sourceId: string,
      externalId: string,
      cents: number,
      currency: string,
    ) => {
      await env.DB.prepare(
        `INSERT INTO traffic_source_daily_stats
         (id, user_id, program_id, traffic_source_id, date, external_campaign_id, impressions, spend_cents, currency, origin, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, 'api', 1, 1)`,
      )
        .bind(id, owner!.user_id, programId, sourceId, day, externalId, cents, currency)
        .run();
    };
    await insert("ad_yesplay", adcashCampaign.program.id, usd.id, "ad-1", 5059, "EUR");
    await insert("pp_yesplay", propellerCampaign.program.id, eur.id, "pp-1", 1624, "USD");
    await insert("mix_eur", mixedCampaign.program.id, usd.id, "mix-eur", 5059, "EUR");
    await insert("mix_usd", mixedCampaign.program.id, usd.id, "mix-usd", 1624, "USD");
    await env.DB.prepare(
      `INSERT INTO fx_rates (rate_date, pair, rate, source_date, fetched_at) VALUES (?, 'EURUSD', 1.16, ?, ?)
       ON CONFLICT(rate_date, pair) DO UPDATE SET rate = excluded.rate, source_date = excluded.source_date`,
    )
      .bind(day, day, Date.now())
      .run();

    const report = await SELF.fetch("http://localhost/api/reports/campaigns", { headers });
    expect(report.status).toBe(200);
    const { campaigns } = await report.json<{
      campaigns: Array<{
        id: string;
        cost_by_currency: Record<string, number>;
        imported_spend_cents: number | null;
        spend_eur_cents: number | null;
        spend_usd_cents: number | null;
        spend_native: string | null;
        spend_rates: unknown[];
      }>;
    }>();
    const adcash = campaigns.find((row) => row.id === adcashCampaign.program.id)!;
    const propeller = campaigns.find((row) => row.id === propellerCampaign.program.id)!;
    const mixed = campaigns.find((row) => row.id === mixedCampaign.program.id)!;

    expect(adcash.spend_native).toBe("EUR");
    expect(adcash.spend_eur_cents).toBe(5059);
    expect(adcash.spend_usd_cents).toBe(Math.round(5059 * 1.16));
    expect(adcash.spend_usd_cents).not.toBe(5059);
    expect(adcash.imported_spend_cents).toBe(5059);
    expect(adcash.cost_by_currency).toEqual({ USD: 0 });

    expect(propeller.spend_native).toBe("USD");
    expect(propeller.spend_usd_cents).toBe(1624);
    expect(propeller.spend_eur_cents).toBe(Math.round(1624 / 1.16));
    expect(propeller.cost_by_currency).toEqual({ EUR: 0 });

    expect(mixed.spend_native).toBeNull();
    expect(mixed.spend_rates).toEqual([]);
    expect(mixed.spend_eur_cents).toBe(5059);
    expect(mixed.spend_usd_cents).toBe(1624);
    expect(mixed.imported_spend_cents).toBeNull();
    expect(mixed.cost_by_currency).toEqual({ USD: 0 });
    expect((mixed.spend_eur_cents ?? 0) + (mixed.spend_usd_cents ?? 0)).not.toBe(mixed.cost_by_currency.USD);
  });

  it("converts each revenue day at its own rate", async () => {
    const eur = await source("Adcash two days", "EUR", 0);
    const made = await campaign("Two day profit", eur.id);
    const affiliate = await env.DB.prepare("SELECT id FROM affiliates WHERE program_id = ?")
      .bind(made.program.id)
      .first<{ id: string }>();
    const insert = async (id: string, day: string, cents: number) => {
      await env.DB.prepare(
        `INSERT INTO conversions (id, program_id, affiliate_id, order_id, amount_cents, status, currency, created_at)
         VALUES (?, ?, ?, ?, ?, 'approved', 'USD', ?)`,
      )
        .bind(id, made.program.id, affiliate!.id, id, cents, Date.parse(`${day}T12:00:00Z`))
        .run();
      await env.DB.prepare(
        `INSERT INTO fx_rates (rate_date, pair, rate, source_date, fetched_at) VALUES (?, 'EURUSD', ?, ?, ?)
         ON CONFLICT(rate_date, pair) DO UPDATE SET rate = excluded.rate, source_date = excluded.source_date`,
      )
        .bind(day, day === "2026-12-01" ? 1.1 : 1.25, day, Date.now())
        .run();
    };
    await insert("fx_day_1", "2026-12-01", 1100);
    await insert("fx_day_3", "2026-12-03", 1250);

    const report = await SELF.fetch(
      "http://localhost/api/reports/campaigns?from=2026-12-01&to=2026-12-03",
      { headers },
    );
    const { campaigns } = await report.json<{
      campaigns: Array<{ id: string; profit_by_currency: Record<string, number> | null }>;
    }>();
    const row = campaigns.find((item) => item.id === made.program.id)!;
    // 1100/1.10 + 1250/1.25 = 2000. One rate on the $23.50 total would not be €20.00.
    expect(row.profit_by_currency).toEqual({ EUR: 2000 });
    expect(row.profit_by_currency).not.toEqual({ EUR: Math.round((1100 + 1250) / 1.1) });
  });

  it("backfills the wallet currency and leaves the stored cents unchanged", async () => {
    expect(spendCurrencyMigration).toContain("ADD COLUMN currency TEXT");
    expect(spendCurrencyMigration).not.toMatch(/spend_cents\s*=/);
    const adcash = await source("Backfill Adcash", "USD", 0);
    const propeller = await source("Backfill Propeller", "EUR", 0);
    const adcashCampaign = await campaign("Backfill AND", adcash.id);
    const propellerCampaign = await campaign("Backfill IOS", propeller.id);
    const owner = await env.DB.prepare("SELECT user_id FROM programs WHERE id = ?")
      .bind(adcashCampaign.program.id)
      .first<{ user_id: string }>();
    const settings = async (sourceId: string, provider: string) => {
      await env.DB.prepare(
        `INSERT INTO traffic_source_settings
         (traffic_source_id, user_id, template, tokens, api_provider, api_key_sealed, updated_at)
         VALUES (?, ?, ?, '[]', ?, 'sealed', 1)`,
      )
        .bind(sourceId, owner!.user_id, provider, provider)
        .run();
    };
    await settings(adcash.id, "adcash");
    await settings(propeller.id, "propellerads");
    const stats = async (id: string, programId: string, sourceId: string, cents: number) => {
      await env.DB.prepare(
        `INSERT INTO traffic_source_daily_stats
         (id, user_id, program_id, traffic_source_id, date, external_campaign_id, impressions, spend_cents, origin, created_at, updated_at)
         VALUES (?, ?, ?, ?, '2026-12-05', 'ext', 1, ?, 'api', 1, 1)`,
      )
        .bind(id, owner!.user_id, programId, sourceId, cents)
        .run();
    };
    await stats("bf_ad", adcashCampaign.program.id, adcash.id, 5059);
    await stats("bf_pp", propellerCampaign.program.id, propeller.id, 1624);

    for (const statement of spendCurrencyMigration
      .split(";")
      .map((part) => part.trim())
      .filter((part) => part.startsWith("UPDATE"))) {
      await env.DB.prepare(statement).run();
    }

    const rows = await env.DB.prepare(
      "SELECT id, spend_cents, currency FROM traffic_source_daily_stats WHERE id IN ('bf_ad', 'bf_pp') ORDER BY id",
    ).all<{ id: string; spend_cents: number; currency: string }>();
    expect(rows.results).toEqual([
      { id: "bf_ad", spend_cents: 5059, currency: "EUR" },
      { id: "bf_pp", spend_cents: 1624, currency: "USD" },
    ]);
  });
});
