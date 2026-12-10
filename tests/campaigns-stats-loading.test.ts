import { env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { groupedClickQuery, groupedConvertedQuery, importedDayClickCostQuery, importedDayCpaQuery } from "../worker/db/reports";
import { registerTestUser } from "./helpers";
import { initSql } from "./schema";

let authHeaders: Record<string, string>;

const DAY = 24 * 60 * 60 * 1000;
// Fixed UTC instants so range checks do not depend on the clock.
const OCT_20 = Date.UTC(2026, 9, 20, 12, 0, 0);
const NOV_02 = Date.UTC(2026, 10, 2, 15, 0, 0);
const NOV_10 = Date.UTC(2026, 10, 10, 8, 0, 0);
const NOV_23 = Date.UTC(2026, 10, 23, 18, 0, 0);
const NOV_25 = Date.UTC(2026, 10, 25, 9, 0, 0);
const RANGE_FROM = "2026-11-01";
const RANGE_TO = "2026-11-23";

async function json<T>(response: Response): Promise<T> {
  return response.json() as Promise<T>;
}

async function insertClicks(
  rows: Array<{ id: string; programId: string; affiliateId: string; createdAt: number; cost?: number }>,
) {
  // One row per statement. A single multi-row INSERT large enough for a month of
  // clicks crashes the local D1 runtime (workerd hash-index segfault).
  const batch = 40;
  for (let i = 0; i < rows.length; i += batch) {
    const slice = rows.slice(i, i + batch);
    await env.DB.batch(
      slice.map((row) =>
        env.DB.prepare(
          `INSERT INTO clicks (id, program_id, affiliate_id, created_at, is_unique, is_bot, cost_cents)
           VALUES (?, ?, ?, ?, 1, 0, ?)`,
        ).bind(row.id, row.programId, row.affiliateId, row.createdAt, row.cost ?? 25),
      ),
    );
  }
}

describe("campaign stats loading", () => {
  beforeAll(async () => {
    const statements = initSql
      .split(";")
      .map((part) => part.trim())
      .filter(Boolean);
    for (const statement of statements) {
      await env.DB.prepare(statement).run();
    }
    await env.DB.exec(`
      DELETE FROM visitor_assignments;
      DELETE FROM paths;
      DELETE FROM rotations;
      DELETE FROM conversions;
      DELETE FROM clicks;
      DELETE FROM affiliates;
      DELETE FROM offers;
      DELETE FROM landers;
      DELETE FROM traffic_sources;
      DELETE FROM groups;
      DELETE FROM programs;
      DELETE FROM auth_tokens;
      DELETE FROM users;
    `);
    ({ authHeaders } = await registerTestUser());
  });

  it("filters clicks by the requested range and buckets conversions on the postback day", async () => {
    const headers = authHeaders;
    const programRes = await SELF.fetch("http://localhost/api/programs", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Range Campaign", destination_url: "https://example.com/range" }),
    });
    const { program } = await json<{ program: { id: string } }>(programRes);
    const affiliateRes = await SELF.fetch(`http://localhost/api/programs/${program.id}/affiliates`, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Partner" }),
    });
    const { affiliate } = await json<{ affiliate: { id: string } }>(affiliateRes);

    await insertClicks([
      { id: "clk_out_before", programId: program.id, affiliateId: affiliate.id, createdAt: OCT_20 },
      { id: "clk_nov_02", programId: program.id, affiliateId: affiliate.id, createdAt: NOV_02 },
      { id: "clk_nov_10", programId: program.id, affiliateId: affiliate.id, createdAt: NOV_10 },
      { id: "clk_nov_23", programId: program.id, affiliateId: affiliate.id, createdAt: NOV_23 },
      { id: "clk_out_after", programId: program.id, affiliateId: affiliate.id, createdAt: NOV_25 },
    ]);

    // Click on Nov 2, postback arrives Nov 10. Counted on the postback day.
    // Click on Oct 20 (outside the range), postback arrives Nov 10. The click is
    // outside the campaign-list range; the trend still puts the lead on Nov 10.
    // Rejected postback must not count.
    await env.DB.prepare(
      `INSERT INTO conversions (id, program_id, affiliate_id, click_id, order_id, amount_cents, status, event, currency, created_at)
       VALUES
         ('cv_reg', ?, ?, 'clk_nov_02', 'ord_reg', 0, 'approved', 'registration', 'USD', ?),
         ('cv_ftd', ?, ?, 'clk_nov_02', 'ord_ftd', 5000, 'approved', 'ftd', 'USD', ?),
         ('cv_outside_click', ?, ?, 'clk_out_before', 'ord_out', 1000, 'approved', 'registration', 'USD', ?),
         ('cv_rejected', ?, ?, 'clk_nov_10', 'ord_rej', 9000, 'rejected', 'ftd', 'USD', ?)`,
    )
      .bind(
        program.id, affiliate.id, NOV_10,
        program.id, affiliate.id, NOV_23,
        program.id, affiliate.id, NOV_10,
        program.id, affiliate.id, NOV_10,
      )
      .run();

    // CPA is stored on the click. Two approved postbacks on clk_nov_02 must add it once.
    // The rejected click and the out-of-range click must not add theirs.
    await env.DB.prepare(
      "UPDATE clicks SET cpa_cost_cents = 40 WHERE id IN ('clk_nov_02', 'clk_nov_10', 'clk_out_before')",
    ).run();

    const reportRes = await SELF.fetch(
      `http://localhost/api/reports/campaigns?from=${RANGE_FROM}&to=${RANGE_TO}`,
      { headers },
    );
    expect(reportRes.status).toBe(200);
    const { campaigns } = await json<{
      campaigns: Array<{
        id: string;
        metrics: { clicks: number; leads: number; cost_cents: number; revenue_cents: number };
        events: Record<string, number>;
      }>;
    }>(reportRes);
    const row = campaigns.find((item) => item.id === program.id);
    expect(row).toBeTruthy();
    // Oct 20 and Nov 25 clicks are outside Nov 1–23. Three in-range clicks at 25 cents,
    // plus 40 cents of CPA on the one converted in-range click.
    expect(row!.metrics.clicks).toBe(3);
    expect(row!.metrics.cost_cents).toBe(115);
    // Nov 2 click converted (registration + ftd are one lead). Oct 20 click is outside
    // the range, so its in-range postback is not a campaign-list lead. Rejected is ignored.
    expect(row!.metrics.leads).toBe(1);
    // Event counts follow the postback timestamp, so the October click's November
    // registration is included even though that click is outside the click range.
    expect(row!.events.registration).toBe(2);
    expect(row!.events.ftd).toBe(1);
    expect(row!.metrics.revenue_cents).toBe(6000);

    const trendsRes = await SELF.fetch(
      `http://localhost/api/reports/campaigns/${program.id}/trends?from=${RANGE_FROM}&to=${RANGE_TO}`,
      { headers },
    );
    expect(trendsRes.status).toBe(200);
    const { trends } = await json<{
      trends: Array<{ date: string; clicks: number; leads: number; events: Record<string, number> }>;
    }>(trendsRes);
    const nov02 = trends.find((point) => point.date === "2026-11-02");
    const nov10 = trends.find((point) => point.date === "2026-11-10");
    const nov23 = trends.find((point) => point.date === "2026-11-23");
    expect(nov02?.clicks).toBe(1);
    expect(nov02?.leads).toBe(0);
    expect(nov10?.clicks).toBe(1);
    // Registrations posted on Nov 10: the in-range click and the October click.
    // The FTD for the Nov 2 click posted on Nov 23, so it is not on this day.
    expect(nov10?.leads).toBe(2);
    expect(nov10?.events.registration).toBe(2);
    expect(nov10?.events.ftd ?? 0).toBe(0);
    expect(nov23?.clicks).toBe(1);
    expect(nov23?.leads).toBe(1);
    expect(nov23?.events.ftd).toBe(1);
    expect(trends.some((point) => point.date === "2026-10-20" || point.date === "2026-11-25")).toBe(false);
  });

  it("replaces click cost only on imported days, including converted CPA once", async () => {
    const headers = authHeaders;
    const programRes = await SELF.fetch("http://localhost/api/programs", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Imported Days", destination_url: "https://example.com/imported" }),
    });
    const { program } = await json<{ program: { id: string } }>(programRes);
    const affiliateRes = await SELF.fetch(`http://localhost/api/programs/${program.id}/affiliates`, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Imported Partner" }),
    });
    const { affiliate } = await json<{ affiliate: { id: string } }>(affiliateRes);
    const owner = await env.DB.prepare("SELECT user_id FROM programs WHERE id = ?").bind(program.id).first<{ user_id: string }>();
    await env.DB.prepare(
      "INSERT INTO traffic_sources (id, user_id, name, cost_type, currency, created_at) VALUES ('ts_imp', ?, 'Imported', 'cpc', 'USD', 1)",
    ).bind(owner!.user_id).run();
    await insertClicks([
      { id: "imp_keep", programId: program.id, affiliateId: affiliate.id, createdAt: OCT_20, cost: 50 },
      { id: "imp_plain", programId: program.id, affiliateId: affiliate.id, createdAt: NOV_02, cost: 10 },
      { id: "imp_conv", programId: program.id, affiliateId: affiliate.id, createdAt: NOV_02, cost: 10 },
    ]);
    await env.DB.prepare("UPDATE clicks SET cpa_cost_cents = 40 WHERE id IN ('imp_plain', 'imp_conv')").run();
    await env.DB.prepare(
      `INSERT INTO conversions (id, program_id, affiliate_id, click_id, order_id, amount_cents, status, currency, created_at)
       VALUES ('cv_imp', ?, ?, 'imp_conv', 'ord_imp', 0, 'approved', 'USD', ?)`,
    ).bind(program.id, affiliate.id, NOV_02).run();
    await env.DB.prepare(
      `INSERT INTO traffic_source_daily_stats
         (id, user_id, program_id, traffic_source_id, date, impressions, spend_cents, currency, origin, created_at, updated_at)
       VALUES ('tss_imp', ?, ?, 'ts_imp', '2026-11-02', 1, 100, 'USD', 'api', 1, 1)`,
    ).bind(owner!.user_id, program.id).run();
    await env.DB.prepare(
      `INSERT INTO fx_rates (rate_date, pair, rate, source_date, fetched_at) VALUES ('2026-11-02', 'EURUSD', 1.1, '2026-11-02', ?)
       ON CONFLICT(rate_date, pair) DO UPDATE SET rate = excluded.rate, source_date = excluded.source_date`,
    ).bind(Date.now()).run();

    const scan = importedDayClickCostQuery(program.id, Date.UTC(2026, 10, 2), Date.UTC(2026, 10, 2, 23, 59, 59, 999));
    expect(scan.sql).toContain("c.created_at >=");
    expect(scan.sql).not.toContain("cpa_cost");
    const plan = JSON.stringify(await env.DB.prepare(`EXPLAIN QUERY PLAN ${scan.sql}`).bind(...scan.binds).raw());
    expect(plan).toContain("idx_clicks_program_created_stats");
    expect(plan).toContain("COVERING");

    const legacy = `SELECT strftime('%Y-%m-%d', c.created_at / 1000, 'unixepoch') AS day,
      COALESCE(SUM(CASE WHEN c.is_bot = 0 THEN COALESCE(c.cost_cents, 0) + COALESCE(c.cpa_cost_cents, 0) ELSE 0 END), 0) AS cost
      FROM clicks c WHERE c.program_id = ? GROUP BY day`;
    const legacyPlan = JSON.stringify(await env.DB.prepare(`EXPLAIN QUERY PLAN ${legacy}`).bind(program.id).raw());
    expect(legacyPlan).not.toContain("COVERING");

    const cpa = importedDayCpaQuery(program.id, Date.UTC(2026, 10, 2), Date.UTC(2026, 10, 2, 23, 59, 59, 999), undefined, "conversions");
    expect(cpa.sql).toContain("CROSS JOIN clicks cf ON cf.id = cv.click_id");
    expect(cpa.sql).toContain("cf.created_at >=");
    const cpaPlan = JSON.stringify(await env.DB.prepare(`EXPLAIN QUERY PLAN ${cpa.sql}`).bind(...cpa.binds).raw());
    expect(cpaPlan).toContain("idx_conversions_program_created");
    expect(cpaPlan).toContain("sqlite_autoindex_clicks_1");
    expect(cpaPlan).not.toContain("idx_clicks_program_created");

    const cpaSelective = importedDayCpaQuery(program.id, Date.UTC(2026, 10, 2), Date.UTC(2026, 10, 2, 23, 59, 59, 999), undefined, "clicks");
    expect(cpaSelective.sql).toContain("FROM clicks cf");
    expect(cpaSelective.sql).toContain("CROSS JOIN conversions cv ON cv.click_id = cf.id");
    const cpaSelectivePlan = JSON.stringify(await env.DB.prepare(`EXPLAIN QUERY PLAN ${cpaSelective.sql}`).bind(...cpaSelective.binds).raw());
    expect(cpaSelectivePlan).toContain("idx_clicks_program_created");
    expect(cpaSelectivePlan).toContain("idx_conversions_click");
    expect(cpaSelectivePlan).not.toContain("idx_conversions_program_created");

    const reportRes = await SELF.fetch("http://localhost/api/reports/campaigns", { headers });
    expect(reportRes.status).toBe(200);
    const { campaigns } = await json<{
      campaigns: Array<{
        id: string;
        metrics: { cost_cents: number; profit_cents: number; revenue_cents: number };
        imported_spend_cents: number | null;
      }>;
    }>(reportRes);
    const row = campaigns.find((item) => item.id === program.id)!;
    // October's 50 stays. November's click cost is 20 plus 40 of CPA on the converted click.
    // The unconverted click's CPA snapshot is not part of the report total, so it is not replaced.
    expect(row.metrics.cost_cents).toBe(110);
    expect(row.imported_spend_cents).toBe(100);
    expect(row.metrics.revenue_cents).toBe(0);
    // $1.00 imported on Nov 2 and the leftover $0.50 October click cost both convert at 1.10.
    expect(row.metrics.profit_cents).toBe(-(Math.round(100 / 1.1) + Math.round(50 / 1.1)));
  });

  it("aggregates a month of clicks from the stats index without a full scan", async () => {
    const headers = authHeaders;
    const programRes = await SELF.fetch("http://localhost/api/programs", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Volume Campaign", destination_url: "https://example.com/volume" }),
    });
    const { program } = await json<{ program: { id: string; user_id?: string } }>(programRes);
    const affiliateRes = await SELF.fetch(`http://localhost/api/programs/${program.id}/affiliates`, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Volume Partner" }),
    });
    const { affiliate } = await json<{ affiliate: { id: string } }>(affiliateRes);
    const owner = await env.DB.prepare("SELECT user_id FROM programs WHERE id = ?")
      .bind(program.id)
      .first<{ user_id: string }>();

    const inRange = 250_000;
    const outOfRange = 20_000;
    const rows: Array<{ id: string; programId: string; affiliateId: string; createdAt: number }> = [];
    const span = NOV_23 - Date.UTC(2026, 10, 1, 0, 0, 0);
    for (let i = 0; i < inRange; i++) {
      rows.push({
        id: `vol_${i}`,
        programId: program.id,
        affiliateId: affiliate.id,
        createdAt: Date.UTC(2026, 10, 1, 0, 0, 0) + Math.floor((i * span) / inRange),
      });
    }
    for (let i = 0; i < outOfRange; i++) {
      rows.push({
        id: `vol_out_${i}`,
        programId: program.id,
        affiliateId: affiliate.id,
        createdAt: OCT_20 + i * 1000,
      });
    }
    await insertClicks(rows);

    // A handful of in-range clicks convert, with the postback on a later day.
    await env.DB.prepare(
      `INSERT INTO conversions (id, program_id, affiliate_id, click_id, order_id, amount_cents, status, currency, created_at)
       VALUES ('cv_vol_0', ?, ?, 'vol_0', 'ord_vol_0', 100, 'approved', 'USD', ?),
              ('cv_vol_1', ?, ?, 'vol_1', 'ord_vol_1', 100, 'approved', 'USD', ?)`,
    )
      .bind(program.id, affiliate.id, NOV_10, program.id, affiliate.id, NOV_23)
      .run();

    const fromMs = Date.UTC(2026, 10, 1, 0, 0, 0);
    const toMs = Date.UTC(2026, 10, 23, 23, 59, 59, 999);
    const scan = groupedClickQuery(owner!.user_id, "campaign", { from: fromMs, to: toMs }, program.id);
    expect(scan.sql).not.toContain("conversions");
    expect(scan.sql).not.toContain("cpa_cost");
    expect(scan.sql).not.toMatch(/\bc\.id\b/);
    const plan = await env.DB.prepare(`EXPLAIN QUERY PLAN ${scan.sql}`).bind(...scan.binds).raw();
    const planText = JSON.stringify(plan);
    expect(planText).toContain("idx_clicks_program_created_stats");
    expect(planText).toContain("COVERING");
    expect(planText).not.toContain("SCAN c");
    expect(planText).not.toContain("SCAN clicks");
    expect(planText.toLowerCase()).not.toContain("correlated");

    const converted = groupedConvertedQuery(
      owner!.user_id,
      "campaign",
      { from: fromMs, to: toMs },
      program.id,
      "conversions",
    );
    expect(converted.sql).toContain("CROSS JOIN clicks cf ON cf.id = cv.click_id");
    expect(converted.sql).toContain("cv.program_id = cf.program_id");
    expect(converted.sql).not.toContain("FROM clicks c");
    const convertedPlan = await env.DB.prepare(`EXPLAIN QUERY PLAN ${converted.sql}`)
      .bind(...converted.binds)
      .raw();
    const convertedPlanText = JSON.stringify(convertedPlan);
    expect(convertedPlanText).toContain("idx_conversions_program_created");
    expect(convertedPlanText).toContain("sqlite_autoindex_clicks_1");
    expect(convertedPlanText).not.toContain("idx_clicks_program_created");
    expect(convertedPlanText).not.toContain("SCAN cf");
    expect(convertedPlanText).not.toContain("SCAN clicks");
    expect(convertedPlanText.toLowerCase()).not.toContain("correlated");

    const convertedSelective = groupedConvertedQuery(
      owner!.user_id,
      "campaign",
      { from: fromMs, to: toMs },
      program.id,
      "clicks",
    );
    expect(convertedSelective.sql).toContain("FROM clicks cf");
    expect(convertedSelective.sql).toContain("CROSS JOIN conversions cv ON cv.click_id = cf.id");
    const selectivePlanText = JSON.stringify(
      await env.DB.prepare(`EXPLAIN QUERY PLAN ${convertedSelective.sql}`)
        .bind(...convertedSelective.binds)
        .raw(),
    );
    expect(selectivePlanText).toContain("idx_clicks_program_created");
    expect(selectivePlanText).toContain("idx_conversions_click");
    expect(selectivePlanText).not.toContain("idx_conversions_program_created");
    expect(selectivePlanText).not.toContain("SCAN cf");
    expect(selectivePlanText).not.toContain("SCAN cv");

    const started = Date.now();
    const reportRes = await SELF.fetch(
      `http://localhost/api/reports/campaigns?from=${RANGE_FROM}&to=${RANGE_TO}`,
      { headers },
    );
    const duration = Date.now() - started;
    expect(reportRes.status).toBe(200);
    expect(duration).toBeLessThan(5_000);

    const { campaigns } = await json<{
      campaigns: Array<{ id: string; metrics: { clicks: number; leads: number; cost_cents: number } }>;
    }>(reportRes);
    const row = campaigns.find((item) => item.id === program.id);
    expect(row!.metrics.clicks).toBe(inRange);
    expect(row!.metrics.cost_cents).toBe(inRange * 25);
    expect(row!.metrics.leads).toBe(2);

    // One imported day must not make the all-time report scan every historical click.
    await env.DB.prepare(
      "INSERT INTO traffic_sources (id, user_id, name, cost_type, currency, created_at) VALUES ('ts_vol', ?, 'Volume', 'cpc', 'USD', 1)",
    ).bind(owner!.user_id).run();
    await env.DB.prepare(
      `INSERT INTO traffic_source_daily_stats
         (id, user_id, program_id, traffic_source_id, date, impressions, spend_cents, currency, origin, created_at, updated_at)
       VALUES ('tss_vol', ?, ?, 'ts_vol', '2026-11-02', 10, 100, 'USD', 'api', 1, 1)`,
    ).bind(owner!.user_id, program.id).run();
    await env.DB.prepare(
      `INSERT INTO fx_rates (rate_date, pair, rate, source_date, fetched_at) VALUES ('2026-11-02', 'EURUSD', 1.1, '2026-11-02', ?)
       ON CONFLICT(rate_date, pair) DO UPDATE SET rate = excluded.rate, source_date = excluded.source_date`,
    ).bind(Date.now()).run();

    const dayFrom = Date.UTC(2026, 10, 2);
    const dayTo = Date.UTC(2026, 10, 2, 23, 59, 59, 999);
    const bounded = importedDayClickCostQuery(program.id, dayFrom, dayTo);
    const boundedStarted = Date.now();
    await env.DB.prepare(bounded.sql).bind(...bounded.binds).all();
    const boundedMs = Date.now() - boundedStarted;

    const legacySql = `SELECT strftime('%Y-%m-%d', c.created_at / 1000, 'unixepoch') AS day,
      COALESCE(SUM(CASE WHEN c.is_bot = 0 THEN COALESCE(c.cost_cents, 0) + COALESCE(c.cpa_cost_cents, 0) ELSE 0 END), 0) AS cost
      FROM clicks c WHERE c.program_id = ? GROUP BY day`;
    const legacyStarted = Date.now();
    await env.DB.prepare(legacySql).bind(program.id).all();
    const legacyMs = Date.now() - legacyStarted;
    console.info(`[imported-day] one UTC day ${boundedMs}ms, full-program scan ${legacyMs}ms, ${inRange + outOfRange} clicks`);
    expect(boundedMs).toBeLessThan(legacyMs);

    const startedAll = Date.now();
    const [allTime, sessionRead] = await Promise.all([
      SELF.fetch("http://localhost/api/reports/campaigns", { headers }),
      env.DB.prepare("SELECT id FROM users WHERE id = ?").bind(owner!.user_id).first(),
    ]);
    expect(allTime.status).toBe(200);
    expect(sessionRead).toBeTruthy();
    expect(Date.now() - startedAll).toBeLessThan(8_000);
  }, 120_000);
});
