import { env } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Env } from "../worker/types";
import { applyCostUpdate } from "../worker/db/sources";
import {
  archiveWaeDaysToR2, ensureWaeCutoverAt, getGzipJson, utcDayStartMs, utcDayString, type DailyClickRollup,
} from "../worker/lib/click-archive";
import { initClickStorage, seedOwnerAndCampaign } from "./click-storage-fixtures";

// Keep this file to one scenario. The runner discards its dedicated process
// and Miniflare storage after the test, including on assertion failure.
describe("overlapping 50,400-group spend imports", () => {
  let s: Awaited<ReturnType<typeof seedOwnerAndCampaign>>;
  const hour = 3_600_000;
  let start: number;
  let storage: Env;
  const settings = { APP_URL: "https://capve.app", CLICK_STORAGE_MODE: "wae",
    CF_ACCOUNT_ID: "a", CF_ANALYTICS_API_TOKEN: "t", CLICKS_AE: { writeDataPoint() {} } } as const;
  const count = 2100;
  const hours = 24;
  beforeAll(async () => {
    start = utcDayStartMs(utcDayString(Date.now() - 2 * 86_400_000));
    storage = { ...env, ...settings };
    await initClickStorage();
    s = await seedOwnerAndCampaign("large-cost");
    await ensureWaeCutoverAt(env.DB, start);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
      const sql = String(init?.body);
      if (sql.includes("GROUP BY program_id, day")) {
        return Response.json({ data: [{ program_id: s.programId, day: utcDayString(start) }] });
      }
      const raw = sql.includes("SELECT blob2, blob3, blob4");
      if (!raw && !sql.includes("AS hour_mid_ms")) return Response.json({ data: [] });
      expect(sql).not.toContain("OFFSET");
      const from = Number(sql.match(/double1 >= (\d+)/)?.[1]);
      const to = raw ? Number(sql.match(/double1 < (\d+)/)?.[1]) - 1 : Number(sql.match(/double1 <= (\d+)/)?.[1]);
      const cursor = sql.includes("AND (if(double10") ? 2000 : 0;
      if (cursor) {
        const lastKey = JSON.stringify({ ip: "192.0.2.1", ua: "agent1999" });
        expect(sql).toContain(`blob20 > '${lastKey}' OR (blob20 = '${lastKey}' AND blob1 > 'click'`);
      }
      const limit = raw ? 5000 : 2000;
      const data = [];
      for (let at = from; at <= to && data.length < limit; at += hour) {
        for (let i = cursor; i < count && data.length < limit; i++) {
          const meta = { blob2: s.affId, blob20: JSON.stringify({ ip: "192.0.2.1", ua: "agent" + String(i).padStart(4, "0") }) };
          data.push(raw ? { ...meta, blob17: "clk_w_" + at + "_" + i, double1: at, double3: 1 }
            : { ...meta, event_kind: "click", hour_mid_ms: at + hour / 2, min_click_ms: at,
                in_range_clicks: 1, in_range_cost_cents: 0 });
        }
      }
      return Response.json({ data });
    });
    const result = await applyCostUpdate(env.DB, { userId: s.userId, programId: s.programId,
      from: start, to: start + hours * hour - 1, totalCents: count * hours * 3 }, storage);
    expect(result.pending_adjustments).toBe(count * hours - 200);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n, MIN(cents) AS lo, MAX(cents) AS hi FROM wae_cost_ledger")
      .first()).toEqual({ n: count * hours, lo: 3, hi: 3 });
    expect((await env.CLICKS_ARCHIVE.list({ prefix: "work/cost/" })).objects).toHaveLength(0);
  }, 30_000);
  afterAll(() => { vi.restoreAllMocks(); });

  it("replaces pending allocations across hours within the D1 budget and archives the exact total", async () => {
    let statements = 0;
    const db = new Proxy(env.DB, { get(target, prop) {
      if (prop === "prepare") return (sql: string) => { statements++; return target.prepare(sql); };
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    } });
    await applyCostUpdate(db, { userId: s.userId, programId: s.programId, origin: "api",
      from: start, to: start + hours * hour - 1, totalCents: count * hours * 4 }, { ...storage, DB: db });
    expect(statements).toBeLessThan(1000);
    expect(await env.DB.prepare("SELECT SUM(points) AS n FROM wae_cost_batches").first("n"))
      .toBe(count * hours - 200);
    expect(await archiveWaeDaysToR2(storage)).toEqual({ archivedDays: 1, failedDays: 0 });
    const key = await env.DB.prepare("SELECT rollup_key FROM click_archive_days WHERE program_id = ?")
      .bind(s.programId).first<string>("rollup_key");
    expect((await getGzipJson<DailyClickRollup>(env.CLICKS_ARCHIVE, key!))?.total)
      .toMatchObject({ clicks: count * hours, click_cost_cents: count * hours * 4 });
  }, 30_000);
});
