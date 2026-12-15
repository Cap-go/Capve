import { env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { aggregateSpend, conversionTitle, ecbRate, EMPTY_SPEND } from "../shared/spend-fx";
import { ensureEurUsdRates, previousIsoDay } from "../worker/lib/fx";
import { registerTestUser } from "./helpers";
import { initSql } from "./schema";

const SATURDAY = "2026-12-05";
const FRIDAY = "2026-12-04";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("EUR/USD spend conversion", () => {
  const rates = new Map([
    ["2026-12-01", { rate: 1.1, sourceDate: "2026-12-01" }],
    [SATURDAY, { rate: 1.16, sourceDate: FRIDAY }],
  ]);

  it("converts each stats day and sums both columns across currencies", () => {
    const eur = aggregateSpend(
      [
        ["2026-12-01", 1000],
        [SATURDAY, 2000],
      ],
      "EUR",
      rates,
    );
    const usd = aggregateSpend([["2026-12-01", 1100]], "usd", rates);
    expect(eur).toMatchObject({ eur_cents: 3000, usd_cents: 1100 + 2320, native: "EUR" });
    expect(usd).toMatchObject({ eur_cents: 1000, usd_cents: 1100, native: "USD" });
    expect(eur.eur_cents! + usd.eur_cents!).toBe(4000);
    expect(eur.usd_cents! + usd.usd_cents!).toBe(4520);
    expect(eur.rates[1]).toEqual({ date: SATURDAY, source_date: FRIDAY, rate: 1.16 });
    expect(conversionTitle(eur.rates)).toContain("2026-12-05: 1 EUR = 1.16 USD (latest rate before that day, 2026-12-04)");
    expect(conversionTitle([eur.rates[1]!])).toBe("Converted at the ECB rate on 2026-12-04 (latest rate before 2026-12-05): 1 EUR = 1.16 USD.");
    expect(conversionTitle([])).toBe("");
  });

  it("converts at the 4-decimal rate shown in the tooltip, in date order", () => {
    expect(ecbRate(1.08015)).toBe(1.0802);
    const pair = aggregateSpend(
      [
        [SATURDAY, 50],
        ["2026-12-01", 100],
      ],
      "EUR",
      new Map([
        [SATURDAY, { rate: 1.08014, sourceDate: FRIDAY }],
        ["2026-12-01", { rate: 1.08015, sourceDate: "2026-12-01" }],
      ]),
    );
    expect(pair.rates.map((note) => note.date)).toEqual(["2026-12-01", SATURDAY]);
    expect(pair.rates.every((note) => note.rate === 1.0801 || note.rate === 1.0802)).toBe(true);
    expect(pair.usd_cents).toBe(Math.round(100 * 1.0802) + Math.round(50 * 1.0801));
    expect(conversionTitle([pair.rates[0]!])).toContain("1 EUR = 1.0802 USD");
  });

  it("keeps the native sum when a day has no rate and ignores other currencies", () => {
    const partial = aggregateSpend(
      [
        ["2026-12-01", 1000],
        ["2026-12-02", 500],
      ],
      "EUR",
      rates,
    );
    expect(partial).toEqual({ eur_cents: 1500, usd_cents: null, native: "EUR", rates: [] });
    expect(aggregateSpend([["2026-12-01", 1000]], "GBP", rates)).toEqual(EMPTY_SPEND);
    expect(aggregateSpend(null, "EUR", rates)).toEqual(EMPTY_SPEND);
  });

  it("sums the same cents per day that the CSV row and the KPI total add up", () => {
    const days: Array<[string, number]> = [
      ["2026-12-01", 1000],
      [SATURDAY, 2000],
    ];
    const together = aggregateSpend(days, "EUR", rates);
    const perDay = days.map(([date, cents]) => aggregateSpend([[date, cents]], "EUR", rates));
    expect(perDay.reduce((sum, pair) => sum + (pair.eur_cents ?? 0), 0)).toBe(together.eur_cents);
    expect(perDay.reduce((sum, pair) => sum + (pair.usd_cents ?? 0), 0)).toBe(together.usd_cents);
  });
});

describe("Frankfurter rate cache", () => {
  beforeAll(async () => {
    for (const statement of initSql.split(";").map((part) => part.trim()).filter(Boolean)) {
      await env.DB.prepare(statement).run();
    }
  });

  it("uses the previous business day for a weekend and fetches that day once", async () => {
    const calls: string[] = [];
    const fetchFn = async (input: RequestInfo) => {
      const url = String(input);
      calls.push(url);
      expect(url).toBe(`https://api.frankfurter.app/${SATURDAY}?from=EUR&to=USD`);
      return jsonResponse({ amount: 1, base: "EUR", date: FRIDAY, rates: { USD: 1.1642 } });
    };
    const first = await ensureEurUsdRates(env.DB, [SATURDAY], fetchFn);
    expect(first.get(SATURDAY)).toEqual({ rate: 1.1642, sourceDate: FRIDAY });
    const cached = await env.DB.prepare("SELECT rate_date, source_date, rate FROM fx_rates WHERE pair = 'EURUSD' AND rate_date = ?")
      .bind(SATURDAY)
      .first<{ rate_date: string; source_date: string; rate: number }>();
    expect(cached).toMatchObject({ source_date: FRIDAY, rate: 1.1642 });
    const friday = await env.DB.prepare("SELECT rate FROM fx_rates WHERE rate_date = ? AND pair = 'EURUSD'")
      .bind(FRIDAY)
      .first<{ rate: number }>();
    expect(friday?.rate).toBe(1.1642);

    const second = await ensureEurUsdRates(env.DB, [SATURDAY], fetchFn);
    expect(second.get(SATURDAY)?.rate).toBe(1.1642);
    expect(calls).toHaveLength(1);
  });

  it("walks back when the requested day is closed", async () => {
    const closed = "2026-11-28";
    expect(previousIsoDay(closed)).toBe("2026-11-27");
    const calls: string[] = [];
    const fetchFn = async (input: RequestInfo) => {
      const url = String(input);
      calls.push(url);
      if (url.includes("2026-11-28") || url.includes("2026-11-27")) return new Response("closed", { status: 404 });
      if (url.includes("2026-11-26")) return jsonResponse({ date: "2026-11-26", rates: { USD: 1.159 } });
      return new Response("no", { status: 404 });
    };
    const rates = await ensureEurUsdRates(env.DB, [closed], fetchFn);
    expect(rates.get(closed)).toEqual({ rate: 1.159, sourceDate: "2026-11-26" });
    expect(calls.map((url) => url.slice("https://api.frankfurter.app/".length, "https://api.frankfurter.app/".length + 10))).toEqual([
      "2026-11-28",
      "2026-11-27",
      "2026-11-26",
    ]);
    const again = await ensureEurUsdRates(env.DB, [closed], async () => {
      throw new Error("should use the cache");
    });
    expect(again.get(closed)?.sourceDate).toBe("2026-11-26");
  });

  it("fills a range from the latest rate on or before each day", async () => {
    const calls: string[] = [];
    const fetchFn = async (input: RequestInfo) => {
      const url = String(input);
      calls.push(url);
      if (url.includes("..")) {
        return jsonResponse({
          base: "EUR",
          start_date: "2026-11-16",
          end_date: "2026-11-20",
          rates: {
            "2026-11-16": { USD: 1.15 },
            "2026-11-17": { USD: 1.151 },
            "2026-11-18": { USD: 1.152 },
            "2026-11-19": { USD: 1.153 },
            "2026-11-20": { USD: 1.154 },
          },
        });
      }
      return new Response("no", { status: 404 });
    };
    const rates = await ensureEurUsdRates(env.DB, ["2026-11-20", "2026-11-21", "2026-11-22"], fetchFn);
    expect(rates.get("2026-11-20")).toEqual({ rate: 1.154, sourceDate: "2026-11-20" });
    expect(rates.get("2026-11-21")).toEqual({ rate: 1.154, sourceDate: "2026-11-20" });
    expect(rates.get("2026-11-22")).toEqual({ rate: 1.154, sourceDate: "2026-11-20" });
    expect(calls).toHaveLength(1);
  });

  it("replaces a weekday rate cached before the ECB published", async () => {
    const friday = "2026-12-11";
    const thursday = "2026-12-10";
    const morning = Date.parse("2026-12-11T09:00:00Z");
    const afternoon = Date.parse("2026-12-11T16:00:00Z");
    let published = false;
    const calls: string[] = [];
    const fetchFn = async (input: RequestInfo) => {
      calls.push(String(input));
      return jsonResponse(
        published
          ? { date: friday, rates: { USD: 1.17 } }
          : { date: thursday, rates: { USD: 1.16 } },
      );
    };
    const early = await ensureEurUsdRates(env.DB, [friday], fetchFn, morning);
    expect(early.get(friday)).toEqual({ rate: 1.16, sourceDate: thursday });
    published = true;
    const later = await ensureEurUsdRates(env.DB, [friday], fetchFn, afternoon);
    expect(later.get(friday)).toEqual({ rate: 1.17, sourceDate: friday });
    expect(calls).toHaveLength(2);
    const stored = await env.DB.prepare("SELECT source_date, rate FROM fx_rates WHERE pair = 'EURUSD' AND rate_date = ?")
      .bind(friday)
      .first<{ source_date: string; rate: number }>();
    expect(stored).toEqual({ source_date: friday, rate: 1.17 });
  });

  it("keeps a Saturday fallback on the following Monday", async () => {
    const saturday = "2026-12-12";
    const friday = "2026-12-11";
    const calls: string[] = [];
    const fetchFn = async () => {
      calls.push("fetch");
      return jsonResponse({ date: friday, rates: { USD: 1.171 } });
    };
    const first = await ensureEurUsdRates(env.DB, [saturday], fetchFn, Date.parse("2026-12-12T10:00:00Z"));
    expect(first.get(saturday)).toEqual({ rate: 1.171, sourceDate: friday });
    const monday = await ensureEurUsdRates(env.DB, [saturday], async () => {
      throw new Error("Saturday fallback is final");
    }, Date.parse("2026-12-14T10:00:00Z"));
    expect(monday.get(saturday)).toEqual({ rate: 1.171, sourceDate: friday });
    expect(calls).toHaveLength(1);
  });

  it("stops refetching an old weekday that never received its own rate", async () => {
    const friday = "2026-11-06";
    const thursday = "2026-11-05";
    const calls: string[] = [];
    const fetchFn = async () => {
      calls.push("fetch");
      return jsonResponse({ date: thursday, rates: { USD: 1.155 } });
    };
    const early = await ensureEurUsdRates(env.DB, [friday], fetchFn, Date.parse("2026-11-06T09:00:00Z"));
    expect(early.get(friday)).toEqual({ rate: 1.155, sourceDate: thursday });
    const later = await ensureEurUsdRates(env.DB, [friday], async () => {
      throw new Error("an old weekday fallback is final");
    }, Date.parse("2026-11-12T09:00:00Z"));
    expect(later.get(friday)).toEqual({ rate: 1.155, sourceDate: thursday });
    expect(calls).toHaveLength(1);
  });

  it("aborts in-flight and sequential Frankfurter fetches promptly when signal aborts", async () => {
    const controller = new AbortController();
    const calls: string[] = [];
    const fetchFn: typeof fetch = (input, init) => {
      calls.push(String(input));
      return new Promise((_, reject) => {
        if (init?.signal?.aborted) {
          reject(new DOMException("Aborted", "AbortError"));
          return;
        }
        init?.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("Aborted", "AbortError")),
          { once: true },
        );
      });
    };

    const pending = ensureEurUsdRates(
      env.DB,
      ["2026-09-14", "2026-09-15"],
      fetchFn,
      Date.parse("2026-09-20T00:00:00Z"),
      controller.signal,
    );
    await expect.poll(() => calls.length).toBe(1);
    controller.abort();
    const rates = await pending;
    expect(rates.size).toBe(0);
    // Must not start follow-up single-day fetches after the range fetch was aborted.
    expect(calls).toHaveLength(1);
  });
});

describe("stored spend converts without a resync", () => {
  let headers: Record<string, string>;

  beforeAll(async () => {
    for (const statement of initSql.split(";").map((part) => part.trim()).filter(Boolean)) {
      await env.DB.prepare(statement).run();
    }
    ({ authHeaders: headers } = await registerTestUser());
  });

  it("converts existing Adcash and Propeller rows, including a weekend day", async () => {
    const eurSource = await SELF.fetch("http://localhost/api/entities/traffic-sources", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Adcash history", currency: "EUR", cost_type: "cpc", default_cost_cents: 10 }),
    });
    const usdSource = await SELF.fetch("http://localhost/api/entities/traffic-sources", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Propeller history", currency: "USD", cost_type: "cpc", default_cost_cents: 20 }),
    });
    const eurId = (await eurSource.json<{ traffic_source: { id: string } }>()).traffic_source.id;
    const usdId = (await usdSource.json<{ traffic_source: { id: string } }>()).traffic_source.id;
    const eurCampaign = await SELF.fetch("http://localhost/api/programs", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Adcash Dec", destination_url: "https://merchant.example/a", traffic_source_id: eurId }),
    });
    const usdCampaign = await SELF.fetch("http://localhost/api/programs", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Propeller Dec", destination_url: "https://merchant.example/b", traffic_source_id: usdId }),
    });
    const eurProgram = (await eurCampaign.json<{ program: { id: string } }>()).program.id;
    const usdProgram = (await usdCampaign.json<{ program: { id: string } }>()).program.id;
    const owner = await env.DB.prepare("SELECT user_id FROM programs WHERE id = ?").bind(eurProgram).first<{ user_id: string }>();

    const days = [
      ["2026-12-01", 2275, 1.16, "2026-12-01"],
      ["2026-12-02", 1500, 1.161, "2026-12-02"],
      ["2026-12-03", 980, 1.162, "2026-12-03"],
      [FRIDAY, 3100, 1.163, FRIDAY],
      [SATURDAY, 1840, 1.163, FRIDAY],
    ] as const;
    for (const [date, cents, rate, sourceDate] of days) {
      await env.DB.prepare(
        `INSERT INTO traffic_source_daily_stats
         (id, user_id, program_id, traffic_source_id, date, external_campaign_id, impressions, spend_cents, origin, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, '', 1, ?, 'api', 1, 1)`,
      )
        .bind(`ad_${date}`, owner!.user_id, eurProgram, eurId, date, cents)
        .run();
      await env.DB.prepare(
        `INSERT INTO fx_rates (rate_date, pair, rate, source_date, fetched_at) VALUES (?, 'EURUSD', ?, ?, 1)
         ON CONFLICT(rate_date, pair) DO UPDATE SET rate = excluded.rate, source_date = excluded.source_date`,
      )
        .bind(date, rate, sourceDate)
        .run();
    }
    await env.DB.prepare(
      `INSERT INTO traffic_source_daily_stats
       (id, user_id, program_id, traffic_source_id, date, external_campaign_id, impressions, spend_cents, origin, created_at, updated_at)
       VALUES ('pp_sat', ?, ?, ?, ?, '', 1, 1200, 'api', 1, 1)`,
    )
      .bind(owner!.user_id, usdProgram, usdId, SATURDAY)
      .run();

    const report = await SELF.fetch("http://localhost/api/reports/campaigns", { headers });
    expect(report.status).toBe(200);
    const { campaigns } = await report.json<{
      campaigns: Array<{
        id: string;
        cost_by_currency: Record<string, number>;
        spend_eur_cents: number | null;
        spend_usd_cents: number | null;
        spend_native: string | null;
        spend_rates: Array<{ date: string; source_date: string; rate: number }>;
      }>;
    }>();
    const adcash = campaigns.find((row) => row.id === eurProgram)!;
    const propeller = campaigns.find((row) => row.id === usdProgram)!;
    const expectedUsd = days.reduce((sum, [, cents, rate]) => sum + Math.round(cents * rate), 0);
    expect(adcash.spend_native).toBe("EUR");
    expect(adcash.spend_eur_cents).toBe(2275 + 1500 + 980 + 3100 + 1840);
    expect(adcash.spend_usd_cents).toBe(expectedUsd);
    expect(adcash.spend_rates.find((note) => note.date === SATURDAY)).toEqual({
      date: SATURDAY,
      source_date: FRIDAY,
      rate: 1.163,
    });
    expect(adcash.cost_by_currency).toEqual({ EUR: 0 });
    expect(propeller.spend_native).toBe("USD");
    expect(propeller.spend_usd_cents).toBe(1200);
    expect(propeller.spend_eur_cents).toBe(Math.round(1200 / 1.163));
    expect(propeller.cost_by_currency).toEqual({ USD: 0 });
    expect(adcash.spend_eur_cents! + propeller.spend_eur_cents!).toBe(9695 + Math.round(1200 / 1.163));
    expect(adcash.spend_usd_cents! + propeller.spend_usd_cents!).toBe(expectedUsd + 1200);
  });
});
