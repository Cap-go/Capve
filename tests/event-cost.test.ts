import { env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import {
  eventCostCents,
  formatEventCostAmount,
  totalEventCostCents,
} from "../shared/event-cost";
import {
  COLUMN_PREFS_VERSION,
  visibleColumnsFromStorage,
} from "../src/lib/campaign-columns";
import { compareCampaignRows, sortableCostAndProfit, type CampaignSortRow } from "../src/lib/campaign-sort";
import { BROWSER_HEADERS, registerTestUser } from "./helpers";
import { initSql } from "./schema";

describe("event cost", () => {
  it("is Spend € divided by the count, rounded to the nearest cent", () => {
    expect(eventCostCents(10_000, 2)).toBe(5_000);
    expect(eventCostCents(500, 3)).toBe(167);
    expect(eventCostCents(0, 4)).toBe(0);
  });

  it("is blank when the count is 0 or Spend € is missing", () => {
    expect(eventCostCents(10_000, 0)).toBeNull();
    expect(eventCostCents(10_000, -1)).toBeNull();
    expect(eventCostCents(null, 3)).toBeNull();
    expect(eventCostCents(undefined, 3)).toBeNull();
    expect(formatEventCostAmount(null)).toBe("");
    expect(formatEventCostAmount(167)).toBe("1.67");
    expect(formatEventCostAmount(0)).toBe("0.00");
  });

  it("totals Spend € over the total count instead of averaging row costs", () => {
    const rows = [
      { spendEurCents: 100, count: 1 },
      { spendEurCents: 500, count: 3 },
    ];
    expect(totalEventCostCents(rows)).toBe(150);
    const averaged = Math.round((100 + Math.round(500 / 3)) / 2);
    expect(totalEventCostCents(rows)).not.toBe(averaged);

    const withABlankRow = [
      { spendEurCents: 10_000, count: 2 },
      { spendEurCents: 5_000, count: 2 },
      { spendEurCents: null, count: 2 },
    ];
    expect(totalEventCostCents(withABlankRow)).toBe(2_500);
    expect(totalEventCostCents([])).toBeNull();
    expect(totalEventCostCents([{ spendEurCents: 100, count: 0 }])).toBeNull();
  });
});

function sortRow(patch: Partial<CampaignSortRow> & Pick<CampaignSortRow, "id" | "name">): CampaignSortRow {
  return {
    status: "active",
    createdAt: 0,
    brand: "",
    source: "Adcash",
    clicks: 0,
    registrations: 0,
    ftd: 0,
    conversions: 0,
    revenueCents: 0,
    costCents: 0,
    spendEurCents: null,
    spendUsdCents: null,
    impressions: null,
    profitCents: null,
    roi: null,
    ...patch,
  };
}

describe("campaign column sort and picker", () => {
  it("sorts Reg cost high to low and keeps a dash at the bottom both ways", () => {
    const rows = [
      sortRow({ id: "a", name: "Alpha", spendEurCents: 10_000, registrations: 2, ftd: 1 }),
      sortRow({ id: "b", name: "Beta", spendEurCents: 5_000, registrations: 2, ftd: 1 }),
      sortRow({ id: "c", name: "Gamma", spendEurCents: null, registrations: 2, ftd: 0 }),
    ];
    const names = (direction: "asc" | "desc") =>
      [...rows]
        .sort((a, b) => compareCampaignRows(a, b, "regCost", direction))
        .map((row) => row.name);
    expect(names("desc")).toEqual(["Alpha", "Beta", "Gamma"]);
    expect(names("asc")).toEqual(["Beta", "Alpha", "Gamma"]);
  });

  it("does not add euros to dollars when sorting cost or profit", () => {
    expect(sortableCostAndProfit(undefined)).toEqual({ costCents: null, profitCents: null });
    expect(
      sortableCostAndProfit({
        cost_currency: null,
        metrics: { cost_cents: 0, profit_cents: null },
      }),
    ).toEqual({ costCents: null, profitCents: null });
    expect(
      sortableCostAndProfit({
        cost_currency: "EUR",
        metrics: { cost_cents: 10_000, profit_cents: 100 },
      }),
    ).toEqual({ costCents: 10_000, profitCents: 100 });
  });

  it("sorts FTD cost from Spend € and leaves a zero FTD last", () => {
    const priced = sortRow({ id: "a", name: "Alpha", spendEurCents: 10_000, ftd: 1 });
    const blank = sortRow({ id: "b", name: "Beta", spendEurCents: 10_000, ftd: 0 });
    expect(compareCampaignRows(priced, blank, "ftdCost", "asc")).toBeLessThan(0);
    expect(compareCampaignRows(blank, priced, "ftdCost", "desc")).toBeGreaterThan(0);
  });

  it("turns the new columns on for a saved layout once, then respects a later choice", () => {
    expect(visibleColumnsFromStorage(null)).toEqual(
      expect.arrayContaining(["regCost", "ftdCost", "spendEur", "brand"]),
    );

    const saved = JSON.stringify({ columns: ["campaign", "spendEur", "clicks"] });
    const upgraded = visibleColumnsFromStorage(saved);
    expect(upgraded).toEqual(expect.arrayContaining(["regCost", "ftdCost", "spendEur", "brand"]));

    const chosen = JSON.stringify({ v: COLUMN_PREFS_VERSION, columns: ["campaign", "clicks"] });
    const kept = visibleColumnsFromStorage(chosen);
    expect(kept).not.toContain("regCost");
    expect(kept).not.toContain("ftdCost");
    expect(kept).not.toContain("brand");

    const legacy = visibleColumnsFromStorage(JSON.stringify(["campaign", "spend"]));
    expect(legacy).toEqual(expect.arrayContaining(["spendEur", "spendUsd", "regCost", "ftdCost", "brand"]));
    expect(legacy).not.toContain("spend");
  });
});

describe("event cost on the campaigns export", () => {
  let headers: Record<string, string>;

  beforeAll(async () => {
    for (const statement of initSql.split(";").map((part) => part.trim()).filter(Boolean)) {
      await env.DB.prepare(statement).run();
    }
    ({ authHeaders: headers } = await registerTestUser());
  });

  async function source(name: string, currency: string) {
    const res = await SELF.fetch("http://localhost/api/entities/traffic-sources", {
      method: "POST",
      headers,
      body: JSON.stringify({ name, cost_type: "cpc", default_cost_cents: 0, currency }),
    });
    expect(res.status).toBe(201);
    return (await res.json<{ traffic_source: { id: string } }>()).traffic_source.id;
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
    const body = await res.json<{ program: { id: string } }>();
    const affiliateRes = await SELF.fetch(`http://localhost/api/programs/${body.program.id}/affiliates`, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: `${name} affiliate` }),
    });
    expect(affiliateRes.status).toBe(201);
    const { affiliate } = await affiliateRes.json<{ affiliate: { code: string } }>();
    return { id: body.program.id, code: affiliate.code };
  }

  async function click(code: string): Promise<string> {
    const res = await SELF.fetch(`http://localhost/r/${code}`, { redirect: "manual", headers: BROWSER_HEADERS });
    expect(res.status).toBe(302);
    return new URL(res.headers.get("Location")!).searchParams.get("click_id")!;
  }

  async function postback(clickId: string, event: string) {
    const res = await SELF.fetch(`http://localhost/click?cnv_id=${clickId}&event=${event}&payout=10`);
    expect(res.status).toBe(200);
  }

  async function spend(programId: string, sourceId: string, date: string, cents: number) {
    const user = await env.DB.prepare("SELECT user_id FROM programs WHERE id = ?")
      .bind(programId)
      .first<{ user_id: string }>();
    await env.DB.prepare(
      `INSERT INTO traffic_source_daily_stats
       (id, user_id, program_id, traffic_source_id, date, external_campaign_id, impressions, spend_cents, origin, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'ext', 1, ?, 'api', ?, ?)`,
    )
      .bind(`stat_${programId}_${date}`, user!.user_id, programId, sourceId, date, cents, Date.now(), Date.now())
      .run();
  }

  it("exports Reg cost and FTD cost from Spend €, including a converted USD source", async () => {
    const eur = await source("Adcash euros", "EUR");
    const usd = await source("Propeller dollars", "USD");
    const alpha = await campaign("Alpha casino", eur);
    const beta = await campaign("Beta casino", eur);
    const gamma = await campaign("Gamma casino", eur);
    const delta = await campaign("Delta casino", usd);

    for (const made of [alpha, beta, gamma, delta]) {
      const first = await click(made.code);
      const second = await click(made.code);
      await postback(first, "registration");
      await postback(second, "registration");
      if (made === alpha || made === beta) await postback(first, "ftd");
    }

    const today = new Date().toISOString().slice(0, 10);
    await spend(alpha.id, eur, today, 10_000);
    await spend(beta.id, eur, today, 5_000);
    await spend(delta.id, usd, today, 1_100);
    await env.DB.prepare(
      `INSERT INTO fx_rates (rate_date, pair, rate, source_date, fetched_at) VALUES (?, 'EURUSD', 1.1, ?, ?)
       ON CONFLICT(rate_date, pair) DO UPDATE SET rate = excluded.rate, source_date = excluded.source_date`,
    )
      .bind(today, today, Date.now())
      .run();

    const csvRes = await SELF.fetch("http://localhost/api/reports/campaigns.csv", { headers });
    expect(csvRes.status).toBe(200);
    const csv = await csvRes.text();
    const lines = csv.trim().split("\n");
    const header = splitCsv(lines[0]!);
    const regIndex = header.indexOf("Reg cost EUR");
    const ftdIndex = header.indexOf("FTD cost EUR");
    const spendIndex = header.indexOf("Spend EUR");
    expect(regIndex).toBeGreaterThan(spendIndex);
    expect(ftdIndex).toBe(regIndex + 1);

    const line = (name: string) => splitCsv(lines.find((row) => row.startsWith(name))!);
    expect(line("Alpha casino")[spendIndex]).toBe("100.00");
    expect(line("Alpha casino")[regIndex]).toBe("50.00");
    expect(line("Alpha casino")[ftdIndex]).toBe("100.00");
    expect(line("Beta casino")[regIndex]).toBe("25.00");
    expect(line("Beta casino")[ftdIndex]).toBe("50.00");
    expect(line("Gamma casino")[spendIndex]).toBe("");
    expect(line("Gamma casino")[regIndex]).toBe("");
    expect(line("Gamma casino")[ftdIndex]).toBe("");
    // 1100 USD cents / 1.1 = 1000 euro cents, then / 2 registrations.
    expect(line("Delta casino")[spendIndex]).toBe("10.00");
    expect(line("Delta casino")[regIndex]).toBe("5.00");
    expect(line("Delta casino")[ftdIndex]).toBe("");
  });
});

function splitCsv(line: string): string[] {
  const cells: string[] = [];
  let current = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const char = line[i]!;
    if (quoted) {
      if (char === '"' && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else if (char === '"') {
        quoted = false;
      } else {
        current += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ",") {
      cells.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  cells.push(current);
  return cells;
}
