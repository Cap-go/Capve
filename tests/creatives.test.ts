import { env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { judgeCreatives, twoProportionZ, type CreativeStat } from "../worker/lib/creative-report";
import { registerTestUser } from "./helpers";
import { initSql } from "./schema";

const MERCHANT = "https://merchant.example.com/casino";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";

let authHeaders: Record<string, string>;

async function api<T>(method: string, path: string, body?: unknown, status = 200): Promise<T> {
  const res = await SELF.fetch(`http://localhost${path}`, {
    method,
    headers: authHeaders,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json();
  expect(res.status, JSON.stringify(data)).toBe(status);
  return data as T;
}

function stat(partial: Partial<CreativeStat> & Pick<CreativeStat, "key" | "clicks">): CreativeStat {
  return {
    key: partial.key,
    clicks: partial.clicks,
    bot_clicks: partial.bot_clicks ?? 0,
    registrations: partial.registrations ?? 0,
    ftds: partial.ftds ?? 0,
    cost_cents: partial.cost_cents ?? 0,
  };
}

describe("creative significance", () => {
  it("names a leader and withholds the z-test until both creatives have 100 clicks", () => {
    const early = judgeCreatives([
      stat({ key: "A", clicks: 40, registrations: 10, ftds: 4 }),
      stat({ key: "B", clicks: 12, registrations: 1, ftds: 0 }),
    ]);
    expect(early.status).toBe("not_enough_clicks");
    expect(early.leader).toBe("A");
    expect(early.compared).toBe("ftd_per_click");
    expect(early.z).toBeNull();
    expect(early.label).toContain("40 and 12");
  });

  it("calls a 95% lead and a close result", () => {
    const ahead = judgeCreatives([
      stat({ key: "A", clicks: 200, registrations: 80, ftds: 40 }),
      stat({ key: "B", clicks: 200, registrations: 40, ftds: 10 }),
    ]);
    expect(ahead.status).toBe("significant");
    expect(ahead.leader).toBe("A");
    expect(ahead.z).toBeGreaterThan(1.96);
    expect(ahead.label).toContain("FTD / clicks");
    expect(ahead.label).toContain("95% confidence");

    const close = judgeCreatives([
      stat({ key: "A", clicks: 200, registrations: 40, ftds: 20 }),
      stat({ key: "B", clicks: 200, registrations: 36, ftds: 18 }),
    ]);
    expect(close.status).toBe("not_significant");
    expect(close.leader).toBe("A");
    expect(close.z).toBeLessThan(1.96);
    expect(close.label).toContain("too close to call");
  });

  it("waits for expected events and a second creative", () => {
    const rare = judgeCreatives([
      stat({ key: "A", clicks: 200, registrations: 2, ftds: 1 }),
      stat({ key: "B", clicks: 200, registrations: 0, ftds: 0 }),
    ]);
    expect(rare.status).toBe("not_enough_events");
    expect(rare.leader).toBe("A");

    const only = judgeCreatives([stat({ key: "A", clicks: 500, registrations: 20, ftds: 5 })]);
    expect(only.status).toBe("need_second_creative");
    expect(only.leader).toBe("A");

    const blank = judgeCreatives([stat({ key: null, clicks: 8, registrations: 1 })]);
    expect(blank.status).toBe("no_creatives");
    expect(blank.leader).toBeNull();
    expect(blank.label).toContain("creative=A");
  });

  it("uses the registration rate when nobody has deposited", () => {
    const regs = judgeCreatives([
      stat({ key: "A", clicks: 150, registrations: 30 }),
      stat({ key: "B", clicks: 150, registrations: 10 }),
    ]);
    expect(regs.compared).toBe("reg_per_click");
    expect(regs.status).toBe("significant");
    expect(regs.leader).toBe("A");
    expect(twoProportionZ(30, 150, 10, 150)).toBeGreaterThan(1.96);
  });
});

describe("creative report API", () => {
  beforeAll(async () => {
    for (const statement of initSql.split(";").map((part) => part.trim()).filter(Boolean)) {
      await env.DB.prepare(statement).run();
    }
    ({ authHeaders } = await registerTestUser());
  });

  it("breaks a campaign down by creative id, including the manual creative label", async () => {
    const { traffic_source } = await api<{ traffic_source: { id: string } }>(
      "POST",
      "/api/sources/from-template",
      { template_id: "adcash", name: "Adcash creatives" },
      201,
    );
    const { program } = await api<{ program: { id: string; campaign_key: string } }>(
      "POST",
      "/api/programs",
      { name: "Creative test", destination_url: MERCHANT, traffic_source_id: traffic_source.id },
      201,
    );

    async function visit(query: string) {
      const res = await SELF.fetch(`http://localhost/c/${program.campaign_key}?${query}`, {
        redirect: "manual",
        headers: { "User-Agent": UA },
      });
      expect(res.status).toBe(302);
      return new URL(res.headers.get("Location")!).searchParams.get("click_id")!;
    }
    async function postback(query: string) {
      const res = await SELF.fetch(`http://localhost/click?${query}`);
      expect(res.status).toBe(200);
    }

    const a1 = await visit("creativeid=A&cost=0.50");
    const a2 = await visit("creativeid=A&cost=0.50");
    await visit("creativeid=B&cost=0.25");
    await visit("creativeid=B&cost=0.25");
    await visit("creative=C&cost=0.10");
    await visit("cost=0.10");
    await postback(`cnv_id=${a1}&event=registration`);
    await postback(`cnv_id=${a1}&event=ftd&payout=40`);
    await postback(`cnv_id=${a2}&event=registration`);

    const report = await api<{
      slot: string;
      param: string;
      macro: string;
      compared: string;
      currency: string;
      verdict: { leader: string; status: string; label: string };
      rows: Array<{
        label: string;
        clicks: number;
        registrations: number;
        ftds: number;
        reg_cr: number | null;
        ftd_cr: number | null;
        cost_cents: number;
        leader: boolean;
      }>;
    }>("GET", `/api/reports/creatives?campaign_id=${program.id}`);

    expect(report.slot).toBe("sub4");
    expect(report.param).toBe("creativeid");
    expect(report.macro).toBe("[ban]");
    expect(report.compared).toBe("ftd_per_click");
    expect(report.verdict.leader).toBe("A");
    expect(report.verdict.status).toBe("not_enough_clicks");
    expect(report.verdict.label).toContain("FTD / clicks");
    expect(report.rows.map((row) => row.label)).toEqual(["A", "B", "C", "No creative id"]);
    expect(report.rows[0]).toMatchObject({
      leader: true,
      clicks: 2,
      registrations: 2,
      ftds: 1,
      reg_cr: 100,
      ftd_cr: 50,
      cost_cents: 100,
    });
    expect(report.rows[1]).toMatchObject({
      leader: false,
      clicks: 2,
      registrations: 0,
      ftds: 0,
      reg_cr: 0,
      ftd_cr: null,
      cost_cents: 50,
    });
    expect(report.rows[2]).toMatchObject({ clicks: 1, registrations: 0, ftds: 0, cost_cents: 10 });
    expect(report.rows[3]).toMatchObject({ label: "No creative id", clicks: 1, cost_cents: 10 });

    const missing = await api<{ error: string }>("GET", "/api/reports/creatives", undefined, 400);
    expect(missing.error).toContain("campaign_id");
    const hidden = await api<{ error: string }>("GET", "/api/reports/creatives?campaign_id=prg_missing", undefined, 404);
    expect(hidden.error).toBe("Not found");

    const plain = await api<{ program: { id: string } }>(
      "POST",
      "/api/programs",
      { name: "No source", destination_url: MERCHANT },
      201,
    );
    const empty = await api<{ verdict: { status: string; label: string }; rows: unknown[] }>(
      "GET",
      `/api/reports/creatives?campaign_id=${plain.program.id}`,
    );
    expect(empty.verdict.status).toBe("no_token");
    expect(empty.verdict.label).toContain("creative=A");
    expect(empty.rows).toEqual([]);
  });
});
