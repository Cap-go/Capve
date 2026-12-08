import { env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import {
  creativeCpaQuery,
  creativeClickCountQuery,
  creativeEventQuery,
  creativeIdClickQuery,
  creativeIdLookupQuery,
  creativeShadowClickQuery,
  networkCreativeClickQuery,
} from "../worker/db/creatives";
import { chunkWindows, CLICK_CHUNK_MS } from "../worker/db/reports";
import { registerTestUser } from "./helpers";
import { initSql } from "./schema";

let authHeaders: Record<string, string>;

const DAY = 24 * 60 * 60 * 1000;
const OCT_20 = Date.UTC(2026, 9, 20, 12, 0, 0);
const NOV_01 = Date.UTC(2026, 10, 1, 0, 0, 0);
const NOV_10 = Date.UTC(2026, 10, 10, 8, 0, 0);
const NOV_23 = Date.UTC(2026, 10, 23, 18, 0, 0);
const RANGE_FROM = "2026-11-01";
const RANGE_TO = "2026-11-23";
const CR_A = "cr_load_a";
const CR_B = "cr_load_b";

async function json<T>(response: Response): Promise<T> {
  return response.json() as Promise<T>;
}

function planTextOf(plan: unknown): string {
  return JSON.stringify(plan);
}

async function insertClicks(
  rows: Array<{
    id: string;
    programId: string;
    affiliateId: string;
    createdAt: number;
    creativeId: string | null;
    sub4?: string | null;
    cost?: number;
  }>,
) {
  // One row per statement. A single multi-row INSERT large enough for a month of
  // clicks crashes the local D1 runtime (workerd hash-index segfault).
  const batch = 40;
  for (let i = 0; i < rows.length; i += batch) {
    const slice = rows.slice(i, i + batch);
    await env.DB.batch(
      slice.map((row) =>
        env.DB.prepare(
          `INSERT INTO clicks (
             id, program_id, affiliate_id, created_at, is_unique, is_bot, cost_cents, creative_id, sub4
           ) VALUES (?, ?, ?, ?, 1, 0, ?, ?, ?)`,
        ).bind(
          row.id,
          row.programId,
          row.affiliateId,
          row.createdAt,
          row.cost ?? 25,
          row.creativeId,
          row.sub4 ?? null,
        ),
      ),
    );
  }
}

describe("creative stats loading", () => {
  beforeAll(async () => {
    const statements = initSql
      .split(";")
      .map((part) => part.trim())
      .filter(Boolean);
    for (const statement of statements) {
      await env.DB.prepare(statement).run();
    }
    await env.DB.exec(`
      DELETE FROM campaign_creative_history;
      DELETE FROM campaign_creatives;
      DELETE FROM conversions;
      DELETE FROM clicks;
      DELETE FROM affiliates;
      DELETE FROM programs;
      DELETE FROM traffic_sources;
      DELETE FROM auth_tokens;
      DELETE FROM users;
    `);
    ({ authHeaders } = await registerTestUser());
  });

  it("explains a covering creative split and answers an all-time report over about 270k clicks", async () => {
    const headers = authHeaders;
    const sourceRes = await SELF.fetch("http://localhost/api/sources/from-template", {
      method: "POST",
      headers,
      body: JSON.stringify({ template_id: "adcash", name: "Adcash volume" }),
    });
    const { traffic_source } = await json<{ traffic_source: { id: string } }>(sourceRes);
    const programRes = await SELF.fetch("http://localhost/api/programs", {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "Creative volume",
        destination_url: "https://example.com/volume",
        traffic_source_id: traffic_source.id,
      }),
    });
    const { program } = await json<{ program: { id: string } }>(programRes);
    const affiliateRes = await SELF.fetch(`http://localhost/api/programs/${program.id}/affiliates`, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Volume partner" }),
    });
    const { affiliate } = await json<{ affiliate: { id: string } }>(affiliateRes);

    const inA = 200_000;
    const inB = 50_000;
    const outA = 20_000;
    const rows: Array<{
      id: string;
      programId: string;
      affiliateId: string;
      createdAt: number;
      creativeId: string | null;
      sub4?: string | null;
      cost?: number;
    }> = [];
    const span = NOV_23 - NOV_01;
    for (let i = 0; i < inA; i++) {
      rows.push({
        id: `vol_a_${i}`,
        programId: program.id,
        affiliateId: affiliate.id,
        createdAt: NOV_01 + Math.floor((i * span) / inA),
        creativeId: CR_A,
        // Ten of these also carry the network slot. They must stay on cr_a, not BAN77.
        sub4: i < 10 ? "BAN77" : null,
      });
    }
    for (let i = 0; i < inB; i++) {
      rows.push({
        id: `vol_b_${i}`,
        programId: program.id,
        affiliateId: affiliate.id,
        createdAt: NOV_01 + Math.floor((i * span) / inB),
        creativeId: CR_B,
      });
    }
    for (let i = 0; i < outA; i++) {
      rows.push({
        id: `vol_out_${i}`,
        programId: program.id,
        affiliateId: affiliate.id,
        createdAt: OCT_20 + i * 1000,
        creativeId: CR_A,
      });
    }
    rows.push({
      id: "vol_ban",
      programId: program.id,
      affiliateId: affiliate.id,
      createdAt: NOV_10,
      creativeId: null,
      sub4: "BAN77",
      cost: 10,
    });
    await insertClicks(rows);

    await env.DB.prepare(
      `INSERT INTO conversions (id, program_id, affiliate_id, click_id, order_id, amount_cents, status, event, currency, created_at)
       VALUES ('cv_vol_0', ?, ?, 'vol_a_0', 'ord_vol_0', 100, 'approved', 'ftd', 'USD', ?),
              ('cv_vol_1', ?, ?, 'vol_a_1', 'ord_vol_1', 100, 'approved', 'ftd', 'USD', ?)`,
    )
      .bind(program.id, affiliate.id, NOV_10, program.id, affiliate.id, NOV_10)
      .run();
    await env.DB.prepare("UPDATE clicks SET cpa_cost_cents = 40 WHERE id IN ('vol_a_0', 'vol_a_1')").run();

    const allTimeWindows = chunkWindows(OCT_20, NOV_23);
    expect(allTimeWindows.length).toBeGreaterThan(1);
    expect(allTimeWindows.every((window) => window.to - window.from < CLICK_CHUNK_MS)).toBe(true);

    const fromMs = NOV_01;
    const toMs = Date.UTC(2026, 10, 7, 23, 59, 59, 999);
    const owned = creativeIdClickQuery(program.id, fromMs, toMs);
    expect(owned.sql).toContain("created_at >= ?");
    expect(owned.sql).toContain("created_at <= ?");
    expect(owned.sql).toContain("creative_id IS NOT NULL");
    expect(owned.sql).not.toContain("conversions");
    expect(owned.sql).not.toContain("cpa_cost");
    expect(owned.sql).not.toMatch(/\bsub\d\b/);
    const ownedPlan = planTextOf(await env.DB.prepare(`EXPLAIN QUERY PLAN ${owned.sql}`).bind(...owned.binds).raw());
    console.log("creative id click plan", ownedPlan);
    expect(ownedPlan).toContain("idx_clicks_creative_stats");
    expect(ownedPlan).toContain("COVERING");
    expect(ownedPlan).not.toMatch(/SCAN c\b/);
    expect(ownedPlan).not.toContain("SCAN clicks");

    const network = networkCreativeClickQuery(program.id, "sub4", fromMs, toMs);
    expect(network.sql).toContain("created_at >= ?");
    expect(network.sql).not.toContain("creative_id");
    expect(network.sql).not.toContain("cpa_cost");
    const networkPlan = planTextOf(
      await env.DB.prepare(`EXPLAIN QUERY PLAN ${network.sql}`).bind(...network.binds).raw(),
    );
    console.log("network creative click plan", networkPlan);
    // sub4 is not in the stats covering index. The range still uses the campaign
    // click-time index, then reads that one slot from the row. It does not scan
    // the clicks table, and it does not also read creative_id.
    expect(networkPlan).toContain("idx_clicks_program_created");
    expect(networkPlan).not.toMatch(/SCAN c\b/);
    expect(networkPlan).not.toContain("SCAN clicks");

    const shadow = creativeShadowClickQuery(program.id, "sub4", fromMs, toMs);
    expect(shadow.sql).toContain("creative_id IS NOT NULL");
    expect(shadow.sql).toContain("sub4");
    const shadowPlan = planTextOf(
      await env.DB.prepare(`EXPLAIN QUERY PLAN ${shadow.sql}`).bind(...shadow.binds).raw(),
    );
    console.log("creative shadow plan", shadowPlan);
    expect(shadowPlan).toContain("idx_clicks_creative_stats");
    expect(shadowPlan).toContain("COVERING");
    expect(shadowPlan).not.toContain("SCAN clicks");

    const lookup = creativeIdLookupQuery(program.id, CR_A);
    const lookupPlan = planTextOf(
      await env.DB.prepare(`EXPLAIN QUERY PLAN ${lookup.sql}`).bind(...lookup.binds).raw(),
    );
    console.log("creative lookup plan", lookupPlan);
    expect(lookupPlan).toContain("idx_clicks_program_creative");
    expect(lookupPlan).not.toContain("SCAN clicks");

    const counts = creativeClickCountQuery(program.id, [CR_A, CR_B]);
    const countPlan = planTextOf(
      await env.DB.prepare(`EXPLAIN QUERY PLAN ${counts.sql}`).bind(...counts.binds).raw(),
    );
    console.log("creative count plan", countPlan);
    expect(countPlan).toContain("idx_clicks_program_creative");
    expect(countPlan).not.toContain("SCAN clicks");

    const events = creativeEventQuery(program.id, "sub4", fromMs, toMs);
    expect(events.sql).toContain("CROSS JOIN clicks c ON c.id = cv.click_id");
    expect(events.sql).toContain("cv.created_at >= ?");
    expect(events.sql).not.toContain("FROM clicks");
    const eventPlan = planTextOf(
      await env.DB.prepare(`EXPLAIN QUERY PLAN ${events.sql}`).bind(...events.binds).raw(),
    );
    console.log("creative event plan", eventPlan);
    expect(eventPlan).not.toContain("SCAN clicks");
    expect(eventPlan).not.toMatch(/SCAN c\b/);
    expect(eventPlan).not.toContain("idx_clicks_program_created_stats");
    expect(eventPlan).not.toContain("idx_clicks_creative_stats");

    const cpa = creativeCpaQuery(program.id, "sub4", fromMs, toMs, fromMs, toMs);
    expect(cpa.sql).toContain("CROSS JOIN clicks c ON c.id = cv.click_id");
    expect(cpa.sql).toContain("cv.created_at >= ?");
    expect(cpa.sql).toContain("c.created_at >= ?");
    expect(cpa.sql).toContain("cpa_cost_cents");
    expect(cpa.sql).not.toContain("FROM clicks");
    const cpaPlan = planTextOf(await env.DB.prepare(`EXPLAIN QUERY PLAN ${cpa.sql}`).bind(...cpa.binds).raw());
    console.log("creative cpa plan", cpaPlan);
    expect(cpaPlan).toContain("idx_conversions_program_created");
    expect(cpaPlan).not.toContain("SCAN clicks");
    expect(cpaPlan).not.toMatch(/SCAN c\b/);
    expect(cpaPlan).not.toContain("idx_clicks_program_created");
    expect(cpaPlan).not.toContain("idx_clicks_creative_stats");

    const started = Date.now();
    const reportRes = await SELF.fetch(`http://localhost/api/reports/creatives?campaign_id=${program.id}`, { headers });
    const duration = Date.now() - started;
    console.log("all-time creatives report ms", duration);
    expect(reportRes.status).toBe(200);
    expect(duration).toBeLessThan(5_000);

    const report = await json<{
      rows: Array<{ creative: string | null; clicks: number; ftds: number; cost_cents: number }>;
    }>(reportRes);
    const byId = Object.fromEntries(report.rows.map((row) => [row.creative, row]));
    expect(byId[CR_A]).toMatchObject({ clicks: inA + outA, ftds: 2, cost_cents: (inA + outA) * 25 + 80 });
    expect(byId[CR_B]).toMatchObject({ clicks: inB, ftds: 0, cost_cents: inB * 25 });
    expect(byId.BAN77).toMatchObject({ clicks: 1, cost_cents: 10 });

    const ranged = await SELF.fetch(
      `http://localhost/api/reports/creatives?campaign_id=${program.id}&from=${RANGE_FROM}&to=${RANGE_TO}`,
      { headers },
    );
    expect(ranged.status).toBe(200);
    const rangedRows = (
      await json<{ rows: Array<{ creative: string | null; clicks: number; cost_cents: number }> }>(ranged)
    ).rows;
    const rangedById = Object.fromEntries(rangedRows.map((row) => [row.creative, row]));
    expect(rangedById[CR_A].clicks).toBe(inA);
    expect(rangedById[CR_A].cost_cents).toBe(inA * 25 + 80);
    expect(rangedById[CR_B].clicks).toBe(inB);
    expect(rangedById.BAN77.clicks).toBe(1);
  }, 180_000);
});
