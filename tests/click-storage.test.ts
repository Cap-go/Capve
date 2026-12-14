import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { beforeAll, describe, expect, it, vi } from "vitest";
import worker from "../worker/index";
import type { Env } from "../worker/types";
import { initClickStorage, seedOwnerAndCampaign } from "./click-storage-fixtures";
import {
  isSignedClickId,
  makeSignedClickId,
  signLpToken,
  uniqueCookieName,
  verifyLpToken,
  verifySignedClickId,
} from "../worker/lib/click-token";
import {
  applyArchivedR2CostUpdate,
  archiveD1ClicksToR2,
  archiveWaeDaysToR2,
  createEmptyRollup,
  ensureWaeCutoverAt,
  getGzipJson,
  getClickStorageState,
  invalidateArchivedDayForLateLp,
  recoverExpiredFallbackDay,
  repairLateLp,
  retryLateLpRepairs,
  loadArchivedR2CostMatches,
  lookupArchivedLegacyClickById,
  pruneArchivedD1Clicks,
  putGzipJson,
  putGzipNdjson,
  rawPartKeyFor,
  readGzipNdjson,
  queryR2ArchivedGroupedClicks,
  R2_READ_CONCURRENCY,
  rollupKeyFor,
  syncWaeBillingUsage,
  utcDayStartMs,
  utcDayString,
  type ArchiveDayRow,
  type ArchivedRawClick,
  type DailyClickRollup,
} from "../worker/lib/click-archive";
import { enqueueAdjustments, resumeCostBatches, serializeCostUpdate } from "../worker/lib/wae-cost-batches";
import { visiblePoints } from "../worker/lib/wae-cost-receipts";
import { computeWaeLpClicks, queryWaeClickLog, queryWaeCostGroupsForAdjustment, queryWaeGroupedClicks, queryWaeReconciledCostPerClick } from "../worker/lib/wae-clicks";
import { exportTieredClickLogCsvPages, queryTieredExtraGroupedClicks, queryTieredImportedDayClickCosts, type TieredClickPlan } from "../worker/lib/click-query";
import { runCostWork, syncSourceCost } from "../worker/cron/cost-sync";
import { COST_PROVIDERS } from "../worker/cron/cost-providers";
import { sealSecret } from "../worker/lib/secret-box";
import { applyCostUpdate, listCostUpdates, getSourceSettingsRow, publicSettings, resumeArchivedAllocation } from "../worker/db/sources";
import { analyzeBidding } from "../worker/db/bidding";
import { onboardingStatus } from "../worker/lib/onboarding";
import { CLICK_ARCHIVE_CRON, runClickArchiveCron } from "../worker/cron/archive-clicks";
import { CRON_JOBS } from "../worker/cron";
import { runRetention } from "../worker/lib/retention";
import {
  exportClickLogCsv,
  getCampaignTrendsWithCurrency,
  getGroupedReport,
  listCampaignReports,
} from "../worker/db/reports";
import { getProgramStats, listClickLog } from "../worker/db/queries";
import { getPlatformOverview } from "../worker/db/admin";
import { deleteEntity } from "../worker/db/entities";
import { creativeHasClicks, listCampaignCreatives, creativeClickStats } from "../worker/db/creatives";
import { id } from "../worker/lib/utils";

async function fetchWorker(req: Request, customEnv: Env): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(req, customEnv, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

const AUTH_SECRET = "test-secret-for-signed-click-ids-at-least-32-chars";

beforeAll(initClickStorage);

describe("signed stateless click IDs and LP tokens", () => {
  it("encodes and verifies compact clk_w_ IDs and rejects tampering", async () => {
    const created = Date.UTC(2026, 5, 15, 12, 30, 45, 123);
    const clickId = await makeSignedClickId(AUTH_SECRET, {
      program_id: "prg_0123456789abcdef",
      affiliate_id: "aff_fedcba9876543210",
      offer_id: "off_0011223344556677",
      created_at: created,
      is_bot: false,
    });
    expect(clickId.startsWith("clk_w_")).toBe(true);
    expect(isSignedClickId(clickId)).toBe(true);
    expect(clickId.length).toBeLessThanOrEqual(66);

    // Random id("clk") uses hex only so it can never collide with clk_w_.
    for (let i = 0; i < 50; i++) {
      expect(isSignedClickId(id("clk"))).toBe(false);
    }

    const decoded = await verifySignedClickId(AUTH_SECRET, clickId);
    expect(decoded).toEqual({
      program_id: "prg_0123456789abcdef",
      affiliate_id: "aff_fedcba9876543210",
      offer_id: "off_0011223344556677",
      created_at: Math.floor(created / 1000) * 1000,
      is_bot: false,
    });

    // Tampered last char or wrong secret must be rejected.
    const tampered = `${clickId.slice(0, -1)}${clickId.endsWith("A") ? "B" : "A"}`;
    expect(await verifySignedClickId(AUTH_SECRET, tampered)).toBeNull();
    expect(await verifySignedClickId("wrong-secret-00000000000000000000000000", clickId)).toBeNull();
  });

  it("supports non-hex fallback IDs and signs/verifies LP tokens", async () => {
    const created = Date.now();
    const clickId = await makeSignedClickId(AUTH_SECRET, {
      program_id: "prg_custom_id",
      affiliate_id: "aff_custom_id",
      offer_id: null,
      created_at: created,
      is_bot: true,
    });
    const decoded = await verifySignedClickId(AUTH_SECRET, clickId);
    expect(decoded).toEqual({
      program_id: "prg_custom_id",
      affiliate_id: "aff_custom_id",
      offer_id: null,
      created_at: Math.floor(created / 1000) * 1000,
      is_bot: true,
    });

    const token = await signLpToken(AUTH_SECRET, {
      id: clickId,
      program_id: "prg_custom_id",
      affiliate_id: "aff_custom_id",
      affiliate_code: "aff1",
      campaign_key: "camp1",
      path_id: "pth_1",
      lander_id: "lnd_1",
      offer_id: "off_1",
      offer_url: "https://offer.example.com/?cid={click_id}",
      country: "US",
      region: "IDF",
      external_id: "ext_99",
      subs: { sub1: "zone1" },
      is_bot: false,
      created_at: created,
    });
    const lp = await verifyLpToken(AUTH_SECRET, token, clickId);
    expect(lp?.offer_url).toBe("https://offer.example.com/?cid={click_id}");
    expect(lp?.subs.sub1).toBe("zone1");
    expect(lp?.region).toBe("IDF"); // Legacy region-only format
    const subs = Object.fromEntries(Array.from({ length: 10 }, (_, i) =>
      [`sub${i + 1}`, i < 5 ? "界".repeat(240) : '"'.repeat(255)]));
    const large = await signLpToken(AUTH_SECRET, { ...lp!, subs });
    expect((await verifyLpToken(AUTH_SECRET, large, clickId))?.subs).toEqual(subs);
    expect(await verifyLpToken(AUTH_SECRET, token, "clk_w_other")).toBeNull();
  });
});

const packedGeo = JSON.stringify({
  co: "EU", rg: "IDF", ci: "Paris", is: "Orange", lg: "fr", cn: "residential", rf: "source.example",
});

describe("WAE hot path, stateless LP click, and conversion materialization", () => {
  it("keeps the external ID and geo dimensions on a D1-backed LP event", async () => {
    const seeded = await seedOwnerAndCampaign("lp-d1-ex");
    const clickId = id("clk");
    await env.DB.prepare(
      `INSERT INTO clicks (id, program_id, affiliate_id, offer_id, external_id, created_at,
        continent, region, city, isp, language, connection, referrer_domain)
       VALUES (?, ?, ?, ?, 'ext_d1', ?, 'EU', 'IDF', 'Paris', 'Orange', 'fr', 'residential', 'source.example')`,
    ).bind(clickId, seeded.programId, seeded.affId, seeded.offerId, Date.now()).run();
    const meta: string[] = [];
    const response = await fetchWorker(new Request(`https://capve.app/lp/${clickId}`), {
      ...env, APP_URL: "https://capve.app", CLICK_STORAGE_MODE: "hybrid",
      CLICKS_AE: { writeDataPoint(point) { meta.push(String(point?.blobs?.[18]), String(point?.blobs?.[19])); } },
    });
    expect(response.status).toBe(302);
    expect(meta).toEqual([packedGeo, JSON.stringify({ ex: "ext_d1" })]);
  });

  it.each(["lead", "approved"])("recovers delayed click attributes on a repeated %s postback", async status => {
    const s = await seedOwnerAndCampaign("retry-" + status);
    const created = Date.now();
    const click = await makeSignedClickId(AUTH_SECRET, {
      program_id: s.programId, affiliate_id: s.affId, offer_id: s.offerId, created_at: created, is_bot: false,
    });
    const storage: Env = {
      ...env, APP_URL: "https://capve.app", AUTH_SECRET, CLICK_STORAGE_MODE: "wae",
      CF_ACCOUNT_ID: "acct", CF_ANALYTICS_API_TOKEN: "token", CLICKS_AE: { writeDataPoint() {} },
    };
    const post = (state: string) => fetchWorker(new Request(
      `https://capve.app/click?cnv_id=${encodeURIComponent(click)}&order_id=repeat&cnv_status=${state}`,
    ), storage);
    const sql = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ data: [] }));
    try {
      expect((await post("lead")).status).toBe(200);
      expect(await env.DB.prepare("SELECT country FROM clicks WHERE id = ?").bind(click).first("country")).toBeNull();
      sql.mockImplementation(async () => Response.json({ data: [{
        blob2: s.affId, blob3: s.offerId, blob8: "FR", blob12: "publisher", blob17: click, double1: created,
      }] }));
      expect((await post(status)).status).toBe(200);
      const rows = await env.DB.prepare(`SELECT c.country, c.sub1, cv.status FROM clicks c
        JOIN conversions cv ON cv.click_id = c.id WHERE c.id = ?`).bind(click).all();
      expect(rows.results).toEqual([{ country: "FR", sub1: "publisher", status }]);
    } finally {
      sql.mockRestore();
    }
  });

  it("records clicks to WAE with zero D1 writes, serves /lp?t=, and materializes converted clicks", async () => {
    const seeded = await seedOwnerAndCampaign("wae1");
    const points: Array<{ indexes?: string[]; blobs?: string[]; doubles?: number[] }> = [];
    const mockAe: AnalyticsEngineDataset = {
      writeDataPoint(point) {
        if (!point) return;
        points.push({
          indexes: point.indexes?.map(String),
          blobs: point.blobs?.map((b) => (b == null ? "" : String(b))),
          doubles: point.doubles,
        });
      },
    };
    const waeEnv: Env = {
      ...env,
      APP_URL: "https://capve.app",
      AUTH_SECRET,
      CLICKS_AE: mockAe,
      CLICK_STORAGE_MODE: "wae",
      CF_ACCOUNT_ID: "acc_test_123",
      CF_ANALYTICS_API_TOKEN: "tok_test_123",
    };

    const probe = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ data: [{ ready: 1 }] }));
    // 1. Click redirect on /c/:key -> 0 rows written to D1 clicks, 1 WAE datapoint written.
    const clickRes = await fetchWorker(
      new Request(`https://capve.app/c/${seeded.campaignKey}?sub1=zoneA&sub6=deep6&clickid=ext_lp`, {
        headers: {
          "user-agent": "Mozilla/5.0 Chrome/120.0", "accept-language": "fr", "cf-connecting-ip": "192.0.2.1",
          referer: "https://source.example/path",
        },
        cf: { continent: "EU", region: "IDF", city: "Paris", asOrganization: "Orange" },
      } as RequestInit),
      waeEnv,
    );
    probe.mockRestore();
    expect(clickRes.status).toBe(302);
    const loc = new URL(clickRes.headers.get("location")!);
    const clickId = loc.searchParams.get("click_id")!;
    expect(clickId.startsWith("clk_w_")).toBe(true);

    // Zero rows in D1 clicks table for this campaign!
    const d1Count = await env.DB.prepare("SELECT COUNT(*) AS n FROM clicks WHERE program_id = ?")
      .bind(seeded.programId)
      .first<{ n: number }>();
    expect(d1Count?.n).toBe(0);

    // WAE datapoint captured all fields + CPC cost (5 cents) + billing_count=1 + unique_count=1.
    expect(points).toHaveLength(1);
    expect(points[0]!.indexes).toEqual([seeded.programId]);
    expect(points[0]!.blobs?.[0]).toBe("click");
    expect(points[0]!.blobs?.[11]).toBe("zoneA");
    expect(points[0]!.blobs?.[16]).toBe(clickId);
    expect(points[0]!.doubles?.[1]).toBe(1); // click_count
    expect(points[0]!.doubles?.[2]).toBe(1); // unique_count
    expect(points[0]!.doubles?.[5]).toBe(5); // cost_cents (CPC)
    expect(points[0]!.doubles?.[7]).toBe(1); // billing_count

    // Unique cookie must be set; a repeat click with that cookie records unique_count=0.
    const setCookies = clickRes.headers.getSetCookie?.() ?? [clickRes.headers.get("set-cookie") ?? ""];
    const uniqueCookie = setCookies.find((c) => c.includes(`${uniqueCookieName(seeded.programId)}=`));
    expect(uniqueCookie).toBeTruthy();

    const repeatRes = await fetchWorker(
      new Request(`https://capve.app/c/${seeded.campaignKey}?sub1=zoneA`, {
        headers: {
          "user-agent": "Mozilla/5.0 Chrome/120.0",
          cookie: uniqueCookie!.split(";")[0]!,
        },
      }),
      waeEnv,
    );
    expect(repeatRes.status).toBe(302);
    expect(points).toHaveLength(2);
    expect(points[1]!.doubles?.[2]).toBe(0); // unique_count = 0 (repeat)

    // 2. Follow the signed {lp_click_url} from the lander redirect (still 0 rows in D1 clicks!).
    const lpUrl = loc.searchParams.get("next")!;
    expect(lpUrl).toContain(`/lp/${clickId}?t=`);
    const encoded = new URL(lpUrl).searchParams.get("t")!.split(".")[0]!;
    const body = atob(encoded.replace(/-/g, "+").replace(/_/g, "/"));
    expect(body.charCodeAt(0)).toBe(1); // AES-GCM envelope
    expect(body).not.toContain("192.0.2.1");
    expect(body).not.toContain("Mozilla/5.0");
    const lpRes = await fetchWorker(new Request(lpUrl), waeEnv);
    expect(lpRes.status).toBe(302);
    const offerLoc = new URL(lpRes.headers.get("location")!);
    expect(offerLoc.origin).toBe("https://offer.example.com");
    expect(offerLoc.searchParams.get("cid")).toBe(clickId);
    expect(offerLoc.searchParams.get("s1")).toBe("zoneA");
    expect(points).toHaveLength(3);
    expect(points[2]!.blobs?.[0]).toBe("lp");
    expect(points[2]!.blobs?.[11]).toBe("zoneA"); // sub1 preserved on stateless LP event
    expect(points[2]!.blobs?.[17]).toContain("deep6"); // sub6 preserved on stateless LP event
    expect(points[0]!.blobs?.[18]).toBe(packedGeo);
    expect(points[2]!.blobs?.[18]).toBe(points[0]!.blobs?.[18]);
    expect(points[2]!.blobs?.[19]).toBe(points[0]!.blobs?.[19]);
    expect(JSON.parse(points[2]!.blobs![19]!)).toMatchObject({ ex: "ext_lp", ip: "192.0.2.1", ua: expect.any(String) });
    expect(points[2]!.doubles?.[0]).toBe(points[0]!.doubles![0]); // anchored to original click timestamp
    expect(points[2]!.doubles?.[4]).toBe(1); // lp_count

    // Re-visiting the same signed LP URL with the deduplication cookie must NOT emit another LP event!
    const lpCookies = lpRes.headers.getSetCookie?.() ?? [lpRes.headers.get("set-cookie") ?? ""];
    const lpDedupeCookie = lpCookies.find((c) => c.includes("velo_lp="));
    expect(lpDedupeCookie).toBeTruthy();
    const lpRepeatRes = await fetchWorker(
      new Request(lpUrl, { headers: { cookie: lpDedupeCookie!.split(";")[0]! } }),
      waeEnv,
    );
    expect(lpRepeatRes.status).toBe(302);
    expect(points).toHaveLength(3); // still 3 — duplicate LP click was deduplicated!

    // 3. Fire conversion postback even when WAE returns no rows (simulating sampled-out burst click!).
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
      async () =>
        new Response(JSON.stringify({ data: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    try {
      const pbRes = await fetchWorker(
        new Request(`https://capve.app/click?cnv_id=${encodeURIComponent(clickId)}&payout=12.50&status=approved`),
        waeEnv,
      );
      expect(pbRes.status).toBe(200);
    } finally {
      fetchSpy.mockRestore();
    }

    // Conversion materialized the single converted click row into D1 clicks so joins & FK work.
    const materialized = await env.DB.prepare(
      "SELECT id, program_id, affiliate_id, offer_id FROM clicks WHERE id = ?",
    )
      .bind(clickId)
      .first<{ id: string; program_id: string; affiliate_id: string; offer_id: string | null }>();
    expect(materialized).toEqual({
      id: clickId,
      program_id: seeded.programId,
      affiliate_id: seeded.affId,
      offer_id: seeded.offerId,
    });

    // The same visitor now takes the tokenless D1 route. Repair the missing LP
    // timestamp on the materialized click without emitting a second event.
    const marker = () => env.DB.prepare("SELECT lp_clicked_at FROM clicks WHERE id = ?").bind(clickId).first("lp_clicked_at");
    expect(await marker()).toBeNull();
    const revisit = await fetchWorker(new Request(`https://capve.app/lp/${clickId}`, {
      headers: { cookie: lpDedupeCookie!.split(";")[0]! },
    }), waeEnv);
    expect(revisit.status).toBe(302);
    expect(await marker()).toEqual(expect.any(Number));
    expect(points.filter(point => point.blobs?.[0] === "lp")).toHaveLength(1);

    // Billing trigger MUST NOT increment D1 billing_usage for materialized clk_w_ rows!
    const usage = await env.DB.prepare("SELECT clicks FROM billing_usage WHERE account_id = ?")
      .bind(seeded.userId)
      .first<{ clicks: number }>();
    expect(usage).toBeNull();
  });
});

describe("WAE SQL aggregation with _sample_interval weighting and cutover_at separation", () => {
  it("merges pre-cutover D1 clicks and post-cutover WAE clicks without double-counting materialized clk_w_ rows", async () => {
    const seeded = await seedOwnerAndCampaign("wae2");
    const now = Date.UTC(2026, 5, 15, 12);
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const cutoverAt = now - 3_600_000; // 1 hour ago
    await ensureWaeCutoverAt(env.DB, cutoverAt);
    // Pin exact cutover_at for deterministic boundary test.
    await env.DB.prepare("UPDATE click_storage_state SET cutover_at = ? WHERE id = 1")
      .bind(cutoverAt)
      .run();

    // 2 pre-cutover clicks in D1 (country = DE, sub1 = z_pre, cost = 5 cents each).
    for (let i = 0; i < 2; i++) {
      await env.DB.prepare(
        `INSERT INTO clicks (id, program_id, affiliate_id, country, sub1, cost_cents, is_unique, is_bot, created_at)
         VALUES (?, ?, ?, 'DE', 'z_pre', 5, 1, 0, ?)`,
      )
        .bind(id("clk"), seeded.programId, seeded.affId, cutoverAt - 60_000 - i * 1000)
        .run();
    }

    // 1 materialized converted WAE click in D1 (clk_w_..., post-cutover) with a conversion worth $20.
    const waeClickId = await makeSignedClickId(AUTH_SECRET, {
      program_id: seeded.programId,
      affiliate_id: seeded.affId,
      offer_id: seeded.offerId,
      created_at: cutoverAt + 60_000,
      is_bot: false,
    });
    await env.DB.prepare(
      `INSERT INTO clicks (id, program_id, affiliate_id, offer_id, country, sub1, cost_cents, is_unique, is_bot, created_at)
       VALUES (?, ?, ?, ?, 'US', 'z_wae', 5, 1, 0, ?)`,
    )
      .bind(waeClickId, seeded.programId, seeded.affId, seeded.offerId, cutoverAt + 60_000)
      .run();
    await env.DB.prepare(
      `INSERT INTO conversions (id, program_id, affiliate_id, click_id, order_id, amount_cents, status, currency, created_at)
       VALUES (?, ?, ?, ?, 'ord_wae_1', 2000, 'approved', 'USD', ?)`,
    )
      .bind(id("cnv"), seeded.programId, seeded.affId, waeClickId, cutoverAt + 120_000)
      .run();

    const waeEnv: Env = {
      ...env,
      APP_URL: "https://capve.app",
      AUTH_SECRET,
      CLICKS_AE: { writeDataPoint: () => {} },
      CLICK_STORAGE_MODE: "wae",
      CF_ACCOUNT_ID: "acc_test_123",
      CF_ANALYTICS_API_TOKEN: "tok_test_123",
    };

    // Mock WAE SQL API responses (representing 8 post-cutover US clicks weighted via _sample_interval).
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const sql = String(init?.body ?? "");
      if (sql.includes("SUM(double8 * _sample_interval)")) {
        return new Response(
          JSON.stringify({ data: [{ program_id: seeded.programId, real_clicks: 8 }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (sql.includes("blob8 AS k0")) {
        return new Response(
          JSON.stringify({
            data: [
              { k0: "US", clicks: 8, unique_clicks: 6, bots: 0, lp_clicks: 4, click_cost_cents: 40 },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (sql.includes("blob2 AS affiliate_id")) {
        return new Response(
          JSON.stringify({ data: [{ affiliate_id: seeded.affId, clicks: 8, bots: 0 }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          data: [{ clicks: 8, unique_clicks: 6, bots: 0, lp_clicks: 4, click_cost_cents: 40 }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    try {
      const byCountry = await getGroupedReport(env.DB, seeded.userId, "country", {
        campaign_id: seeded.programId,
        from: cutoverAt - 3_600_000,
        to: now + 60_000,
        storage_env: waeEnv,
      });

      const us = byCountry.find((r) => r.key === "US");
      const de = byCountry.find((r) => r.key === "DE");
      // Exactly 8 WAE US clicks (NOT 9 — materialized clk_w_ row was NOT double-counted!) + 1 conversion + $20 rev.
      expect(us?.metrics.clicks).toBe(8);
      expect(us?.metrics.lp_clicks).toBe(4);
      expect(us?.metrics.cost_cents).toBe(40);
      expect(us?.metrics.leads).toBe(1);
      expect(us?.metrics.revenue_cents).toBe(2000);
      // Pre-cutover D1 DE clicks preserved identically.
      expect(de?.metrics.clicks).toBe(2);
      expect(de?.metrics.cost_cents).toBe(10);

      // Program stats merge D1 (2) + WAE (8) = 10 clicks for the affiliate.
      const program = await env.DB.prepare("SELECT * FROM programs WHERE id = ?")
        .bind(seeded.programId)
        .first<any>();
      const stats = await getProgramStats(env.DB, program, waeEnv);
      expect(stats.totals.clicks).toBe(10);
      expect(stats.totals.conversions).toBe(1);

      // A removable sample is visible after cutover, without a permanent WAE event.
      const sampleId = id("clk");
      await env.DB.prepare(`INSERT INTO clicks (id, program_id, affiliate_id, user_agent, created_at)
        VALUES (?, ?, ?, 'Capve Funnel Test', ?)`)
        .bind(sampleId, seeded.programId, seeded.affId, now - 100).run();
      expect((await getProgramStats(env.DB, program, waeEnv)).totals.clicks).toBe(11);
      await env.DB.prepare("DELETE FROM clicks WHERE id = ?").bind(sampleId).run();
      expect((await getProgramStats(env.DB, program, waeEnv)).totals.clicks).toBe(10);

      // Billing usage sync combines pre-cutover D1 (2) + post-cutover WAE (8) = 10.
      const syncRes = await syncWaeBillingUsage(waeEnv, now);
      expect(syncRes.accountsUpdated).toBeGreaterThanOrEqual(1);
      const period = new Date(now).toISOString().slice(0, 7);
      const usage = await env.DB.prepare(
        "SELECT clicks FROM billing_usage WHERE account_id = ? AND period = ?",
      )
        .bind(seeded.userId, period)
        .first<{ clicks: number }>();
      expect(usage?.clicks).toBe(10);
      await env.DB.prepare("DELETE FROM clicks WHERE program_id = ? AND created_at < ?")
        .bind(seeded.programId, cutoverAt).run();
      fetchSpy.mockImplementation(async () => Response.json({ data: [{ program_id: seeded.programId, real_clicks: 12 }] }));
      await syncWaeBillingUsage(waeEnv, now + 900_000);
      expect(await env.DB.prepare("SELECT clicks FROM billing_usage WHERE account_id = ? AND period = ?")
        .bind(seeded.userId, period).first("clicks")).toBe(14);
      fetchSpy.mockImplementation(async () => Response.json({ data: [{ program_id: seeded.programId, real_clicks: 9 }] }));
      await syncWaeBillingUsage(waeEnv, now + 1_800_000);
      expect(await env.DB.prepare("SELECT clicks FROM billing_usage WHERE account_id = ? AND period = ?")
        .bind(seeded.userId, period).first("clicks")).toBe(11);
    } finally {
      fetchSpy.mockRestore();
      clock.mockRestore();
      // Reset cutover_at so subsequent R2-only tests start clean.
      await env.DB.prepare("UPDATE click_storage_state SET cutover_at = NULL WHERE id = 1").run();
    }
  });
});

describe("lossless D1 -> R2 archive and >90-day query parity", () => {
  it("preserves 100% exact reports, trends, creatives, stats, click logs, and CSV after archiving & pruning >90d D1 rows", async () => {
    const seeded = await seedOwnerAndCampaign("arch1");
    const now = Date.UTC(2026, 11, 10, 12, 0, 0); // Dec 10, 2026
    const DAY = 86_400_000;
    const day120 = now - 120 * DAY; // Aug 12, 2026 (>90d)
    const day105 = now - 105 * DAY; // Aug 27, 2026 (>90d)
    const day5 = now - 5 * DAY;     // Dec 5, 2026 (<90d hot)

    const creativeId = "cr_arch_test_1";
    await env.DB.prepare(
      `INSERT INTO campaign_creatives (id, program_id, name, destination_url, status, created_at, updated_at)
       VALUES (?, ?, 'Creative A', 'https://merchant.example.com/cr1', 'active', ?, ?)`,
    )
      .bind(creativeId, seeded.programId, day120 - DAY, day120 - DAY)
      .run();

    // Seed diverse historical clicks (>90d) + recent clicks (<90d) including bots, repeats, LP clicks, creatives, and conversions.
    const seededClicks = [
      { id: id("clk"), at: day120 + 1000, country: "US", sub1: "zone_a", ip: "1.2.3.4", offer: seeded.offerId, creative: creativeId, unique: 1, bot: 0, lp: day120 + 5000, cost: 10, convert: true, rev: 1500 },
      { id: id("clk"), at: day120 + 2000, country: "US", sub1: "zone_a", ip: "1.2.3.5", offer: seeded.offerId, creative: creativeId, unique: 0, bot: 0, lp: null, cost: 10, convert: false, rev: 0 },
      { id: id("clk"), at: day120 + 3000, country: "DE", sub1: "zone_b", ip: "5.6.7.8", offer: seeded.offerId, creative: null, unique: 1, bot: 1, lp: null, cost: 10, convert: false, rev: 0 },
      { id: id("clk"), at: day105 + 1000, country: "FR", sub1: "zone_a", ip: "9.8.7.6", offer: seeded.offerId, creative: creativeId, unique: 1, bot: 0, lp: day105 + 9000, cost: 15, convert: true, rev: 2500 },
      { id: id("clk"), at: day105 + 2000, country: "FR", sub1: "zone_c", ip: "9.8.7.7", offer: null, creative: null, unique: 1, bot: 0, lp: null, cost: 15, convert: false, rev: 0 },
      { id: id("clk"), at: day5 + 1000, country: "US", sub1: "zone_a", ip: "4.4.4.4", offer: seeded.offerId, creative: creativeId, unique: 1, bot: 0, lp: day5 + 3000, cost: 20, convert: false, rev: 0 },
      { id: id("clk"), at: day5 + 2000, country: "GB", sub1: "zone_d", ip: "8.8.8.8", offer: seeded.offerId, creative: null, unique: 1, bot: 0, lp: null, cost: 20, convert: false, rev: 0 },
    ];

    for (const c of seededClicks) {
      await env.DB.prepare(
        `INSERT INTO clicks (
          id, program_id, affiliate_id, ip, user_agent, path_id, lander_id, offer_id, creative_id,
          traffic_source_id, country, sub1, cost_cents, is_unique, is_bot, lp_clicked_at, created_at
        ) VALUES (?, ?, ?, ?, 'Mozilla/5.0', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(
          c.id,
          seeded.programId,
          seeded.affId,
          c.ip,
          seeded.pathId,
          seeded.landerId,
          c.offer,
          c.creative,
          seeded.sourceId,
          c.country,
          c.sub1,
          c.cost,
          c.unique,
          c.bot,
          c.lp,
          c.at,
        )
        .run();

      if (c.convert) {
        await env.DB.prepare(
          `INSERT INTO conversions (id, program_id, affiliate_id, click_id, order_id, amount_cents, status, event, currency, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 'approved', 'ftd', 'USD', ?)`,
        )
          .bind(id("cnv"), seeded.programId, seeded.affId, c.id, `ord_${c.id}`, c.rev, c.at + 60_000)
          .run();
      }
    }

    const r2Env: Env = {
      ...env,
      APP_URL: "https://capve.app",
      CLICK_STORAGE_MODE: "d1",
      CLICK_HOT_DAYS: "90",
    };
    const from = day120 - DAY;
    const to = now;
    const program = (await env.DB.prepare("SELECT * FROM programs WHERE id = ?")
      .bind(seeded.programId)
      .first<any>())!;

    async function collectCsv(): Promise<string[][]> {
      const rows: string[][] = [];
      for await (const page of exportClickLogCsv(env.DB, seeded.programId, seeded.userId, {
        from,
        to,
        storage_env: r2Env,
      })) {
        rows.push(...page.map((r) => r.map(String)));
      }
      return rows;
    }

    // Snapshot BEFORE archiving (pure D1).
    const before = {
      byDate: await getGroupedReport(env.DB, seeded.userId, "date", { campaign_id: seeded.programId, from, to }),
      byCountry: await getGroupedReport(env.DB, seeded.userId, "country", { campaign_id: seeded.programId, from, to }),
      bySub1: await getGroupedReport(env.DB, seeded.userId, "sub1", { campaign_id: seeded.programId, from, to }),
      byOffer: await getGroupedReport(env.DB, seeded.userId, "offer", { campaign_id: seeded.programId, from, to }),
      byIp: await getGroupedReport(env.DB, seeded.userId, "ip", { campaign_id: seeded.programId, from, to }),
      drilldown: await getGroupedReport(env.DB, seeded.userId, "country", {
        campaign_id: seeded.programId,
        then_by: ["sub1"],
        from,
        to,
      }),
      campaigns: await listCampaignReports(env.DB, seeded.userId, { from, to }),
      trends: await getCampaignTrendsWithCurrency(env.DB, seeded.programId, seeded.userId, { from, to }),
      stats: await getProgramStats(env.DB, program),
      creatives: await creativeClickStats(env.DB, seeded.programId, null, { from, to }),
      clickLog: await listClickLog(env.DB, seeded.programId, { from, to, limit: 50, offset: 0 }),
      csv: await collectCsv(),
    };

    // Retention cron MUST NOT delete unarchived clicks when CLICKS_ARCHIVE is bound.
    const ret = await runRetention({
      DB: env.DB,
      RAW_CLICK_RETENTION_DAYS: "30",
      CLICKS_ARCHIVE: env.CLICKS_ARCHIVE,
    });
    expect(ret.clicks).toBe(0);

    // Run daily archive + prune cron! First run archives; prune waits for pruneGraceMs (60s).
    const cronRes = await runClickArchiveCron(r2Env, now);
    expect(cronRes.archivedD1Days).toBe(2);
    expect(cronRes.archivedD1Clicks).toBe(5);
    expect(cronRes.prunedD1Clicks).toBe(0);
    expect(cronRes.finalizedD1Days).toBe(0);

    // After the 60s grace window, the next cron run prunes the 3 unconverted >90d rows and finalizes both days.
    const pruneRes = await runClickArchiveCron(r2Env, now + 61_000);
    expect(pruneRes.prunedD1Clicks).toBe(3); // 3 unconverted >90d rows pruned!
    expect(pruneRes.finalizedD1Days).toBe(2);

    // Confirm D1 now holds ONLY the 2 converted >90d clicks + 2 recent (<90d) clicks = 4 rows.
    const remainingD1 = await env.DB.prepare("SELECT COUNT(*) AS n FROM clicks WHERE program_id = ?")
      .bind(seeded.programId)
      .first<{ n: number }>();
    expect(remainingD1?.n).toBe(4);

    // Confirm R2 actually stores the rollup and raw objects.
    const archiveRows = await env.DB.prepare(
      "SELECT rollup_key, raw_keys_json, pruned_at FROM click_archive_days WHERE program_id = ? ORDER BY day ASC",
    )
      .bind(seeded.programId)
      .all<{ rollup_key: string; raw_keys_json: string; pruned_at: number | null }>();
    expect(archiveRows.results).toHaveLength(2);
    for (const row of archiveRows.results) {
      expect(row.pruned_at).not.toBeNull();
      expect(await env.CLICKS_ARCHIVE.head(row.rollup_key)).not.toBeNull();
      const rawKeys = JSON.parse(row.raw_keys_json) as string[];
      expect(rawKeys.length).toBeGreaterThan(0);
      expect(await env.CLICKS_ARCHIVE.head(rawKeys[0]!)).not.toBeNull();
    }

    // Re-run EVERY report, trend, stats, creative, click log, and CSV export AFTER pruning!
    const after = {
      byDate: await getGroupedReport(env.DB, seeded.userId, "date", { campaign_id: seeded.programId, from, to, storage_env: r2Env }),
      byCountry: await getGroupedReport(env.DB, seeded.userId, "country", { campaign_id: seeded.programId, from, to, storage_env: r2Env }),
      bySub1: await getGroupedReport(env.DB, seeded.userId, "sub1", { campaign_id: seeded.programId, from, to, storage_env: r2Env }),
      byOffer: await getGroupedReport(env.DB, seeded.userId, "offer", { campaign_id: seeded.programId, from, to, storage_env: r2Env }),
      byIp: await getGroupedReport(env.DB, seeded.userId, "ip", { campaign_id: seeded.programId, from, to, storage_env: r2Env }),
      drilldown: await getGroupedReport(env.DB, seeded.userId, "country", {
        campaign_id: seeded.programId,
        then_by: ["sub1"],
        from,
        to,
        storage_env: r2Env,
      }),
      campaigns: await listCampaignReports(env.DB, seeded.userId, { from, to, storage_env: r2Env }),
      trends: await getCampaignTrendsWithCurrency(env.DB, seeded.programId, seeded.userId, { from, to, storage_env: r2Env }),
      stats: await getProgramStats(env.DB, program, r2Env),
      creatives: await creativeClickStats(env.DB, seeded.programId, null, { from, to, storage_env: r2Env }),
      clickLog: await listClickLog(env.DB, seeded.programId, { from, to, limit: 50, offset: 0 }, r2Env),
      csv: await collectCsv(),
    };

    const sortByKey = <T extends { key: string | null }>(rows: T[]) =>
      [...rows].sort((a, b) => (a.key ?? "").localeCompare(b.key ?? ""));

    expect(after.byDate).toEqual(before.byDate);
    expect(sortByKey(after.byCountry)).toEqual(sortByKey(before.byCountry));
    expect(sortByKey(after.bySub1)).toEqual(sortByKey(before.bySub1));
    expect(sortByKey(after.byOffer)).toEqual(sortByKey(before.byOffer));
    expect(sortByKey(after.byIp)).toEqual(sortByKey(before.byIp));
    expect(sortByKey(after.drilldown)).toEqual(sortByKey(before.drilldown));
    expect(after.campaigns).toEqual(before.campaigns);
    expect(after.trends).toEqual(before.trends);
    expect(after.stats).toEqual(before.stats);
    expect(sortByKey(after.creatives.rows)).toEqual(sortByKey(before.creatives.rows));
    expect(after.creatives.currency).toBe(before.creatives.currency);
    expect(after.clickLog).toEqual(before.clickLog);
    expect(after.csv).toEqual(before.csv);

    // Idempotency: re-running archive + prune is a zero-work no-op.
    const rerunArchive = await archiveD1ClicksToR2(r2Env, { now });
    const rerunPrune = await pruneArchivedD1Clicks(r2Env, { now });
    expect(rerunArchive).toEqual({ archivedDays: 0, archivedClicks: 0 });
    expect(rerunPrune).toEqual({ prunedClicks: 0, finalizedDays: 0 });

    // Delayed conversion (>90d) on a pruned legacy clk_... click restores it from R2 without inflating billing_usage!
    const prunedLegacyClick = seededClicks[1]!; // unconverted >90d click that was pruned from D1
    const beforeRestore = await env.DB.prepare("SELECT id FROM clicks WHERE id = ?")
      .bind(prunedLegacyClick.id)
      .first();
    expect(beforeRestore).toBeNull();

    const delayedPb = await fetchWorker(
      new Request(
        `https://capve.app/click?cnv_id=${encodeURIComponent(prunedLegacyClick.id)}&payout=19.99&status=approved`,
      ),
      { ...r2Env, AUTH_SECRET },
    );
    expect(delayedPb.status).toBe(200);

    const restoredRow = await env.DB.prepare(
      "SELECT id, program_id, country, sub1, offer_id FROM clicks WHERE id = ?",
    )
      .bind(prunedLegacyClick.id)
      .first<{ id: string; program_id: string; country: string | null; sub1: string | null; offer_id: string | null }>();
    expect(restoredRow).toEqual({
      id: prunedLegacyClick.id,
      program_id: seeded.programId,
      country: "US",
      sub1: "zone_a",
      offer_id: seeded.offerId,
    });
  });

  it("archives WAE backlog + raw NDJSON + mid-day cutover pre-cutover D1 slice, and applies WAE cost updates despite materialized D1 rows", async () => {
    const seeded = await seedOwnerAndCampaign("wae3");
    const DAY = 86_400_000;
    const now = Date.now();
    const cutoverDay = new Date(now - 5 * DAY).toISOString().slice(0, 10);
    const cutoverDayStart = Date.parse(`${cutoverDay}T00:00:00Z`);
    const cutoverAt = Date.parse(`${cutoverDay}T12:00:00Z`);
    const dayAfter = new Date(now - 4 * DAY).toISOString().slice(0, 10);

    await env.DB.prepare("UPDATE click_storage_state SET cutover_at = ? WHERE id = 1")
      .bind(cutoverAt)
      .run();

    // 1. Pre-cutover D1 click on cutover day (06:00 UTC, DE, zone_pre).
    const preClickId = id("clk");
    await env.DB.prepare(
      `INSERT INTO clicks (id, program_id, affiliate_id, country, sub1, cost_cents, is_unique, is_bot, created_at)
       VALUES (?, ?, ?, 'DE', 'zone_pre', 10, 1, 0, ?)`,
    )
      .bind(preClickId, seeded.programId, seeded.affId, cutoverDayStart + 6 * 3_600_000)
      .run();

    // 2. Materialized post-cutover WAE converted click in D1 (15:00 UTC) so we verify cost updates still emit WAE delta!
    const waeClickId = await makeSignedClickId(AUTH_SECRET, {
      program_id: seeded.programId,
      affiliate_id: seeded.affId,
      offer_id: seeded.offerId,
      created_at: cutoverAt + 3 * 3_600_000,
      is_bot: false,
    });
    await env.DB.prepare(
      `INSERT INTO clicks (id, program_id, affiliate_id, offer_id, country, sub1, cost_cents, is_unique, is_bot, created_at)
       VALUES (?, ?, ?, ?, 'US', 'zone_post', 5, 1, 0, ?)`,
    )
      .bind(waeClickId, seeded.programId, seeded.affId, seeded.offerId, cutoverAt + 3 * 3_600_000)
      .run();

    const adjustments: Array<{ indexes?: string[]; blobs?: string[]; doubles?: number[] }> = [];
    const waeEnv: Env = {
      ...env,
      APP_URL: "https://capve.app",
      AUTH_SECRET,
      CLICKS_AE: {
        writeDataPoint(point) {
          if (!point) return;
          adjustments.push({
            indexes: point.indexes?.map(String),
            blobs: point.blobs?.map((b) => (b == null ? "" : String(b))),
            doubles: point.doubles,
          });
        },
      },
      CLICK_STORAGE_MODE: "wae",
      CF_ACCOUNT_ID: "acc_test_123",
      CF_ANALYTICS_API_TOKEN: "tok_test_123",
    };

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const sql = String(init?.body ?? "");
      if (sql.includes("AS point_id")) {
        return Response.json({ data: [] });
      }
      // Active program/day backlog query (returns 2 missed days: cutoverDay and dayAfter).
      if (sql.includes("GROUP BY program_id, day")) {
        return new Response(
          JSON.stringify({
            data: [
              { program_id: seeded.programId, day: cutoverDay },
              { program_id: seeded.programId, day: dayAfter },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      // LP timestamps query
      if (sql.includes("blob1 = 'lp'")) {
        return new Response(
          JSON.stringify({ data: [{ click_id: waeClickId, lp_weight: 10, lp_at: cutoverAt + 3 * 3_600_000 + 5000 }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      // Raw WAE clicks export query
      if (sql.includes("SELECT blob2, blob3, blob4")) {
        const isCutoverSlice = sql.includes(`double1 >= ${cutoverAt}`);
        return new Response(
          JSON.stringify({
            data: isCutoverSlice
              ? [
                  {
                    blob2: seeded.affId,
                    blob3: seeded.offerId,
                    blob4: seeded.landerId,
                    blob5: seeded.pathId,
                    blob6: seeded.sourceId,
                    blob7: "",
                    blob8: "US",
                    blob9: "desktop",
                    blob10: "macOS",
                    blob11: "Chrome",
                    blob12: "zone_post",
                    blob13: "ext_camp_9",
                    blob14: "",
                    blob15: "",
                    blob16: "",
                    blob17: waeClickId,
                    blob18: "",
                    blob19: "",
                    blob20: JSON.stringify({ ip: "10.0.0.1", ua: "Chrome" }),
                    double1: cutoverAt + 3 * 3_600_000,
                    double3: 1,
                    double4: 0,
                    double6: 5,
                    double7: 0,
                    sample_interval: 4,
                  },
                ]
              : [
                  {
                    blob2: seeded.affId,
                    blob3: seeded.offerId,
                    blob4: "",
                    blob5: "",
                    blob6: seeded.sourceId,
                    blob7: "",
                    blob8: "FR",
                    blob9: "mobile",
                    blob10: "iOS",
                    blob11: "Safari",
                    blob12: "zone_day2",
                    blob13: "",
                    blob14: "",
                    blob15: "",
                    blob16: "",
                    blob17: "clk_w_day2_sample",
                    blob18: "",
                    blob19: "",
                    blob20: JSON.stringify({ ip: "10.0.0.2" }),
                    double1: Date.parse(`${dayAfter}T08:00:00Z`),
                    double3: 1,
                    double4: 0,
                    double6: 5,
                    double7: 0,
                  },
                ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      // Cost groups query for distributed cost updates and raw archive reconciliation
      if (sql.includes("AS hour_mid_ms")) {
        const day2 = Date.parse(`${dayAfter}T00:00:00Z`);
        if (sql.includes(`double1 >= ${day2}`)) return Response.json({ data: [{
          hour_mid_ms: day2 + 8 * 3_600_000, min_click_ms: day2 + 8 * 3_600_000,
          blob2: seeded.affId, blob3: seeded.offerId, blob6: seeded.sourceId,
          blob8: "FR", blob9: "mobile", blob10: "iOS", blob11: "Safari", blob12: "zone_day2", blob20: JSON.stringify({ ip: "10.0.0.2" }),
          event_kind: "click", clicks: 1, cost_cents: 5, in_range_clicks: 1, in_range_cost_cents: 5,
        }] });
        const isAdjCheck = sql.includes("blob17 = ''");
        return new Response(
          JSON.stringify({
            data: isAdjCheck
              ? [
                  {
                    hour_mid_ms: cutoverAt + 3 * 3_600_000,
                    blob2: seeded.affId,
                    blob3: seeded.offerId,
                    blob4: seeded.landerId,
                    blob5: seeded.pathId,
                    blob6: seeded.sourceId,
                    blob7: "",
                    blob8: "US",
                    blob9: "desktop",
                    blob10: "macOS",
                    blob11: "Chrome",
                    blob12: "zone_post",
                    blob13: "ext_camp_9",
                    blob14: "",
                    blob15: "",
                    blob16: "",
                    blob18: "",
                    blob19: "",
                    blob20: JSON.stringify({ ip: "10.0.0.1", ua: "Chrome" }),
                    clicks: 4,
                    bots: 0,
                    cost_cents: 20,
                    unknown_costs: 0,
                  },
                ]
              : [
                  {
                    hour_mid_ms: cutoverAt + 3 * 3_600_000,
                    blob2: seeded.affId,
                    blob3: seeded.offerId,
                    blob4: seeded.landerId,
                    blob5: seeded.pathId,
                    blob6: seeded.sourceId,
                    blob7: "",
                    blob8: "US",
                    blob9: "desktop",
                    blob10: "macOS",
                    blob11: "Chrome",
                    blob12: "zone_post",
                    blob13: "ext_camp_9",
                    blob14: "",
                    blob15: "",
                    blob16: "",
                    blob18: "",
                    blob19: "",
                    blob20: JSON.stringify({ ip: "10.0.0.1", ua: "Chrome" }),
                    clicks: 4,
                    bots: 0,
                    cost_cents: 100,
                    unknown_costs: 0,
                  },
                ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      // Check for cost_adj rows when reconciling raw archive costs
      if (sql.includes("blob1 = 'cost_adj'")) {
        const isCutover = sql.includes(`double1 >= ${cutoverAt}`);
        return new Response(
          JSON.stringify({ data: [{ adj_total: isCutover ? 80 : 0, adj_rows: isCutover ? 1 : 0 }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      // Grouped WAE aggregate queries (campaign, hour, dims)
      if (sql.includes("GROUP BY k0")) {
        const keyVal = sql.includes("blob8 AS k0")
          ? "US"
          : sql.includes("blob12 AS k0")
            ? "zone_post"
            : sql.includes("%H")
              ? "15"
              : "";
        return new Response(
          JSON.stringify({
            data: [{ k0: keyVal, clicks: 4, unique_clicks: 4, bots: 0, lp_clicks: 1, click_cost_cents: 20 }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          data: [{ clicks: 4, unique_clicks: 4, bots: 0, lp_clicks: 1, click_cost_cents: 20, cost_cents: 20 }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    try {
      // A. Multi-filter cost update spanning post-cutover WAE window WITH a materialized clk_w_ row
      //    in D1 must STILL emit a WAE cost_adj datapoint carrying all filter dims (delta = 100 - 20 = +80).
      const costRes = await applyCostUpdate(
        env.DB,
        {
          userId: seeded.userId,
          programId: seeded.programId,
          from: cutoverAt,
          to: cutoverAt + 6 * 3_600_000,
          filters: [
            { dim: "sub1", value: "zone_post" },
            { dim: "sub2", value: "ext_camp_9" },
          ],
          origin: "api",
          totalCents: 100,
        },
        waeEnv,
        { remaining: 0 },
      );
      // The durable ledger is available before any sampled SQL receipts.
      expect(adjustments).toHaveLength(0);

      await expect(serializeCostUpdate(waeEnv, {
        userId: seeded.userId, from: cutoverAt, to: cutoverAt + 6 * 3_600_000,
      }, async () => "ready")).rejects.toThrow("overlapping spend");
      await resumeCostBatches(waeEnv, { remaining: 200 });
      expect(costRes.clicks_updated).toBe(4);
      expect(adjustments).toHaveLength(1);
      expect(adjustments[0]!.blobs?.[0]).toBe("cost_adj");
      expect(adjustments[0]!.blobs?.[7]).toBe("US"); // distributed onto actual click's country!
      expect(adjustments[0]!.blobs?.[11]).toBe("zone_post");
      expect(adjustments[0]!.blobs?.[12]).toBe("ext_camp_9");
      expect(adjustments[0]!.doubles?.[0]).toBe(cutoverAt + 3 * 3_600_000); // distributed onto actual click hour!
      expect(adjustments[0]!.doubles?.[5]).toBe(80);

      // B. Truncated WAE raw export (rawPageSize=1, maxRawPages=1 while 1 row returned = full page)
      //    must NOT finalize the archive watermark!
      const truncatedRes = await archiveWaeDaysToR2(waeEnv, {
        now,
        rawPageSize: 1,
        maxRawPages: 1,
      });
      expect(truncatedRes.archivedDays).toBe(0);
      const afterTruncated = await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM click_archive_days WHERE program_id = ?",
      )
        .bind(seeded.programId)
        .first<{ n: number }>();
      expect(afterTruncated?.n).toBe(0);

      // C. Complete WAE archive backlog: archives BOTH missed days (cutoverDay + dayAfter), writes raw NDJSON,
      //    and merges the pre-cutover D1 click (DE / zone_pre) into cutoverDay's rollup & raw NDJSON!
      const res = await archiveWaeDaysToR2(waeEnv, { now });
      expect(res.archivedDays).toBe(2);

      const cutoverMeta = await env.DB.prepare(
        "SELECT rollup_key, raw_keys_json, clicks_count, pruned_at FROM click_archive_days WHERE program_id = ? AND day = ?",
      )
        .bind(seeded.programId, cutoverDay)
        .first<{ rollup_key: string; raw_keys_json: string; clicks_count: number; pruned_at: number | null }>();
      expect(cutoverMeta?.clicks_count).toBe(5); // 1 pre-cutover D1 + 4 post-cutover WAE!
      expect(cutoverMeta?.pruned_at).toBeNull(); // still has pre-cutover D1 click to prune after >90d!
      const cutoverRawKeys = JSON.parse(cutoverMeta!.raw_keys_json) as string[];
      expect(cutoverRawKeys.length).toBeGreaterThan(0);

      const rollup = await getGzipJson<DailyClickRollup>(env.CLICKS_ARCHIVE, cutoverMeta!.rollup_key);
      expect(rollup?.total.clicks).toBe(5);
      expect(rollup?.byDim.country?.US?.lp_clicks).toBe(10);
      expect(rollup?.byDim.country?.DE?.clicks).toBe(1);
      expect(rollup?.byDim.country?.US?.clicks).toBe(4);

      const rawClicks = await readGzipNdjson<ArchivedRawClick>(env.CLICKS_ARCHIVE, cutoverRawKeys[0]!);
      expect(rawClicks.map((c) => c.id)).toContain(preClickId);
      expect(rawClicks.map((c) => c.id)).toContain(waeClickId);
      const rawWae = rawClicks.find((c) => c.id === waeClickId);
      expect(rawWae?.lp_clicked_at).toBe(cutoverAt + 3 * 3_600_000 + 5000);
      // Raw WAE archive preserves reconciled per-click adjusted cost (100 cents / 4 humans = 25 cents)!
      expect(rawWae?.cost_cents).toBe(25);

      // D. Retroactive cost update on an already-archived hot WAE day invalidates its watermark so
      //    the next archive run re-snapshots it with the updated spend.
      const dayAfterStart = Date.parse(`${dayAfter}T00:00:00Z`);
      await applyCostUpdate(
        env.DB,
        {
          userId: seeded.userId,
          programId: seeded.programId,
          from: dayAfterStart,
          to: dayAfterStart + 9 * 3_600_000,
          origin: "api",
          totalCents: 250,
        },
        waeEnv,
        { remaining: 0 },
      );
      const invalidated = await env.DB.prepare(
        "SELECT day, needs_refresh FROM click_archive_days WHERE program_id = ? AND day = ?",
      )
        .bind(seeded.programId, dayAfter)
        .first<{ day: string; needs_refresh: number }>();
      expect(invalidated?.needs_refresh).toBe(1);
      expect((await archiveWaeDaysToR2(waeEnv, { now })).archivedDays).toBe(1);
      const published = await env.DB.prepare(
        "SELECT needs_refresh, rollup_key FROM click_archive_days WHERE program_id = ? AND day = ?",
      ).bind(seeded.programId, dayAfter).first<ArchiveDayRow>();
      expect(published?.needs_refresh).toBe(0);
      const snapshot = await getGzipJson<DailyClickRollup>(env.CLICKS_ARCHIVE, published!.rollup_key);
      expect(snapshot?.total.click_cost_cents).toBe(250);
      await resumeCostBatches(waeEnv, { remaining: 200 });
      expect((await archiveWaeDaysToR2(waeEnv, { now })).archivedDays).toBe(0);
      expect((await getGzipJson<DailyClickRollup>(env.CLICKS_ARCHIVE, published!.rollup_key))?.total.click_cost_cents).toBe(250);
    } finally {
      fetchSpy.mockRestore();
      await env.DB.prepare("UPDATE click_storage_state SET cutover_at = NULL WHERE id = 1").run();
    }
  });

  it("falls back to raw NDJSON when a dimension exceeds the rollup key cap", async () => {
    const seeded = await seedOwnerAndCampaign("ovf1");
    const now = Date.UTC(2026, 11, 10, 12, 0, 0);
    const oldDay = now - 110 * 86_400_000;

    for (const sub of ["z1", "z2", "z3"]) {
      await env.DB.prepare(
        `INSERT INTO clicks (id, program_id, affiliate_id, sub1, cost_cents, is_unique, is_bot, created_at)
         VALUES (?, ?, ?, ?, 5, 1, 0, ?)`,
      )
        .bind(id("clk"), seeded.programId, seeded.affId, sub, oldDay + 1000)
        .run();
    }

    const r2Env: Env = {
      ...env,
      APP_URL: "https://capve.app",
      CLICK_STORAGE_MODE: "d1",
      CLICK_HOT_DAYS: "90",
    };

    // Archive with maxKeysPerDim=2 so `sub1` (3 distinct keys) overflows and records overflowDims.
    const archived = await archiveD1ClicksToR2(r2Env, { now, maxKeysPerDim: 2 });
    expect(archived.archivedDays).toBe(1);
    await pruneArchivedD1Clicks(r2Env, { now });

    const meta = await env.DB.prepare(
      "SELECT rollup_key FROM click_archive_days WHERE program_id = ?",
    )
      .bind(seeded.programId)
      .first<{ rollup_key: string }>();
    const rollup = await getGzipJson<DailyClickRollup>(env.CLICKS_ARCHIVE, meta!.rollup_key);
    expect(rollup?.overflowDims).toContain("sub1");

    // Grouped report on sub1 MUST fall back to raw NDJSON and return ALL 3 zones (no silent truncation!).
    const rows = await getGroupedReport(env.DB, seeded.userId, "sub1", {
      campaign_id: seeded.programId,
      from: oldDay - 86_400_000,
      to: now,
      storage_env: r2Env,
    });
    expect(rows.map((r) => r.key).sort()).toEqual(["z1", "z2", "z3"]);
    expect(rows.reduce((sum, r) => sum + r.metrics.clicks, 0)).toBe(3);
  });

  it("reads complete tiered WAE + D1 cohort in analyzeBidding including zero-conversion zones", async () => {
    const seeded = await seedOwnerAndCampaign("bid1");
    const now = Date.now();
    const cutoverAt = now - 48 * 3_600_000;
    await env.DB.prepare("UPDATE click_storage_state SET cutover_at = ? WHERE id = 1")
      .bind(cutoverAt)
      .run();

    await env.DB.prepare(
      `INSERT INTO bidding_settings (program_id, config, revision, next_run_at)
       VALUES (?, ?, 1, 0)`,
    )
      .bind(
        seeded.programId,
        JSON.stringify({
          enabled: true,
          dimension: "sub1",
          window_hours: 24,
          conversion_lag_hours: 1,
          min_clicks: 10,
          currency: "USD",
        }),
      )
      .run();

    // Only the 1 converted click for zone_win exists in D1 (materialized clk_w_);
    // zone_lose has 25 clicks in WAE and 0 conversions (0 rows in D1!).
    const winClickId = await makeSignedClickId(AUTH_SECRET, {
      program_id: seeded.programId,
      affiliate_id: seeded.affId,
      offer_id: seeded.offerId,
      created_at: now - 5 * 3_600_000,
      is_bot: false,
    });
    await env.DB.prepare(
      `INSERT INTO clicks (id, program_id, affiliate_id, offer_id, sub1, cost_cents, is_unique, is_bot, created_at)
       VALUES (?, ?, ?, ?, 'zone_win', 10, 1, 0, ?)`,
    )
      .bind(winClickId, seeded.programId, seeded.affId, seeded.offerId, now - 5 * 3_600_000)
      .run();
    await env.DB.prepare(
      `INSERT INTO conversions (id, program_id, affiliate_id, click_id, order_id, amount_cents, status, currency, created_at)
       VALUES (?, ?, ?, ?, 'ord_bid_1', 500, 'approved', 'USD', ?)`,
    )
      .bind(id("cnv"), seeded.programId, seeded.affId, winClickId, now - 4 * 3_600_000)
      .run();

    const waeEnv: Env = {
      ...env,
      APP_URL: "https://capve.app",
      AUTH_SECRET,
      CLICKS_AE: { writeDataPoint: () => {} },
      CLICK_STORAGE_MODE: "wae",
      CF_ACCOUNT_ID: "acc_test_123",
      CF_ANALYTICS_API_TOKEN: "tok_test_123",
      AI: {
        run: async (_model: string, input: { messages: Array<{ content: string }> }) => {
          const evidence = JSON.parse(input.messages[1]!.content) as Array<{
            id: number;
            allowed_change_pct: number;
          }>;
          return {
            choices: [
              {
                finish_reason: "stop",
                message: {
                  content: JSON.stringify({
                    decisions: evidence.map((e) => ({
                      id: e.id,
                      change_pct: e.allowed_change_pct,
                      reason: "Based on tiered WAE+D1 cohort evidence.",
                    })),
                  }),
                },
              },
            ],
          };
        },
      } as unknown as Ai,
    };

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          data: [
            { k: "zone_win", human_clicks: 20, cost_cents: 1000, unknown_costs: 0 },
            { k: "zone_lose", human_clicks: 25, cost_cents: 1250, unknown_costs: 0 },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    try {
      const run = await analyzeBidding(waeEnv, seeded.programId, seeded.userId, now);
      const byZone = new Map(run.result.decisions.map((d) => [d.zone, d]));
      // Both zones appear with full WAE clicks & spend (zone_win loses money: $5 rev vs $10 cost!).
      expect(byZone.get("zone_lose")?.clicks).toBe(25);
      expect(byZone.get("zone_lose")?.cost_cents).toBe(1250);
      expect(byZone.get("zone_lose")?.conversions).toBe(0);
      expect(byZone.get("zone_win")?.clicks).toBe(20);
      expect(byZone.get("zone_win")?.cost_cents).toBe(1000);
      expect(byZone.get("zone_win")?.conversions).toBe(1);
      expect(byZone.get("zone_win")?.revenue_cents).toBe(500);
      expect(byZone.get("zone_win")?.change_pct).toBeLessThan(0);
    } finally {
      fetchSpy.mockRestore();
      await env.DB.prepare("UPDATE click_storage_state SET cutover_at = NULL WHERE id = 1").run();
    }
  });

  it("handles deep WAE click-log pagination (>2000 offset), WAE onboarding click detection, and fractional-hour TZ R2 rollups", async () => {
    const seeded = await seedOwnerAndCampaign("p2fix");
    const now = Date.UTC(2026, 11, 10, 12, 0, 0);
    const cutoverAt = now - 24 * 3_600_000;
    await env.DB.prepare("UPDATE click_storage_state SET cutover_at = ? WHERE id = 1")
      .bind(cutoverAt)
      .run();

    const waeEnv: Env = {
      ...env,
      APP_URL: "https://capve.app",
      AUTH_SECRET,
      CLICKS_AE: { writeDataPoint: () => {} },
      CLICK_STORAGE_MODE: "wae",
      CF_ACCOUNT_ID: "acc_test_123",
      CF_ANALYTICS_API_TOKEN: "tok_test_123",
    };

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const sql = String(init?.body ?? "");
      if (sql.includes("SELECT COUNT() AS n")) {
        return new Response(JSON.stringify({ data: [{ n: 3_000 }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (sql.includes("OFFSET 2499")) {
        return Response.json({ data: [{ id: "clk_w_mixed", affiliate_id: seeded.affId, created_at: cutoverAt + 5000 }] });
      }
      if (sql.includes("OFFSET 2500")) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: "clk_w_deep_2501",
                affiliate_id: seeded.affId,
                offer_id: seeded.offerId,
                lander_id: "",
                path_id: "",
                raw_meta: JSON.stringify({ ip: "1.1.1.1", ua: "Chrome" }),
                created_at: cutoverAt + 10_000,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (sql.includes("AND double8 > 0")) {
        return new Response(JSON.stringify({ data: [{ program_id: seeded.programId }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    try {
      // 1. Deep pagination (offset=2500 > 2000 cap) fetches directly from WAE at OFFSET 2500.
      const deepPage = await listClickLog(
        env.DB,
        seeded.programId,
        { from: cutoverAt, to: now, limit: 50, offset: 2500 },
        waeEnv,
      );
      expect(deepPage.map((r) => r.id)).toEqual(["clk_w_deep_2501"]);

      // 2. Onboarding detects real WAE clicks even when 0 rows exist in D1 `clicks`.
      const ob = await onboardingStatus(env.DB, seeded.userId, waeEnv);
      expect(ob.steps.click).toBe(true);
      expect(ob.nextStep).toBe("conversion");
      await env.DB.prepare("INSERT INTO clicks(id, program_id, affiliate_id, created_at) VALUES ('fallback', ?, ?, ?)")
        .bind(seeded.programId, seeded.affId, now - 1).run();
      fetchSpy.mockClear();
      const mixed = await listClickLog(env.DB, seeded.programId,
        { from: cutoverAt, to: now, limit: 1, offset: 2500 }, waeEnv);
      expect(mixed.map(row => row.id)).toEqual(["clk_w_mixed"]);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      // Insert a newer sample after the D1 count, during the remote count.
      // This page must use the same one-row local prefix it used for the seek.
      fetchSpy.mockImplementationOnce(async (_, init) => {
        expect(String(init?.body)).toContain("SELECT COUNT() AS n");
        await env.DB.prepare(`INSERT INTO clicks(id, program_id, affiliate_id, created_at, user_agent)
          VALUES ('new-sample', ?, ?, ?, 'Capve Funnel Test')`).bind(seeded.programId, seeded.affId, now).run();
        return Response.json({ data: [{ n: 3000 }] });
      });
      const concurrent = await listClickLog(env.DB, seeded.programId,
        { from: cutoverAt, to: now, limit: 1, offset: 2500 }, waeEnv);
      expect(concurrent.map(row => row.id)).toEqual(["clk_w_mixed"]);
      await env.DB.prepare("DELETE FROM clicks WHERE id IN ('fallback', 'new-sample')").run();
    } finally {
      fetchSpy.mockRestore();
      await env.DB.prepare("UPDATE click_storage_state SET cutover_at = NULL WHERE id = 1").run();
    }

    // 3. Fractional timezone offset (UTC+05:30 = +330 min): an 18:45 UTC click on Aug 12
    //    belongs to Aug 13 local time (00:15 IST), not Aug 12 (18:00 UTC = 23:30 IST)!
    const fracClickAt = Date.UTC(2026, 7, 12, 18, 45, 0); // 2026-08-12 18:45 UTC = 2026-08-13 00:15 UTC+05:30
    await env.DB.prepare(
      `INSERT INTO clicks (id, program_id, affiliate_id, country, cost_cents, is_unique, is_bot, created_at)
       VALUES (?, ?, ?, 'IN', 5, 1, 0, ?)`,
    )
      .bind(id("clk"), seeded.programId, seeded.affId, fracClickAt)
      .run();

    const r2Env: Env = {
      ...env,
      APP_URL: "https://capve.app",
      CLICK_STORAGE_MODE: "d1",
      CLICK_HOT_DAYS: "90",
    };
    await archiveD1ClicksToR2(r2Env, { now });
    await pruneArchivedD1Clicks(r2Env, { now });

    const byDateIst = await getGroupedReport(env.DB, seeded.userId, "date", {
      campaign_id: seeded.programId,
      from: Date.UTC(2026, 7, 12, 0, 0, 0),
      to: Date.UTC(2026, 7, 14, 0, 0, 0),
      tz_offset_minutes: 330,
      storage_env: r2Env,
    });
    expect(byDateIst.map((r) => r.key)).toEqual(["2026-08-13"]);
    expect(byDateIst[0]?.metrics.clicks).toBe(1);
  });

  it("supports external_id WAE cost updates idempotently, invalidates archived days on late LP clicks, and reconciles archived D1 cost updates in R2", async () => {
    const seeded = await seedOwnerAndCampaign("5501");
    const now = Date.now();
    const yesterdayMs = now - 26 * 3_600_000;
    const yesterdayDay = utcDayString(yesterdayMs);
    const cutoverAt = now - 5 * 86_400_000;
    await env.DB.prepare(
      "INSERT INTO click_storage_state (id, cutover_at) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET cutover_at = excluded.cutover_at",
    )
      .bind(cutoverAt)
      .run();

    const writtenPoints: Array<{ indexes?: string[]; blobs?: string[]; doubles?: number[] }> = [];
    const mockAe: AnalyticsEngineDataset = {
      writeDataPoint(dp) {
        if (!dp) return;
        writtenPoints.push({
          indexes: dp.indexes?.map(String),
          blobs: dp.blobs?.map((b) => (typeof b === "string" ? b : "")),
          doubles: dp.doubles,
        });
      },
    };

    const waeEnv: Env = {
      ...env,
      APP_URL: "https://capve.app",
      AUTH_SECRET,
      CLICK_STORAGE_MODE: "wae",
      CLICK_HOT_DAYS: "90",
      CF_ACCOUNT_ID: "acct-r5",
      CF_ANALYTICS_API_TOKEN: "tok-r5",
      CLICKS_AE: mockAe,
      CLICKS_AE_DATASET: "capve_clicks",
    };

    // 1. external_id-filtered WAE cost update + idempotency + raw archive reconciliation.
    const hourMid = Math.floor(yesterdayMs / 3_600_000) * 3_600_000 + 1_800_000;
    let appliedFirstAdj = false;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const sql = String(init?.body ?? "");
      if (sql.includes("AS point_id")) return Response.json({ data: appliedFirstAdj ? [{ point_id: writtenPoints[0]?.blobs?.[16] }] : [] });
      if (sql.includes("blob20")) {
        const rows: Array<Record<string, unknown>> = [
          {
            hour_mid_ms: hourMid,
            blob2: seeded.affId,
            blob3: seeded.offerId,
            blob4: "",
            blob5: "",
            blob6: "",
            blob7: "",
            blob8: "US",
            blob9: "desktop",
            blob10: "",
            blob11: "",
            blob12: "",
            blob13: "",
            blob14: "",
            blob15: "",
            blob16: "",
            blob18: "",
            blob19: "",
            blob20: JSON.stringify({ ip: "1.2.3.4", ex: "ext-A" }),
            in_range_clicks: 1,
            in_range_bots: 0,
            in_range_cost_cents: 100,
            in_range_unknown_costs: 0,
            hour_clicks: 1,
            hour_bots: 0,
            hour_cost_cents: 100,
            hour_unknown_costs: 0,
            anchor_ms: hourMid,
          },
          {
            hour_mid_ms: hourMid,
            blob2: seeded.affId,
            blob3: seeded.offerId,
            blob4: "",
            blob5: "",
            blob6: "",
            blob7: "",
            blob8: "US",
            blob9: "desktop",
            blob10: "",
            blob11: "",
            blob12: "",
            blob13: "",
            blob14: "",
            blob15: "",
            blob16: "",
            blob18: "",
            blob19: "",
            blob20: JSON.stringify({ ip: "5.6.7.8", ex: "ext-B" }),
            in_range_clicks: 1,
            in_range_bots: 0,
            in_range_cost_cents: 200,
            in_range_unknown_costs: 0,
            hour_clicks: 1,
            hour_bots: 0,
            hour_cost_cents: 200,
            hour_unknown_costs: 0,
            anchor_ms: hourMid,
          },
        ];
        if (appliedFirstAdj && !sql.includes("blob17 = ''")) {
          rows.push({
            hour_mid_ms: hourMid,
            blob2: seeded.affId,
            blob3: seeded.offerId,
            blob4: "",
            blob5: "",
            blob6: "",
            blob7: "",
            blob8: "US",
            blob9: "desktop",
            blob10: "",
            blob11: "",
            blob12: "",
            blob13: "",
            blob14: "",
            blob15: "",
            blob16: "",
            blob18: "",
            blob19: "",
            blob20: JSON.stringify({ ex: "ext-A" }),
            in_range_clicks: 0,
            in_range_bots: 0,
            in_range_cost_cents: 650,
            in_range_unknown_costs: 0,
            hour_clicks: 0,
            hour_bots: 0,
            hour_cost_cents: 650,
            hour_unknown_costs: 0,
            anchor_ms: 0,
          });
        }
        return new Response(JSON.stringify({ data: rows }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    try {
      const first = await applyCostUpdate(
        env.DB,
        {
          userId: seeded.userId,
          programId: seeded.programId,
          from: yesterdayMs - 3_600_000,
          to: now,
          filters: [{ dim: "external_id", value: "ext-A" }],
          totalCents: 750,
        },
        waeEnv,
      );
      expect(first.clicks_updated).toBe(1);
      expect(writtenPoints.length).toBe(1);
      expect(writtenPoints[0]?.blobs?.[0]).toBe("cost_adj");
      expect(JSON.parse(writtenPoints[0]!.blobs![19]!)).toMatchObject({ ip: "1.2.3.4", ex: "ext-A" });
      expect(writtenPoints[0]?.doubles?.[5]).toBe(650);

      // Repeat the exact same external_id update: must merge click + cost_adj and emit 0 new points!
      // A stale SQL read must never authorize a duplicate delta.
      await expect(applyCostUpdate(env.DB, {
        userId: seeded.userId, programId: seeded.programId, from: yesterdayMs - 3_600_000,
        to: now, filters: [{ dim: "external_id", value: "ext-A" }], totalCents: 750,
      }, waeEnv)).resolves.toMatchObject({ clicks_updated: 1 });
      expect(writtenPoints).toHaveLength(1);
      appliedFirstAdj = true;
      const second = await applyCostUpdate(
        env.DB,
        {
          userId: seeded.userId,
          programId: seeded.programId,
          from: yesterdayMs - 3_600_000,
          to: now,
          filters: [{ dim: "external_id", value: "ext-A" }],
          totalCents: 750,
        },
        waeEnv,
      );
      expect(second.clicks_updated).toBe(1);
      expect(writtenPoints.length).toBe(1);

      // Reconciled raw-archive costs keep ext-A at 750c and ext-B at 200c separately.
      const dayStart = Date.parse(`${yesterdayDay}T00:00:00.000Z`);
      const reconciled = await queryWaeReconciledCostPerClick(
        waeEnv,
        seeded.programId,
        dayStart,
        dayStart + 86_400_000,
      );
      expect(reconciled?.byGroup).toBeDefined();
      const exValues = [...(reconciled?.byGroup?.entries() ?? [])];
      expect(exValues.find(([k]) => k.endsWith('"ext-A"]'))?.[1]).toBe(750);
      const groups = await queryWaeCostGroupsForAdjustment(waeEnv, seeded.programId, dayStart, dayStart + 86_400_000 - 1, []);
      expect(groups.find(g => g.external_id === "ext-B")?.existing_cost).toBe(200);
      expect(exValues.some(([k]) => k.endsWith('"ext-B"]'))).toBe(false);
    } finally {
      fetchSpy.mockRestore();
    }

    // 2. Late LP click arriving after yesterday's WAE day was already archived invalidates that watermark.
    await env.DB.prepare(
      `INSERT INTO click_archive_days
       (program_id, day, source, clicks_count, real_clicks_count, rollup_key, raw_keys_json, archived_at, pruned_at)
       VALUES (?, ?, 'wae', 1, 1, ?, '[]', ?, ?)`,
    )
      .bind(seeded.programId, yesterdayDay, `clicks/rollup/${seeded.programId}/${yesterdayDay}.json.gz`, now - 3600_000, now - 3600_000)
      .run();

    const lateClickId = await makeSignedClickId(AUTH_SECRET, {
      program_id: seeded.programId,
      affiliate_id: seeded.affId,
      offer_id: seeded.offerId,
      created_at: yesterdayMs,
      is_bot: false,
    });
    const lateLpToken = await signLpToken(AUTH_SECRET, {
      id: lateClickId,
      program_id: seeded.programId,
      affiliate_id: seeded.affId,
      affiliate_code: "aff-5501",
      campaign_key: seeded.campaignKey,
      path_id: null,
      lander_id: seeded.landerId,
      offer_id: seeded.offerId,
      offer_url: "https://merchant.example.com/offer",
      country: "US",
      external_id: "ext-late",
      subs: {},
      is_bot: false,
      created_at: yesterdayMs,
    });

    const lpRes = await fetchWorker(
      new Request(`https://capve.app/lp/${encodeURIComponent(lateClickId)}?t=${encodeURIComponent(lateLpToken)}`),
      waeEnv,
    );
    expect(lpRes.status).toBe(302);
    const remainingWatermark = await env.DB.prepare(
      "SELECT day, needs_refresh FROM click_archive_days WHERE program_id = ? AND day = ?",
    )
      .bind(seeded.programId, yesterdayDay)
      .first<{ day: string; needs_refresh: number }>();
    expect(remainingWatermark?.needs_refresh).toBe(1);

    // 3. Retroactive cost update on an already-archived & pruned D1 day reconciles R2 rollups + raw NDJSON.
    await env.DB.prepare("UPDATE click_storage_state SET cutover_at = NULL WHERE id = 1").run();
    const oldDayStart = Date.UTC(2026, 4, 10, 0, 0, 0); // 2026-05-10 (>90d ago)
    const oldConvertedId = id("clk");
    const oldUnconverted1 = id("clk");
    const oldUnconverted2 = id("clk");
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO clicks (id, program_id, affiliate_id, offer_id, country, external_id, cost_cents, is_unique, is_bot, created_at)
         VALUES (?, ?, ?, ?, 'DE', 'old-1', 10, 1, 0, ?)`,
      ).bind(oldConvertedId, seeded.programId, seeded.affId, seeded.offerId, oldDayStart + 1_000),
      env.DB.prepare(
        `INSERT INTO clicks (id, program_id, affiliate_id, offer_id, country, external_id, cost_cents, is_unique, is_bot, created_at)
         VALUES (?, ?, ?, ?, 'DE', 'old-2', 10, 1, 0, ?)`,
      ).bind(oldUnconverted1, seeded.programId, seeded.affId, seeded.offerId, oldDayStart + 2_000),
      env.DB.prepare(
        `INSERT INTO clicks (id, program_id, affiliate_id, offer_id, country, external_id, cost_cents, is_unique, is_bot, created_at)
         VALUES (?, ?, ?, ?, 'DE', 'old-3', 10, 1, 0, ?)`,
      ).bind(oldUnconverted2, seeded.programId, seeded.affId, seeded.offerId, oldDayStart + 3_000),
      env.DB.prepare(
        `INSERT INTO conversions (id, program_id, affiliate_id, click_id, order_id, amount_cents, status, currency, created_at)
         VALUES (?, ?, ?, ?, 'ord-old-1', 5000, 'approved', 'USD', ?)`,
      ).bind(id("cnv"), seeded.programId, seeded.affId, oldConvertedId, oldDayStart + 4_000),
    ]);

    const r2Env: Env = {
      ...env,
      APP_URL: "https://capve.app",
      CLICK_STORAGE_MODE: "d1",
      CLICK_HOT_DAYS: "90",
    };
    const fixedNow = Date.UTC(2026, 11, 10, 12, 0, 0);
    await archiveD1ClicksToR2(r2Env, { now: fixedNow });
    await pruneArchivedD1Clicks(r2Env, { now: fixedNow });

    // Only the converted click remains in D1; unconverted clicks are pruned.
    const d1Left = await env.DB.prepare("SELECT COUNT(*) AS n FROM clicks WHERE program_id = ?")
      .bind(seeded.programId)
      .first<{ n: number }>();
    expect(d1Left?.n).toBe(1);

    // Apply $9.00 (900 cents) cost update over that archived day.
    const archivedUpdate = await applyCostUpdate(
      env.DB,
      {
        userId: seeded.userId,
        programId: seeded.programId,
        from: oldDayStart,
        to: oldDayStart + 86_400_000 - 1,
        totalCents: 900,
      },
      r2Env,
    );
    expect(archivedUpdate.clicks_updated).toBe(3);

    // Both rollup report (by country) and raw-NDJSON fallback (by external_id) reflect the updated 900c spend.
    const byCountry = await getGroupedReport(env.DB, seeded.userId, "country", {
      campaign_id: seeded.programId,
      from: oldDayStart,
      to: oldDayStart + 86_400_000 - 1,
      storage_env: r2Env,
    });
    expect(byCountry.find((r) => r.key === "DE")?.metrics.cost_cents).toBe(900);

    const byExternalId = await getGroupedReport(env.DB, seeded.userId, "external_id", {
      campaign_id: seeded.programId,
      from: oldDayStart,
      to: oldDayStart + 86_400_000 - 1,
      storage_env: r2Env,
    });
    expect(byExternalId.find((r) => r.key === "old-1")?.metrics.cost_cents).toBe(300);
    expect(byExternalId.find((r) => r.key === "old-2")?.metrics.cost_cents).toBe(300);
    expect(byExternalId.find((r) => r.key === "old-3")?.metrics.cost_cents).toBe(300);
  });

  it("handles large incompressible gzip payloads without deadlocking, resolves tokenless /lp/{signed_click_id} in WAE mode, and preserves prototype-named dimension keys", async () => {
    const seeded = await seedOwnerAndCampaign("6601");

    // 1. Large >250 KB incompressible NDJSON payload compresses and decompresses without stream deadlock.
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let seed = 0x12345678;
    const randStr = (len: number) => {
      let s = "";
      for (let i = 0; i < len; i++) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        // Use high bits of the LCG so the output has full entropy and does not collapse under gzip.
        s += alphabet[(seed >>> 24) & 63];
      }
      return s;
    };
    const bigLines = Array.from({ length: 600 }, (_, idx) =>
      JSON.stringify({ id: `clk_${idx}`, blob: randStr(512) }),
    );
    await putGzipNdjson(env.CLICKS_ARCHIVE, "raw/v1/test-big/part-0000.ndjson.gz", bigLines);
    const storedBig = await env.CLICKS_ARCHIVE.head("raw/v1/test-big/part-0000.ndjson.gz");
    expect(storedBig?.size ?? 0).toBeGreaterThan(150_000);
    const decodedBig = await readGzipNdjson<{ id: string; blob: string }>(
      env.CLICKS_ARCHIVE,
      "raw/v1/test-big/part-0000.ndjson.gz",
    );
    expect(decodedBig.length).toBe(600);
    expect(decodedBig[0]?.id).toBe("clk_0");
    expect(decodedBig[599]?.id).toBe("clk_599");

    // 2. Tokenless `/lp/{signed_click_id}` (no `?t=`) resolves in WAE mode without any D1 click row.
    const writtenPoints: Array<{ indexes?: string[]; blobs?: string[]; doubles?: number[] }> = [];
    const mockAe: AnalyticsEngineDataset = {
      writeDataPoint(dp) {
        if (!dp) return;
        writtenPoints.push({
          indexes: dp.indexes?.map(String),
          blobs: dp.blobs?.map((b) => (typeof b === "string" ? b : "")),
          doubles: dp.doubles,
        });
      },
    };
    const waeEnv: Env = {
      ...env,
      APP_URL: "https://capve.app",
      AUTH_SECRET,
      CLICK_STORAGE_MODE: "wae",
      CLICK_HOT_DAYS: "90",
      CF_ACCOUNT_ID: "acct-r6",
      CF_ANALYTICS_API_TOKEN: "tok-r6",
      CLICKS_AE: mockAe,
      CLICKS_AE_DATASET: "capve_clicks",
    };

    const clickTs = Date.now() - 10_000;
    const signedId = await makeSignedClickId(AUTH_SECRET, {
      program_id: seeded.programId,
      affiliate_id: seeded.affId,
      offer_id: seeded.offerId,
      created_at: clickTs,
      is_bot: false,
    });

    const lpRes = await fetchWorker(
      new Request(`https://capve.app/lp/${encodeURIComponent(signedId)}`, {
        headers: { "cf-ipcountry": "CA" },
      }),
      waeEnv,
    );
    expect(lpRes.status).toBe(302);
    const loc = lpRes.headers.get("location") ?? "";
    expect(loc).toContain("https://offer.example.com/go");
    expect(loc).toContain(`click_id=${encodeURIComponent(signedId)}`);
    expect(loc).toContain("velo_ref=");
    expect(lpRes.headers.get("set-cookie") ?? "").toContain("velo_lp=");
    expect(writtenPoints.length).toBe(1);
    expect(writtenPoints[0]?.blobs?.[0]).toBe("lp");
    expect(writtenPoints[0]?.blobs?.[16]).toBe(signedId);
    expect(writtenPoints[0]?.blobs?.[7]).toBe("CA");

    // Tampered tokenless signed click ID must still return 404.
    const badRes = await fetchWorker(
      new Request(`https://capve.app/lp/${encodeURIComponent(`${signedId.slice(0, -1)}X`)}`),
      waeEnv,
    );
    expect(badRes.status).toBe(404);

    // 3. Prototype-named dimension keys (`constructor`, `toString`, `__proto__`) survive rollup & query.
    const protoDay = Date.UTC(2026, 3, 15, 12, 0, 0);
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO clicks (id, program_id, affiliate_id, sub1, cost_cents, is_unique, is_bot, created_at)
         VALUES (?, ?, ?, 'constructor', 10, 1, 0, ?)`,
      ).bind(id("clk"), seeded.programId, seeded.affId, protoDay + 1_000),
      env.DB.prepare(
        `INSERT INTO clicks (id, program_id, affiliate_id, sub1, cost_cents, is_unique, is_bot, created_at)
         VALUES (?, ?, ?, 'toString', 20, 1, 0, ?)`,
      ).bind(id("clk"), seeded.programId, seeded.affId, protoDay + 2_000),
      env.DB.prepare(
        `INSERT INTO clicks (id, program_id, affiliate_id, sub1, cost_cents, is_unique, is_bot, created_at)
         VALUES (?, ?, ?, '__proto__', 30, 1, 0, ?)`,
      ).bind(id("clk"), seeded.programId, seeded.affId, protoDay + 3_000),
    ]);

    const r2Env: Env = {
      ...env,
      APP_URL: "https://capve.app",
      CLICK_STORAGE_MODE: "d1",
      CLICK_HOT_DAYS: "90",
    };
    const fixedNow = Date.UTC(2026, 11, 10, 12, 0, 0);
    await archiveD1ClicksToR2(r2Env, { now: fixedNow });
    await pruneArchivedD1Clicks(r2Env, { now: fixedNow });

    const bySub1 = await getGroupedReport(env.DB, seeded.userId, "sub1", {
      campaign_id: seeded.programId,
      from: Date.UTC(2026, 3, 15, 0, 0, 0),
      to: Date.UTC(2026, 3, 15, 23, 59, 59),
      storage_env: r2Env,
    });
    const byKey = new Map(bySub1.map((r) => [r.key, r.metrics]));
    expect(byKey.get("constructor")?.clicks).toBe(1);
    expect(byKey.get("constructor")?.cost_cents).toBe(10);
    expect(byKey.get("toString")?.clicks).toBe(1);
    expect(byKey.get("toString")?.cost_cents).toBe(20);
    expect(byKey.get("__proto__")?.clicks).toBe(1);
    expect(byKey.get("__proto__")?.cost_cents).toBe(30);
  });

  it("preserves partially-pruned D1 archive watermarks on late LP clicks and merges D1/R2 click logs chronologically across the 88d/90d boundary", async () => {
    const seeded = await seedOwnerAndCampaign("7701");

    // 1. Partially pruned D1 day (`pruned_at IS NULL` after partial delete): late LP click must
    //    preserve the watermark and patch R2 raw + rollup in place without losing deleted clicks.
    const oldDayStart = Date.UTC(2026, 2, 20, 0, 0, 0); // 2026-03-20 (>90d ago)
    const oldDay = "2026-03-20";
    const clkPrunedFirst = id("clk");
    const clkSurviving = id("clk");
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO clicks (id, program_id, affiliate_id, offer_id, lander_id, country, cost_cents, is_unique, is_bot, created_at)
         VALUES (?, ?, ?, ?, ?, 'US', 10, 1, 0, ?)`,
      ).bind(clkPrunedFirst, seeded.programId, seeded.affId, seeded.offerId, seeded.landerId, oldDayStart + 1_000),
      env.DB.prepare(
        `INSERT INTO clicks (id, program_id, affiliate_id, offer_id, lander_id, country, cost_cents, is_unique, is_bot, created_at)
         VALUES (?, ?, ?, ?, ?, 'US', 10, 1, 0, ?)`,
      ).bind(clkSurviving, seeded.programId, seeded.affId, seeded.offerId, seeded.landerId, oldDayStart + 2_000),
    ]);

    const r2Env: Env = {
      ...env,
      APP_URL: "https://capve.app",
      AUTH_SECRET,
      CLICK_STORAGE_MODE: "d1",
      CLICK_HOT_DAYS: "90",
    };
    const fixedNow = Date.UTC(2026, 11, 10, 12, 0, 0);
    await archiveD1ClicksToR2(r2Env, { now: fixedNow });
    // Partial prune: delete only 1 of the 2 clicks, leaving `pruned_at = NULL`.
    const partial = await pruneArchivedD1Clicks(r2Env, {
      now: fixedNow,
      batchSize: 1,
      maxBatches: 1,
    });
    expect(partial.prunedClicks).toBe(1);
    expect(partial.finalizedDays).toBe(0);

    const survivingRow = await env.DB.prepare(
      "SELECT id FROM clicks WHERE program_id = ?",
    )
      .bind(seeded.programId)
      .first<{ id: string }>();
    expect(survivingRow?.id).toBeTruthy();

    // Late LP click on the surviving D1 click.
    const lpRes = await fetchWorker(
      new Request(`https://capve.app/lp/${encodeURIComponent(survivingRow!.id)}`),
      r2Env,
    );
    expect(lpRes.status).toBe(302);

    // Watermark must still exist, and R2 rollup must still have BOTH clicks + 1 LP click!
    const wm = await env.DB.prepare(
      "SELECT day, source, pruned_at, rollup_key FROM click_archive_days WHERE program_id = ? AND day = ?",
    )
      .bind(seeded.programId, oldDay)
      .first<{ day: string; source: string; pruned_at: number | null; rollup_key: string }>();
    expect(wm).not.toBeNull();
    expect(wm?.source).toBe("d1");
    expect(wm?.pruned_at).toBeNull();

    const updatedRollup = await getGzipJson<DailyClickRollup>(env.CLICKS_ARCHIVE, wm!.rollup_key);
    expect(updatedRollup?.total.clicks).toBe(2);
    expect(updatedRollup?.total.lp_clicks).toBe(1);

    // 2. Chronological click-log & CSV ordering when an archived WAE day (89d ago, < 88d WAE
    //    hot boundary) is NEWER than an unpruned pre-cutover D1 click (89.5d ago, < 90d prune cutoff).
    const seeded2 = await seedOwnerAndCampaign("7702");
    const now = Date.now();
    const DAY = 86_400_000;
    const day89AgoStart = Date.parse(
      `${utcDayString(now - 89 * DAY)}T00:00:00.000Z`,
    );
    const d1OlderTs = day89AgoStart - 12 * 3_600_000; // ~89.5d ago (pre-cutover D1, unpruned)
    const r2NewerTs = day89AgoStart + 6 * 3_600_000; // ~88.75d ago (archived WAE day, < waeHotStartMs)
    const r2Day = utcDayString(r2NewerTs);
    const cutoverAt = day89AgoStart;

    await env.DB.prepare(
      "INSERT INTO click_storage_state (id, cutover_at) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET cutover_at = excluded.cutover_at",
    )
      .bind(cutoverAt)
      .run();

    const d1OlderId = id("clk");
    const r2NewerId = `clk_w_newer_r2_7702`;
    await env.DB.prepare(
      `INSERT INTO clicks (id, program_id, affiliate_id, country, cost_cents, is_unique, is_bot, created_at)
       VALUES (?, ?, ?, 'US', 5, 1, 0, ?)`,
    )
      .bind(d1OlderId, seeded2.programId, seeded2.affId, d1OlderTs)
      .run();

    const rawKey = `raw/v1/${seeded2.programId}/${r2Day}/part-0000.ndjson.gz`;
    await putGzipNdjson(env.CLICKS_ARCHIVE, rawKey, [
      JSON.stringify({
        id: r2NewerId,
        program_id: seeded2.programId,
        affiliate_id: seeded2.affId,
        country: "US",
        cost_cents: 5,
        is_unique: true,
        is_bot: false,
        created_at: r2NewerTs,
      }),
    ]);
    await env.DB.prepare(
      `INSERT INTO click_archive_days
       (program_id, day, source, clicks_count, real_clicks_count, rollup_key, raw_keys_json, archived_at, pruned_at)
       VALUES (?, ?, 'wae', 1, 1, ?, ?, ?, ?)`,
    )
      .bind(
        seeded2.programId,
        r2Day,
        `rollups/v1/${seeded2.programId}/${r2Day}.json.gz`,
        JSON.stringify([rawKey]),
        now - 1000,
        now - 1000,
      )
      .run();

    const waeEnv: Env = {
      ...env,
      APP_URL: "https://capve.app",
      AUTH_SECRET,
      CLICK_STORAGE_MODE: "wae",
      CLICK_HOT_DAYS: "90",
      CF_ACCOUNT_ID: "acct-r7",
      CF_ANALYTICS_API_TOKEN: "tok-r7",
      CLICKS_AE: { writeDataPoint() {} },
      CLICKS_AE_DATASET: "capve_clicks",
    };

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
      async () =>
        new Response(JSON.stringify({ data: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );

    try {
      const page0 = await listClickLog(
        env.DB,
        seeded2.programId,
        { from: d1OlderTs - 1000, to: now, limit: 1, offset: 0 },
        waeEnv,
      );
      expect(page0.map((r) => r.id)).toEqual([r2NewerId]);

      const page1 = await listClickLog(
        env.DB,
        seeded2.programId,
        { from: d1OlderTs - 1000, to: now, limit: 1, offset: 1 },
        waeEnv,
      );
      expect(page1.map((r) => r.id)).toEqual([d1OlderId]);

      const csvIds: string[] = [];
      for await (const batch of exportClickLogCsv(
        env.DB,
        seeded2.programId,
        seeded2.userId,
        { from: d1OlderTs - 1000, to: now, storage_env: waeEnv },
      )) {
        for (const row of batch) csvIds.push(String(row[0] ?? ""));
      }
      expect(csvIds).toEqual([r2NewerId, d1OlderId]);
    } finally {
      fetchSpy.mockRestore();
      await env.DB.prepare("UPDATE click_storage_state SET cutover_at = NULL WHERE id = 1").run();
    }
  });

  it("includes cost_adj in hot WAE creative stats and trims partial archived days when creativeSubSlot is null", async () => {
    const seeded = await seedOwnerAndCampaign("8801");
    const now = Date.now();
    const cutoverAt = now - 3_600_000;
    await env.DB.prepare(
      "INSERT INTO click_storage_state (id, cutover_at) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET cutover_at = excluded.cutover_at",
    )
      .bind(cutoverAt)
      .run();

    const waeEnv: Env = {
      ...env,
      APP_URL: "https://capve.app",
      AUTH_SECRET,
      CLICK_STORAGE_MODE: "wae",
      CLICK_HOT_DAYS: "90",
      CF_ACCOUNT_ID: "acct-r8",
      CF_ANALYTICS_API_TOKEN: "tok-r8",
      CLICKS_AE: { writeDataPoint() {} },
      CLICKS_AE_DATASET: "capve_clicks",
    };

    const capturedSqls: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const sql = String(init?.body ?? "");
      capturedSqls.push(sql);
      if (sql.includes("blob7 AS creative_id")) {
        return new Response(
          JSON.stringify({
            data: [{ creative_id: "crt_hot_1", slot_val: "", clicks: 2, bots: 0, cost_cents: 450 }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    try {
      const hotCreatives = await creativeClickStats(env.DB, seeded.programId, null, {
        from: cutoverAt,
        to: now,
        storage_env: waeEnv,
      });
      const hotRow = hotCreatives.rows.find((r) => r.key === "crt_hot_1");
      expect(hotRow?.clicks).toBe(2);
      expect(hotRow?.cost_cents).toBe(450);
      const creativeSql = capturedSqls.find((s) => s.includes("blob7 AS creative_id")) ?? "";
      expect(creativeSql).toContain("blob1 IN ('click', 'cost_adj')");
    } finally {
      fetchSpy.mockRestore();
      await env.DB.prepare("UPDATE click_storage_state SET cutover_at = NULL WHERE id = 1").run();
    }

    // Partial archived day with creativeSubSlot = null: clicks at 01:00 and 20:00 UTC, query 00:00..12:00.
    const dayStart = Date.UTC(2026, 2, 25, 0, 0, 0); // 2026-03-25
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO clicks (id, program_id, affiliate_id, creative_id, cost_cents, is_unique, is_bot, created_at)
         VALUES (?, ?, ?, 'crt_am', 111, 1, 0, ?)`,
      ).bind(id("clk"), seeded.programId, seeded.affId, dayStart + 1 * 3_600_000),
      env.DB.prepare(
        `INSERT INTO clicks (id, program_id, affiliate_id, creative_id, cost_cents, is_unique, is_bot, created_at)
         VALUES (?, ?, ?, 'crt_pm', 222, 1, 0, ?)`,
      ).bind(id("clk"), seeded.programId, seeded.affId, dayStart + 20 * 3_600_000),
    ]);

    const r2Env: Env = {
      ...env,
      APP_URL: "https://capve.app",
      CLICK_STORAGE_MODE: "d1",
      CLICK_HOT_DAYS: "90",
    };
    const fixedNow = Date.UTC(2026, 11, 10, 12, 0, 0);
    await archiveD1ClicksToR2(r2Env, { now: fixedNow });
    await pruneArchivedD1Clicks(r2Env, { now: fixedNow });

    const morningOnly = await creativeClickStats(env.DB, seeded.programId, null, {
      from: dayStart,
      to: dayStart + 12 * 3_600_000 - 1,
      storage_env: r2Env,
    });
    const amRow = morningOnly.rows.find((r) => r.key === "crt_am");
    const pmRow = morningOnly.rows.find((r) => r.key === "crt_pm");
    expect(amRow?.clicks).toBe(1);
    expect(amRow?.cost_cents).toBe(111);
    expect(pmRow).toBeUndefined();
  });

  it("allocates prior unfiltered WAE cost_adj into external_id cost updates and matches SQLite %Y-W%W week numbers across WAE/D1/R2", async () => {
    const seeded = await seedOwnerAndCampaign("9901");
    const now = Date.now();
    const cutoverAt = now - 3_600_000;
    await env.DB.prepare(
      "INSERT INTO click_storage_state (id, cutover_at) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET cutover_at = excluded.cutover_at",
    )
      .bind(cutoverAt)
      .run();

    const writtenPoints: Array<{ blobs?: string[]; doubles?: number[] }> = [];
    const waeEnv: Env = {
      ...env,
      APP_URL: "https://capve.app",
      AUTH_SECRET,
      CLICK_STORAGE_MODE: "wae",
      CLICK_HOT_DAYS: "90",
      CF_ACCOUNT_ID: "acct-r9",
      CF_ANALYTICS_API_TOKEN: "tok-r9",
      CLICKS_AE: {
        writeDataPoint(dp) {
          if (!dp) return;
          writtenPoints.push({
            blobs: dp.blobs?.map((b) => (typeof b === "string" ? b : "")),
            doubles: dp.doubles,
          });
        },
      },
      CLICKS_AE_DATASET: "capve_clicks",
    };

    const hourMid = Math.floor(now / 3_600_000) * 3_600_000 + 1_800_000;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const sql = String(init?.body ?? "");
      if (sql.includes("blob20")) {
        // Two zero-cost clicks (ext-A, ext-B) plus a prior unfiltered cost_adj (+200c = 100c each).
        return new Response(
          JSON.stringify({
            data: [
              {
                hour_mid_ms: hourMid,
                blob2: seeded.affId,
                blob3: seeded.offerId,
                blob4: "",
                blob5: "",
                blob6: "",
                blob7: "",
                blob8: "US",
                blob9: "desktop",
                blob10: "",
                blob11: "",
                blob12: "",
                blob13: "",
                blob14: "",
                blob15: "",
                blob16: "",
                blob18: "",
                blob19: "",
                blob20: JSON.stringify({ ex: "ext-A" }),
                event_kind: "click",
                clicks: 1,
                bots: 0,
                cost_cents: 0,
                unknown_costs: 0,
              },
              {
                hour_mid_ms: hourMid,
                blob2: seeded.affId,
                blob3: seeded.offerId,
                blob4: "",
                blob5: "",
                blob6: "",
                blob7: "",
                blob8: "US",
                blob9: "desktop",
                blob10: "",
                blob11: "",
                blob12: "",
                blob13: "",
                blob14: "",
                blob15: "",
                blob16: "",
                blob18: "",
                blob19: "",
                blob20: JSON.stringify({ ex: "ext-B" }),
                event_kind: "click",
                clicks: 1,
                bots: 0,
                cost_cents: 0,
                unknown_costs: 0,
              },
              {
                hour_mid_ms: hourMid,
                blob2: seeded.affId,
                blob3: seeded.offerId,
                blob4: "",
                blob5: "",
                blob6: "",
                blob7: "",
                blob8: "US",
                blob9: "desktop",
                blob10: "",
                blob11: "",
                blob12: "",
                blob13: "",
                blob14: "",
                blob15: "",
                blob16: "",
                blob18: "",
                blob19: "",
                blob20: "",
                event_kind: "cost_adj",
                clicks: 0,
                bots: 0,
                cost_cents: 200,
                unknown_costs: 0,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (sql.includes("'%Y-%m-%d'")) {
        // Weekly report query over WAE groups by local YYYY-MM-DD and converts to SQLite %Y-W%W.
        return new Response(
          JSON.stringify({
            data: [
              { k0: "2026-01-04", clicks: 1, unique_clicks: 1, bots: 0, lp_clicks: 0, click_cost_cents: 10 },
              { k0: "2026-01-05", clicks: 2, unique_clicks: 2, bots: 0, lp_clicks: 0, click_cost_cents: 20 },
              { k0: "2026-01-06", clicks: 3, unique_clicks: 3, bots: 0, lp_clicks: 0, click_cost_cents: 30 },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    try {
      // Setting ext-A to 100c (its exact share of the prior +200c unfiltered adjustment) emits 0 delta.
      await applyCostUpdate(
        env.DB,
        {
          userId: seeded.userId,
          programId: seeded.programId,
          from: cutoverAt,
          to: now,
          filters: [{ dim: "external_id", value: "ext-A" }],
          totalCents: 100,
        },
        waeEnv,
      );
      expect(writtenPoints.length).toBe(0);

      // Setting ext-A to 150c emits only the +50c delta above its 100c share.
      await applyCostUpdate(
        env.DB,
        {
          userId: seeded.userId,
          programId: seeded.programId,
          from: cutoverAt,
          to: now,
          filters: [{ dim: "external_id", value: "ext-A" }],
          totalCents: 150,
        },
        waeEnv,
      );
      expect(writtenPoints.length).toBe(1);
      expect(writtenPoints[0]?.doubles?.[5]).toBe(50);

      // WAE weekly report maps 2026-01-04 -> 2026-W00 and merges 2026-01-05 + 2026-01-06 -> 2026-W01.
      const weekly = await getGroupedReport(env.DB, seeded.userId, "week", {
        campaign_id: seeded.programId,
        from: cutoverAt,
        to: now,
        storage_env: waeEnv,
      });
      const byWeek = new Map(weekly.map((r) => [r.key, r.metrics]));
      expect(byWeek.get("2026-W00")?.clicks).toBe(1);
      expect(byWeek.get("2026-W01")?.clicks).toBe(5);
      expect(byWeek.get("2026-W01")?.cost_cents).toBe(50);
    } finally {
      fetchSpy.mockRestore();
      await env.DB.prepare("UPDATE click_storage_state SET cutover_at = NULL WHERE id = 1").run();
    }
  });

  it("preserves WAE _sample_interval as sample_weight in R2 raw archives and enriches tokenless /lp/{signed_click_id} macros from WAE", async () => {
    const seeded = await seedOwnerAndCampaign("1001");
    // Update offer URL to include both {sub1} and {external_id} macros.
    await env.DB.prepare("UPDATE offers SET url = ? WHERE id = ?")
      .bind("https://offer.example.com/go?cid={click_id}&s1={sub1}&ex={external_id}", seeded.offerId)
      .run();

    const now = Date.now();
    const clickTs = now - 20_000;
    const signedId = await makeSignedClickId(AUTH_SECRET, {
      program_id: seeded.programId,
      affiliate_id: seeded.affId,
      offer_id: seeded.offerId,
      created_at: clickTs,
      is_bot: false,
    });

    const writtenPoints: Array<{ blobs?: string[]; doubles?: number[] }> = [];
    const waeEnv: Env = {
      ...env,
      APP_URL: "https://capve.app",
      AUTH_SECRET,
      CLICK_STORAGE_MODE: "wae",
      CLICK_HOT_DAYS: "90",
      CF_ACCOUNT_ID: "acct-r10",
      CF_ANALYTICS_API_TOKEN: "tok-r10",
      CLICKS_AE: {
        writeDataPoint(dp) {
          if (!dp) return;
          writtenPoints.push({
            blobs: dp.blobs?.map((b) => (typeof b === "string" ? b : "")),
            doubles: dp.doubles,
          });
        },
      },
      CLICKS_AE_DATASET: "capve_clicks",
    };

    const agedDay = "2026-04-01";
    const agedDayStart = Date.UTC(2026, 3, 1, 0, 0, 0);
    const agedClickTs = agedDayStart + 3 * 3_600_000;

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const sql = String(init?.body ?? "");
      if (sql.includes(`blob17 = '${signedId}'`)) {
        // queryWaeClickById enrichment for tokenless /lp/{signed_click_id}
        return new Response(
          JSON.stringify({
            data: [
              {
                blob2: seeded.affId,
                blob3: seeded.offerId,
                blob4: seeded.landerId,
                blob5: seeded.pathId,
                blob6: seeded.sourceId,
                blob7: "crt_10",
                blob8: "FR",
                blob9: "mobile",
                blob10: "iOS",
                blob11: "Safari",
                blob12: "pub_777",
                blob13: "",
                blob14: "",
                blob15: "",
                blob16: "",
                blob17: signedId,
                blob18: "",
                blob19: packedGeo,
                blob20: JSON.stringify({ ex: "ext_999" }),
                double1: clickTs,
                double3: 1,
                double4: 0,
                double6: 5,
                double7: 0,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (sql.includes("ORDER BY day ASC, program_id ASC")) {
        return new Response(
          JSON.stringify({ data: [{ program_id: seeded.programId, day: agedDay }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (sql.includes("_sample_interval AS sample_interval")) {
        // Sampled WAE observation representing 10 clicks (_sample_interval = 10)
        return new Response(
          JSON.stringify({
            data: [
              {
                blob2: seeded.affId,
                blob3: seeded.offerId,
                blob4: "",
                blob5: "",
                blob6: "",
                blob7: "",
                blob8: "US",
                blob9: "desktop",
                blob10: "",
                blob11: "",
                blob12: "zone_s10",
                blob13: "",
                blob14: "",
                blob15: "",
                blob16: "",
                blob17: "clk_w_sampled_10",
                blob18: "",
                blob19: "",
                blob20: JSON.stringify({ ex: "ex_sampled" }),
                double1: agedClickTs,
                double3: 1,
                double4: 0,
                double6: 5,
                double7: 0,
                sample_interval: 10,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (sql.includes("AS click_cost_cents") && !sql.includes("GROUP BY")) {
        return new Response(
          JSON.stringify({
            data: [{ clicks: 10, unique_clicks: 10, bots: 0, lp_clicks: 0, click_cost_cents: 50 }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    try {
      // 1. Tokenless /lp/{signed_click_id} restores {sub1} and {external_id} from WAE!
      const lpRes = await fetchWorker(
        new Request(`https://capve.app/lp/${encodeURIComponent(signedId)}`),
        waeEnv,
      );
      expect(lpRes.status).toBe(302);
      const loc = lpRes.headers.get("location") ?? "";
      expect(loc).toContain("s1=pub_777");
      expect(loc).toContain("ex=ext_999");
      expect(writtenPoints.length).toBe(1);
      expect(writtenPoints[0]?.blobs?.[11]).toBe("pub_777");
      expect(writtenPoints[0]?.blobs?.[7]).toBe("FR");
      expect(writtenPoints[0]?.blobs?.[18]).toBe(packedGeo);
      expect(writtenPoints[0]?.blobs?.[19]).toBe(JSON.stringify({ ex: "ext_999" }));

      // 2. Archive sampled WAE day (_sample_interval=10) to R2, then query aged-out R2 raw fallback!
      await env.DB.prepare(
        "INSERT INTO click_storage_state (id, cutover_at) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET cutover_at = excluded.cutover_at",
      )
        .bind(agedDayStart)
        .run();
      const archiveNow = agedDayStart + 2 * 86_400_000;
      const arch = await archiveWaeDaysToR2(waeEnv, { now: archiveNow });
      expect(arch.archivedDays).toBe(1);

      // Verify raw NDJSON preserved sample_weight = 10.
      const wm = await env.DB.prepare(
        "SELECT raw_keys_json FROM click_archive_days WHERE program_id = ? AND day = ?",
      )
        .bind(seeded.programId, agedDay)
        .first<{ raw_keys_json: string }>();
      const rawKeys = JSON.parse(wm!.raw_keys_json) as string[];
      const rawClicks = await readGzipNdjson<ArchivedRawClick>(env.CLICKS_ARCHIVE, rawKeys[0]!);
      expect(rawClicks[0]?.sample_weight).toBe(10);

      // Multidimensional raw-fallback report (country + then_by sub1) counts 10 clicks & 50c!
      const multi = await getGroupedReport(env.DB, seeded.userId, "country", {
        campaign_id: seeded.programId,
        from: agedDayStart,
        to: agedDayStart + 86_400_000 - 1,
        then_by: ["sub1"],
        storage_env: waeEnv,
      });
      expect(multi.length).toBe(1);
      expect(multi[0]?.metrics.clicks).toBe(10);
      expect(multi[0]?.metrics.cost_cents).toBe(50);

      // Retroactive cost update on the aged-out sampled R2 day updates weighted spend to 250c!
      const costUpd = await applyCostUpdate(
        env.DB,
        {
          userId: seeded.userId,
          programId: seeded.programId,
          from: agedDayStart,
          to: agedDayStart + 86_400_000 - 1,
          totalCents: 250,
        },
        waeEnv,
      );
      expect(costUpd.clicks_updated).toBe(10);

      const afterMulti = await getGroupedReport(env.DB, seeded.userId, "country", {
        campaign_id: seeded.programId,
        from: agedDayStart,
        to: agedDayStart + 86_400_000 - 1,
        then_by: ["sub1"],
        storage_env: waeEnv,
      });
      expect(afterMulti[0]?.metrics.cost_cents).toBe(250);
    } finally {
      fetchSpy.mockRestore();
      await env.DB.prepare("UPDATE click_storage_state SET cutover_at = NULL WHERE id = 1").run();
    }
  });

  it.each(["d1", "hybrid"] as const)("rejects overlapping $0 replacements and preserves concurrent disjoint R2 updates", async mode => {
    const seeded = await seedOwnerAndCampaign("cas-mp");
    const dayStart = Date.UTC(2026, 2, 10, 0, 0, 0); // 2026-03-10 (>90d ago)
    const dayStr = "2026-03-10";
    const part0Key = `raw/v1/${seeded.programId}/${dayStr}/part-0000.ndjson.gz`;
    const part1Key = `raw/v1/${seeded.programId}/${dayStr}/part-0001.ndjson.gz`;
    const rollupKey = `rollups/v1/${seeded.programId}/${dayStr}.json.gz`;

    const usClick: ArchivedRawClick = {
      id: id("clk"),
      program_id: seeded.programId,
      affiliate_id: seeded.affId,
      path_id: null,
      lander_id: null,
      offer_id: seeded.offerId,
      creative_id: null,
      traffic_source_id: null,
      country: "US",
      region: null,
      device_type: "desktop",
      os: null,
      browser: null,
      sub1: "s_us",
      sub2: null,
      sub3: null,
      sub4: null,
      sub5: null,
      external_id: "ex_us",
      cost_cents: 10,
      cpa_cost_cents: null,
      is_unique: true,
      is_bot: false,
      lp_clicked_at: null,
      created_at: dayStart + 1_000,
    };
    const caClick: ArchivedRawClick = {
      ...usClick,
      id: id("clk"),
      country: "CA",
      sub1: "s_ca",
      external_id: "ex_ca",
      cost_cents: 20,
      created_at: dayStart + 2_000,
    };

    await putGzipNdjson(env.CLICKS_ARCHIVE, part0Key, [JSON.stringify(usClick)]);
    await putGzipNdjson(env.CLICKS_ARCHIVE, part1Key, [JSON.stringify(caClick)]);
    await env.DB.prepare(
      `INSERT INTO click_archive_days
       (program_id, day, source, clicks_count, real_clicks_count, rollup_key, raw_keys_json, archived_at, pruned_at, needs_refresh)
       VALUES (?, ?, 'd1', 2, 2, ?, ?, ?, ?, 0)`,
    )
      .bind(
        seeded.programId,
        dayStr,
        rollupKey,
        JSON.stringify([part0Key, part1Key]),
        dayStart + 86_400_000,
        dayStart + 86_400_000,
      )
      .run();

    const r2Env: Env = {
      ...env,
      APP_URL: "https://capve.app",
      CLICK_STORAGE_MODE: mode,
      CLICK_HOT_DAYS: "90",
    };

    // Pause the first publisher after it read both parts, before its conditional put.
    let resume!: () => void;
    let paused!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const stale = new Promise<void>(resolve => { paused = resolve; });
    const bucket = env.CLICKS_ARCHIVE;
    let intercepted = false;
    const delayed = new Proxy(bucket, {
      get(target, prop) {
        if (prop === "put") return async (...args: Parameters<R2Bucket["put"]>) => {
          if (args[0] === rollupKey && !intercepted) {
            intercepted = true;
            paused();
            await gate;
          }
          return target.put(...args);
        };
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const first = applyCostUpdate(
      env.DB,
      {
        userId: seeded.userId,
        programId: seeded.programId,
        from: dayStart,
        to: dayStart + 86_400_000 - 1,
        filters: [{ dim: "country", value: "US" }],
        totalCents: 500,
      },
      { ...r2Env, CLICKS_ARCHIVE: delayed },
    );
    try {
      await Promise.race([stale, first.then(() => { throw new Error("Missing rollup write"); })]);
      // A source-wide replacement includes the first campaign and both parts.
      await expect(applyCostUpdate(env.DB, {
        userId: seeded.userId, trafficSourceId: seeded.sourceId, origin: "api",
        from: dayStart, to: dayStart + 86_400_000 - 1, totalCents: 400,
      }, r2Env)).rejects.toMatchObject({ status: 409 });
      await applyCostUpdate(
        env.DB,
        {
          userId: seeded.userId,
          programId: seeded.programId,
          from: dayStart,
          to: dayStart + 86_400_000 - 1,
          filters: [{ dim: "country", value: "CA" }],
          totalCents: 700,
        },
        r2Env,
      );
    } finally {
      resume();
      await first;
    }

    const byCountry = await getGroupedReport(env.DB, seeded.userId, "country", {
      campaign_id: seeded.programId,
      from: dayStart,
      to: dayStart + 86_400_000 - 1,
      storage_env: r2Env,
    });
    const costByCountry = new Map(byCountry.map((r) => [r.key, r.metrics.cost_cents]));
    expect(costByCountry.get("US")).toBe(500);
    expect(costByCountry.get("CA")).toBe(700);
  });

  it("schedules archive-clicks on a dedicated 10-minute resumable cron and preserves is_unique_dim (double10) on WAE LP and cost_adj datapoints", async () => {
    // 1. Dedicated 10-minute resumable cron (144 batches/day) separated from daily retention.
    expect(CRON_JOBS[CLICK_ARCHIVE_CRON]?.map((j) => j.name)).toEqual(["archive-clicks"]);
    expect(CRON_JOBS["17 3 * * *"]?.some((j) => j.name === "archive-clicks")).toBe(false);

    // 2. LP click & cost_adj preserve original click uniqueness in double10 while keeping double3=0.
    const seeded = await seedOwnerAndCampaign("1101");
    const now = Date.now();
    const cutoverAt = now - 3_600_000;
    await env.DB.prepare(
      "INSERT INTO click_storage_state (id, cutover_at) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET cutover_at = excluded.cutover_at",
    )
      .bind(cutoverAt)
      .run();

    const writtenPoints: Array<{ blobs?: string[]; doubles?: number[] }> = [];
    const waeEnv: Env = {
      ...env,
      APP_URL: "https://capve.app",
      AUTH_SECRET,
      CLICK_STORAGE_MODE: "wae",
      CLICK_HOT_DAYS: "90",
      CF_ACCOUNT_ID: "acct-r11",
      CF_ANALYTICS_API_TOKEN: "tok-r11",
      CLICKS_AE: {
        writeDataPoint(dp) {
          if (!dp) return;
          writtenPoints.push({
            blobs: dp.blobs?.map((b) => (typeof b === "string" ? b : "")),
            doubles: dp.doubles,
          });
        },
      },
      CLICKS_AE_DATASET: "capve_clicks",
    };

    const uniqueClickId = await makeSignedClickId(AUTH_SECRET, {
      program_id: seeded.programId,
      affiliate_id: seeded.affId,
      offer_id: seeded.offerId,
      created_at: now - 5_000,
      is_bot: false,
    });
    const repeatClickId = await makeSignedClickId(AUTH_SECRET, {
      program_id: seeded.programId,
      affiliate_id: seeded.affId,
      offer_id: seeded.offerId,
      created_at: now - 4_000,
      is_bot: false,
    });
    const uniqueToken = await signLpToken(AUTH_SECRET, {
      id: uniqueClickId,
      program_id: seeded.programId,
      affiliate_id: seeded.affId,
      affiliate_code: "aff-1101",
      campaign_key: seeded.campaignKey,
      path_id: seeded.pathId,
      lander_id: seeded.landerId,
      offer_id: seeded.offerId,
      offer_url: "https://offer.example.com/go",
      country: "US",
      external_id: null,
      subs: {},
      is_bot: false,
      is_unique: true,
      created_at: now - 5_000,
    });
    const repeatToken = await signLpToken(AUTH_SECRET, {
      id: repeatClickId,
      program_id: seeded.programId,
      affiliate_id: seeded.affId,
      affiliate_code: "aff-1101",
      campaign_key: seeded.campaignKey,
      path_id: seeded.pathId,
      lander_id: seeded.landerId,
      offer_id: seeded.offerId,
      offer_url: "https://offer.example.com/go",
      country: "US",
      external_id: null,
      subs: {},
      is_bot: false,
      is_unique: false,
      created_at: now - 4_000,
    });

    await fetchWorker(
      new Request(`https://capve.app/lp/${encodeURIComponent(uniqueClickId)}?t=${encodeURIComponent(uniqueToken)}`),
      waeEnv,
    );
    await fetchWorker(
      new Request(`https://capve.app/lp/${encodeURIComponent(repeatClickId)}?t=${encodeURIComponent(repeatToken)}`),
      waeEnv,
    );

    expect(writtenPoints.length).toBe(2);
    // Unique LP event: double3 (additive unique_count) = 0, double10 (is_unique_dim) = 1.
    expect(writtenPoints[0]?.blobs?.[0]).toBe("lp");
    expect(writtenPoints[0]?.doubles?.[2]).toBe(0);
    expect(writtenPoints[0]?.doubles?.[9]).toBe(1);
    // Repeat LP event: double3 = 0, double10 = 0.
    expect(writtenPoints[1]?.blobs?.[0]).toBe("lp");
    expect(writtenPoints[1]?.doubles?.[2]).toBe(0);
    expect(writtenPoints[1]?.doubles?.[9]).toBe(0);

    // Cost adjustment preserves is_unique_dim separately for unique vs repeat click groups,
    // and uniqueness report queries use `if(double10 > 0 OR double3 > 0, 'unique', 'repeat')`.
    const hourMid = Math.floor(now / 3_600_000) * 3_600_000 + 1_800_000;
    const capturedSqls: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const sql = String(init?.body ?? "");
      capturedSqls.push(sql);
      if (sql.includes("AS is_unique_dim")) {
        return new Response(
          JSON.stringify({
            data: [
              {
                hour_mid_ms: hourMid,
                is_unique_dim: 1,
                blob2: seeded.affId,
                blob3: seeded.offerId,
                blob4: "",
                blob5: "",
                blob6: "",
                blob7: "",
                blob8: "US",
                blob9: "desktop",
                blob10: "",
                blob11: "",
                blob12: "",
                blob13: "",
                blob14: "",
                blob15: "",
                blob16: "",
                blob18: "",
                blob19: "",
                clicks: 1,
                bots: 0,
                cost_cents: 10,
                unknown_costs: 0,
              },
              {
                hour_mid_ms: hourMid,
                is_unique_dim: 0,
                blob2: seeded.affId,
                blob3: seeded.offerId,
                blob4: "",
                blob5: "",
                blob6: "",
                blob7: "",
                blob8: "US",
                blob9: "desktop",
                blob10: "",
                blob11: "",
                blob12: "",
                blob13: "",
                blob14: "",
                blob15: "",
                blob16: "",
                blob18: "",
                blob19: "",
                clicks: 1,
                bots: 0,
                cost_cents: 10,
                unknown_costs: 0,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    try {
      await applyCostUpdate(
        env.DB,
        {
          userId: seeded.userId,
          programId: seeded.programId,
          from: cutoverAt,
          to: now,
          totalCents: 200,
        },
        waeEnv,
      );
      const costAdjs = writtenPoints.filter((p) => p.blobs?.[0] === "cost_adj");
      expect(costAdjs.length).toBe(2);
      expect(costAdjs.map((p) => p.doubles?.[9]).sort()).toEqual([0, 1]);
      expect(costAdjs.every((p) => p.doubles?.[2] === 0)).toBe(true);

      await getGroupedReport(env.DB, seeded.userId, "uniqueness", {
        campaign_id: seeded.programId,
        from: cutoverAt,
        to: now,
        storage_env: waeEnv,
      });
      expect(
        capturedSqls.some((s) => s.includes("if(double10 > 0 OR double3 > 0, 'unique', 'repeat')")),
      ).toBe(true);
    } finally {
      fetchSpy.mockRestore();
      await env.DB.prepare("UPDATE click_storage_state SET cutover_at = NULL WHERE id = 1").run();
    }
  });

  it("restores legacy clicks from partially-pruned days (pruned_at IS NULL) and paginates beyond a single partition page without a global cap", async () => {
    const seededA = await seedOwnerAndCampaign("1201");
    const seededB = await seedOwnerAndCampaign("1202");

    const dayOld = Date.UTC(2026, 1, 10, 12, 0, 0); // 2026-02-10
    const dayNewer = Date.UTC(2026, 1, 12, 12, 0, 0); // 2026-02-12
    const clkOld1 = id("clk");
    const clkOld2 = id("clk");
    const clkNewer = id("clk");

    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO clicks (id, program_id, affiliate_id, offer_id, country, cost_cents, is_unique, is_bot, created_at)
         VALUES (?, ?, ?, ?, 'US', 5, 1, 0, ?)`,
      ).bind(clkOld1, seededA.programId, seededA.affId, seededA.offerId, dayOld + 1_000),
      env.DB.prepare(
        `INSERT INTO clicks (id, program_id, affiliate_id, offer_id, country, cost_cents, is_unique, is_bot, created_at)
         VALUES (?, ?, ?, ?, 'US', 5, 1, 0, ?)`,
      ).bind(clkOld2, seededA.programId, seededA.affId, seededA.offerId, dayOld + 2_000),
      env.DB.prepare(
        `INSERT INTO clicks (id, program_id, affiliate_id, offer_id, country, cost_cents, is_unique, is_bot, created_at)
         VALUES (?, ?, ?, ?, 'DE', 5, 1, 0, ?)`,
      ).bind(clkNewer, seededB.programId, seededB.affId, seededB.offerId, dayNewer + 1_000),
    ]);

    const r2Env: Env = {
      ...env,
      APP_URL: "https://capve.app",
      CLICK_STORAGE_MODE: "d1",
      CLICK_HOT_DAYS: "90",
    };
    const fixedNow = Date.UTC(2026, 11, 10, 12, 0, 0);
    await archiveD1ClicksToR2(r2Env, { now: fixedNow });

    // Partially prune seededA's day (deletes 1 of 2 clicks, leaving pruned_at = NULL).
    await pruneArchivedD1Clicks(r2Env, { now: fixedNow, batchSize: 1, maxBatches: 1 });
    const remainingA = await env.DB.prepare("SELECT id FROM clicks WHERE program_id = ?")
      .bind(seededA.programId)
      .all<{ id: string }>();
    expect(remainingA.results.length).toBe(1);
    const deletedId = remainingA.results.some((r) => r.id === clkOld1) ? clkOld2 : clkOld1;
    expect(remainingA.results.some((r) => r.id === deletedId)).toBe(false);

    // The part locator remains usable even with a scan budget too small to reach this day.
    expect((await lookupArchivedLegacyClickById(r2Env, deletedId, undefined, {
      maxParts: 1, maxDays: 1,
    }))?.id).toBe(deletedId);

    await env.DB.prepare("DELETE FROM legacy_click_parts WHERE click_id = ?").bind(deletedId).run();
    // Even with `pruned_at IS NULL` AND paging with `pageSize: 1` across multiple partitions
    // without a programId, `lookupArchivedLegacyClickById` finds the deleted click cleanly!
    const found = await lookupArchivedLegacyClickById(r2Env, deletedId, undefined, { pageSize: 1 });
    expect(found?.id).toBe(deletedId);
    expect(found?.program_id).toBe(seededA.programId);

    // Delayed S2S postback `/click?cnv_id=...` for that partially-pruned click succeeds (200)
    // and atomically restores the click row into D1.
    const pbRes = await fetchWorker(
      new Request(`https://capve.app/click?cnv_id=${encodeURIComponent(deletedId)}&payout=12.50`),
      r2Env,
    );
    expect(pbRes.status).toBe(200);
    const restoredRow = await env.DB.prepare("SELECT id FROM clicks WHERE id = ?")
      .bind(deletedId)
      .first<{ id: string }>();
    expect(restoredRow?.id).toBe(deletedId);
  });
});

describe("bounded WAE cost imports", () => {
  it("does not mistake a cutover read failure for an unactivated installation", async () => {
    const db = { prepare: () => ({ first: async () => { throw new Error("D1 unavailable"); } }) } as unknown as D1Database;
    await expect(getClickStorageState(db)).rejects.toThrow("D1 unavailable");
  });

  it.each(["live", "expired", "missing"])("recovers interrupted spend with snapshot state %s", async state => {
    const now = Date.UTC(2026, 11, 12, 22, 50);
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const s = await seedOwnerAndCampaign("journal");
    const at = utcDayStartMs(utcDayString(now - 89 * 86_400_000)) + 1000;
    await ensureWaeCutoverAt(env.DB, at);
    const bucket = new Proxy(env.CLICKS_ARCHIVE, { get(target, prop) {
      if (prop === "get") return (key: string) => key.endsWith("/1.json.gz") ? null : target.get(key);
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    } });
    const storage: Env = { ...env, APP_URL: "https://capve.app", CLICK_STORAGE_MODE: "wae",
      CF_ACCOUNT_ID: "a", CF_ANALYTICS_API_TOKEN: "t", CLICKS_AE: { writeDataPoint() {} } };
    const fx = vi.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
      const q = String(init?.body);
      if (q.includes("GROUP BY program_id, day")) return Response.json({ data: [{ program_id: s.programId, day: utcDayString(at) }] });
      if (q.includes("SELECT blob2, blob3, blob4")) return Response.json({ data: [{
        blob17: "clk_w_archived", blob2: s.affId, double1: at, double3: 1, double6: 5, sample_interval: 2001,
      }] });
      if (!q.includes("AS hour_mid_ms")) return Response.json({ data: [] });
      const seek = String(init?.body).includes("AND (if(double10");
      return Response.json({ data: Array.from({ length: seek ? 1 : 2000 }, (_, i) => ({
        blob2: s.affId, blob12: String(seek ? 2000 : i), event_kind: "click", min_click_ms: at,
        hour_mid_ms: at + 1799000, in_range_clicks: 1, in_range_cost_cents: 0,
      })) });
    });
    try {
      if (state === "expired") {
        await env.DB.prepare("INSERT INTO clicks(id, program_id, affiliate_id, created_at, cost_cents) VALUES ('fallback', ?, ?, ?, 17)")
          .bind(s.programId, s.affId, at).run();
        expect((await archiveWaeDaysToR2(storage, { now: at + 2 * 86_400_000 })).archivedDays).toBe(1);
        await env.DB.prepare("UPDATE click_archive_days SET needs_refresh = 1 WHERE program_id = ?").bind(s.programId).run();
      }
      const input = { userId: s.userId, programId: s.programId, from: at, to: at + 1, totalCents: state === "expired" ? 4004 : 4002 };
      await expect(applyCostUpdate(env.DB, input, { ...storage, CLICKS_ARCHIVE: bucket }))
        .rejects.toThrow("Missing spend allocation page");
      expect(await env.DB.prepare("SELECT next_page FROM wae_cost_plans").first("next_page")).toBe(1);
      expect(await listCostUpdates(env.DB, s.userId, s.programId, null)).toHaveLength(1);
      await expect(applyCostUpdate(env.DB, input, storage)).rejects.toMatchObject({ status: 409 });
      if (state !== "live") {
        clock.mockReturnValue(Date.UTC(2026, 11, 12, 23, 55));
        await runCostWork(storage);
        expect(await env.DB.prepare("SELECT next_page FROM wae_cost_plans").first("next_page")).toBe(1);
        clock.mockReturnValue(Date.UTC(2026, 11, 13, 1, 6));
      }
      await runCostWork(storage);
      if (state === "expired") {
        const row = await env.DB.prepare("SELECT * FROM click_archive_days WHERE program_id = ?").bind(s.programId).first<ArchiveDayRow>();
        const rollup = await getGzipJson<DailyClickRollup>(env.CLICKS_ARCHIVE, row!.rollup_key);
        expect(rollup!.total.click_cost_cents).toBeCloseTo(4019);
        await recoverExpiredFallbackDay(storage, Date.now());
        expect((await getGzipJson<DailyClickRollup>(env.CLICKS_ARCHIVE, row!.rollup_key))!.total.click_cost_cents).toBeCloseTo(4004);
        expect(await env.DB.prepare("SELECT cost_cents FROM clicks WHERE id = 'fallback'").first("cost_cents")).toBe(2);
      }
      if (state === "missing") {
        expect(await env.DB.prepare("SELECT * FROM wae_cost_archive_repairs").first()).toMatchObject({ cents: 4002 });
        await expect(applyCostUpdate(env.DB, input, storage)).rejects.toMatchObject({ status: 409 });
        await expect(serializeCostUpdate(storage, { ...input, from: now, to: now }, async () => "ready")).resolves.toBe("ready");
        expect((await listCostUpdates(env.DB, s.userId, s.programId, null))[0]!.pending_adjustments).toBeGreaterThan(0);
      }
      expect(await env.DB.prepare("SELECT * FROM wae_cost_plans").first()).toBeNull();
      expect(await env.DB.prepare("SELECT COUNT(*) AS n, SUM(cents) AS total FROM wae_cost_ledger").first())
        .toEqual(state === "live" ? { n: 2001, total: 4002 } : { n: 2000, total: 4000 });
      expect((await env.CLICKS_ARCHIVE.list({ prefix: "work/cost/" })).objects).toHaveLength(0);
    } finally { fx.mockRestore(); clock.mockRestore(); }
  });

  it("rejects a stale lease inside the ledger transaction", async () => {
    const s = await seedOwnerAndCampaign("fenced");
    const at = Date.now();
    const ctx: Env = { ...env, APP_URL: "https://capve.app" };
    const scope = { userId: s.userId, from: at, to: at };
    await serializeCostUpdate(ctx, scope, async lease => {
      await env.DB.prepare("UPDATE wae_cost_leases SET token = 'new-owner' WHERE account_id = ?").bind(s.userId).run();
      await expect(enqueueAdjustments(ctx, { ...scope, lease }, [
        { program_id: s.programId, created_at: at, delta_cost_cents: 100 },
      ], { remaining: 0 })).rejects.toThrow(/CHECK/);
    });
    expect(await env.DB.prepare("SELECT * FROM wae_cost_ledger").first()).toBeNull();
    expect(await env.DB.prepare("SELECT * FROM wae_cost_batches").first()).toBeNull();
  });

  it("continues publishing other accounts after a rejected write", async () => {
    const a = await seedOwnerAndCampaign("failed-publish");
    const b = await seedOwnerAndCampaign("next-publish");
    const at = Date.now();
    const sent: string[] = [];
    const storage: Env = { ...env, APP_URL: "https://capve.app", CLICK_STORAGE_MODE: "wae",
      CF_ACCOUNT_ID: "a", CF_ANALYTICS_API_TOKEN: "t", CLICKS_AE: { writeDataPoint(p) {
        const id = String(p!.indexes![0]);
        if (id === a.programId) throw new Error("failure");
        sent.push(id);
      } } };
    for (const account of [a, b]) {
      await enqueueAdjustments(storage, { userId: account.userId, from: at, to: at }, [
        { program_id: account.programId, created_at: at, delta_cost_cents: 1 },
      ], { remaining: 0 });
    }
    await resumeCostBatches(storage, { remaining: 200 });
    expect(sent).toEqual([b.programId]);
    expect(await env.DB.prepare("SELECT account_id FROM wae_cost_batches").first("account_id")).toBe(a.userId);
  });

  it("limits pending conflicts to matching campaigns and skips a busy account during resume", async () => {
    const a = await seedOwnerAndCampaign("pending-a");
    const b = await seedOwnerAndCampaign("pending-b");
    const now = Date.now();
    const sent: string[] = [];
    const storage: Env = { ...env, APP_URL: "https://capve.app", CLICK_STORAGE_MODE: "wae",
      CF_ACCOUNT_ID: "a", CF_ANALYTICS_API_TOKEN: "t",
      CLICKS_AE: { writeDataPoint(point) { sent.push(String(point?.indexes?.[0])); } } };
    const scope = { userId: a.userId, from: now, to: now };
    for (const account of [a, b]) {
      await enqueueAdjustments(storage, { ...scope, userId: account.userId }, [{
        program_id: account.programId, created_at: now, delta_cost_cents: 15,
      }], { remaining: 0 });
    }
    const check = (filter: { programId?: string; trafficSourceId?: string }) =>
      serializeCostUpdate(storage, { ...scope, ...filter }, async () => "ok");
    await expect(check({ programId: a.programId })).rejects.toThrow("overlapping spend");
    await expect(check({ trafficSourceId: a.sourceId })).rejects.toThrow("overlapping spend");
    await expect(check({ programId: b.programId })).resolves.toBe("ok");
    await expect(check({ trafficSourceId: b.sourceId })).resolves.toBe("ok");
    await env.DB.prepare("INSERT INTO wae_cost_leases VALUES (?, 'busy', ?)").bind(a.userId, now + 60000).run();
    await resumeCostBatches(storage, { remaining: 100 });
    expect(sent).toEqual([b.programId]);
    await env.DB.prepare("DELETE FROM wae_cost_leases WHERE account_id = ?").bind(a.userId).run();
    await resumeCostBatches(storage, { remaining: 100 });
    expect(sent).toEqual([b.programId, a.programId]);
  });

  it("bounds five changing hourly imports to one queued point per untouched group", async () => {
    const s = await seedOwnerAndCampaign("hourly");
    const at = Date.now() - 60_000;
    const scope = { userId: s.userId, origin: "api" as const, from: at, to: at + 60_000 };
    let cents = 0;
    const storage: Env = { ...env, APP_URL: "https://capve.app", CLICK_STORAGE_MODE: "wae",
      CF_ACCOUNT_ID: "a", CF_ANALYTICS_API_TOKEN: "t",
      CLICKS_AE: { writeDataPoint(p) { cents += p!.doubles![5]!; } } };
    const points = Array.from({ length: 2000 }, (_, i) => ({
      program_id: s.programId, created_at: at, sub1: String(i), delta_cost_cents: 1,
    }));
    for (let hour = 0; hour < 5; hour++) {
      await enqueueAdjustments(storage, scope, points, { remaining: 200 });
      expect(await env.DB.prepare("SELECT SUM(points) AS n FROM wae_cost_batches WHERE sent_at IS NULL")
        .first("n")).toBe(1800);
      for (let tick = 0; tick < 6; tick++) await resumeCostBatches(storage, { remaining: 200 });
    }
    for (let tick = 0; tick < 3; tick++) await resumeCostBatches(storage, { remaining: 200 });
    expect(cents).toBe(10_000);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n, SUM(cents) AS cents FROM wae_cost_ledger").first())
      .toEqual({ n: 2000, cents: 10_000 });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM wae_cost_batches").first("n")).toBe(0);
  });

  it.each(["api", "manual"] as const)("queues %s spend across 201 groups and resumes in order", async (origin) => {
    const seeded = await seedOwnerAndCampaign("costqueue");
    const now = Date.now();
    const from = now - 60_000;
    await ensureWaeCutoverAt(env.DB, from);
    const cents: number[] = [];
    const storage: Env = {
      ...env, APP_URL: "https://capve.app", CLICK_STORAGE_MODE: "wae", CF_ACCOUNT_ID: "a", CF_ANALYTICS_API_TOKEN: "t",
      CLICKS_AE: { writeDataPoint(point) { cents.push(point!.doubles![5]!); } },
    };
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      Response.json({ data: Array.from({ length: 201 }, (_, i) => ({
        blob2: seeded.affId, blob12: String(i), event_kind: "click",
        hour_mid_ms: Math.floor((from + 1) / 3_600_000) * 3_600_000 + 1_800_000,
        hour_clicks: 1, in_range_clicks: 1, in_range_cost_cents: 0, min_click_ms: from + 1,
      })) }));
    try {
      const budget = { remaining: 200 };
      const input = { userId: seeded.userId, programId: seeded.programId, origin, from, to: now };
      const result = await applyCostUpdate(env.DB, { ...input, totalCents: 1005 }, storage, budget);
      expect(budget.remaining).toBe(0);
      expect(cents).toHaveLength(200);
      if (origin === "api") {
        for (let multiplier = 6; multiplier <= 10; multiplier++) {
          const latest = await applyCostUpdate(env.DB, { ...input, totalCents: 201 * multiplier }, storage, budget);
          const history = await listCostUpdates(env.DB, seeded.userId, seeded.programId, null);
          expect(history.find(row => row.id === latest.id)?.pending_adjustments).toBe(201);
          expect(history.filter(row => row.id !== latest.id).every(row => !row.pending_adjustments)).toBe(true);
          expect(await env.DB.prepare("SELECT SUM(points) AS n FROM wae_cost_batches WHERE sent_at IS NULL")
            .first("n")).toBe(201);
        }
      } else {
        expect(result.pending_adjustments).toBe(1);
        expect((await listCostUpdates(env.DB, seeded.userId, seeded.programId, null))[0]?.pending_adjustments).toBe(1);
      }
      await resumeCostBatches(storage, { remaining: 200 });
      await resumeCostBatches(storage, { remaining: 200 });
      expect((await listCostUpdates(env.DB, seeded.userId, seeded.programId, null))[0]?.pending_adjustments).toBeFalsy();
      expect(cents).toHaveLength(origin === "api" ? 401 : 201);
      expect(cents.reduce((a, b) => a + b, 0)).toBe(origin === "api" ? 2010 : 1005);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe("cutover recovery", () => {
  it("lowers the cached cutover when an earlier request finishes its probe last", async () => {
    const seeded = await seedOwnerAndCampaign("probe-order");
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    let startSecond!: () => void;
    let release!: () => void;
    const entered = new Promise<void>(resolve => { startSecond = resolve; });
    const pause = new Promise<void>(resolve => { release = resolve; });
    const probe = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ data: [] }))
      .mockImplementationOnce(async () => { startSecond(); await pause; return Response.json({ data: [] }); });
    const times: number[] = [];
    // A fresh binding identity simulates a cold isolate, independent of earlier tests.
    const db = new Proxy(env.DB, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const storage: Env = { ...env, DB: db, APP_URL: "https://capve.app", CLICK_STORAGE_MODE: "wae",
      AUTH_SECRET, CF_ACCOUNT_ID: "a", CF_ANALYTICS_API_TOKEN: "t",
      CLICKS_AE: { writeDataPoint(p) { times.push(p!.doubles![0]!); } } };
    const click = () => fetchWorker(new Request(`https://capve.app/c/${seeded.campaignKey}`), storage);
    try {
      const first = click();
      await entered;
      clock.mockReturnValue(start + 1000);
      await fetchWorker(new Request(`https://capve.app/c/${seeded.campaignKey}`), { ...storage, CLICKS_AE: { ...storage.CLICKS_AE! } });
      release();
      await first;
      expect(times).toEqual([start + 1000, start]);
      expect(await env.DB.prepare("SELECT cutover_at FROM click_storage_state WHERE id = 1").first("cutover_at")).toBe(start);
    } finally {
      release();
      clock.mockRestore();
      probe.mockRestore();
    }
  });

  it("keeps a durable D1 copy and mirrors the click when SQL access is denied", async () => {
    const seeded = await seedOwnerAndCampaign("probefail");
    await ensureWaeCutoverAt(env.DB, Date.now() - 10_000);
    const writeDataPoint = vi.fn();
    const binding = { writeDataPoint };
    const probe = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 403 }));
    try {
      const response = await fetchWorker(new Request(`https://capve.app/c/${seeded.campaignKey}`), {
        ...env, APP_URL: "https://capve.app", CLICK_STORAGE_MODE: "wae",
        CF_ACCOUNT_ID: "a", CF_ANALYTICS_API_TOKEN: "denied", CLICKS_AE: binding,
      });
      const click = new URL(response.headers.get("location")!).searchParams.get("click_id");
      expect(click).not.toMatch(/^clk_w_/);
      expect(await env.DB.prepare("SELECT id FROM clicks WHERE id = ?").bind(click).first("id")).toBe(click);
      expect(writeDataPoint.mock.calls[0]?.[0].blobs[16]).toBe(click);
      const storage: Env = { ...env, APP_URL: "https://capve.app", CLICK_STORAGE_MODE: "wae",
        CF_ACCOUNT_ID: "a", CF_ANALYTICS_API_TOKEN: "denied", CLICKS_AE: binding };
      expect(response.headers.get("set-cookie")).toContain(uniqueCookieName(seeded.programId));
      await fetchWorker(new Request(`https://capve.app/c/${seeded.campaignKey}`), storage);
      expect(writeDataPoint.mock.calls.map(call => call[0].doubles[2])).toEqual([1, 0]);
      expect(writeDataPoint.mock.calls[0]?.[0].indexes).toEqual([`d1:${seeded.programId}`]);
      expect(probe).toHaveBeenCalledTimes(1);
      probe.mockImplementation(async () => Response.json({ data: [] }));
      const log = await listClickLog(env.DB, seeded.programId, { limit: 5 }, storage);
      expect(log).toHaveLength(2);
      expect(log.map(row => row.id)).toContain(click);
    } finally {
      probe.mockRestore();
    }
  });

  it("restarts the closing pass and maps over 1080 programs within the cron budget", async () => {
    const seeded = await seedOwnerAndCampaign("closing");
    const now = Date.UTC(2026, 11, 1, 0, 5);
    await env.DB.prepare(`UPDATE click_storage_state SET cutover_at = ?, wae_billing_synced_at = ?,
      wae_billing_cursor_period = '2026-11', wae_billing_cursor_account_id = ? WHERE id = 1`)
      .bind(Date.UTC(2026, 9, 1), now - 900_000, seeded.userId).run();
    let clicks = 42;
    const probe = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({
      data: [{ program_id: seeded.programId, real_clicks: clicks },
        ...Array.from({ length: 1081 }, (_, i) => ({ program_id: "missing_" + i, real_clicks: 1 }))],
    }));
    try {
      const storage: Env = {
        ...env, APP_URL: "https://capve.app", CLICK_STORAGE_MODE: "wae",
        CF_ACCOUNT_ID: "a", CF_ANALYTICS_API_TOKEN: "t", CLICKS_AE: { writeDataPoint() {} },
      };
      const result = await syncWaeBillingUsage(storage, now, { maxQueries: 15 });
      expect(result.queriesUsed).toBeLessThanOrEqual(15);
      expect(await env.DB.prepare("SELECT clicks FROM billing_usage WHERE account_id = ? AND period = '2026-11'")
        .bind(seeded.userId).first("clicks")).toBe(42);
      // The first pass finishes early. Another starts before the cutoff and
      // exhausts its budget after November, before processing December.
      clicks = 47;
      await syncWaeBillingUsage(storage, Date.UTC(2026, 11, 1, 0, 50), { maxQueries: 4 });
      const november = () => env.DB.prepare("SELECT clicks FROM billing_usage WHERE account_id = ? AND period = '2026-11'")
        .bind(seeded.userId).first("clicks");
      expect(await november()).toBe(47);
      clicks = 50;
      await syncWaeBillingUsage(storage, Date.UTC(2026, 11, 1, 1, 0), { maxQueries: 15 });
      expect(await november()).toBe(50);
      clicks = 60;
      await syncWaeBillingUsage(storage, Date.UTC(2026, 11, 1, 1, 15), { maxQueries: 15 });
      expect(await november()).toBe(50);
    } finally {
      probe.mockRestore();
    }
  });
});

describe("archive generations and supplemental clicks", () => {
  it("patches only the located LP part before rebuilding and retries with a fresh ETag", async () => {
    const seeded = await seedOwnerAndCampaign("lp-parts");
    const now = Date.now();
    const at = now - 100 * 86_400_000;
    const day = utcDayString(at);
    const keys = [0, 1, 2].map(i => rawPartKeyFor(seeded.programId, day, i));
    const rollup = rollupKeyFor(seeded.programId, day);
    for (const [i, key] of keys.entries()) {
      await putGzipNdjson(env.CLICKS_ARCHIVE, key, [JSON.stringify({
        id: "clk_part_" + i, program_id: seeded.programId, affiliate_id: seeded.affId,
        created_at: at + i, cost_cents: 5, is_bot: false,
      })]);
    }
    await env.DB.prepare(`INSERT INTO click_archive_days
      (program_id, day, source, clicks_count, real_clicks_count, rollup_key, raw_keys_json, archived_at)
      VALUES (?, ?, 'd1', 3, 3, ?, ?, ?)`)
      .bind(seeded.programId, day, rollup, JSON.stringify(keys), now).run();
    await env.DB.prepare("INSERT INTO legacy_click_parts VALUES ('clk_part_2', ?, ?)")
      .bind(seeded.programId, keys[2]).run();
    const reads: string[] = [];
    let failRollup = false;
    let conflict = true;
    const bucket = new Proxy(env.CLICKS_ARCHIVE, {
      get(target, prop) {
        if (prop === "get") return (key: string) => { reads.push(key); return target.get(key); };
        if (prop === "put") return async (...args: Parameters<R2Bucket["put"]>) => {
          if (args[0] === rollup && failRollup) throw new Error("rollup unavailable");
          if (args[0] === keys[2] && conflict) {
            conflict = false;
            const [row] = await readGzipNdjson<ArchivedRawClick>(target, keys[2]!);
            await putGzipNdjson(target, keys[2]!, [JSON.stringify({ ...row, cost_cents: 15 })]);
          }
          return target.put(...args);
        };
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const patch = () => invalidateArchivedDayForLateLp(env.DB, seeded.programId, at + 2, {
      CLICKS_ARCHIVE: bucket,
    }, now, "clk_part_2");
    await patch();
    expect(reads).toEqual([keys[2], keys[2], ...keys]);
    expect((await getGzipJson<DailyClickRollup>(bucket, rollup))?.total).toMatchObject({
      clicks: 3, lp_clicks: 1, click_cost_cents: 25,
    });
    // A lost rollup can be rebuilt even if the raw marker was already written.
    await env.CLICKS_ARCHIVE.delete(rollup);
    await env.DB.prepare("DELETE FROM legacy_click_parts WHERE click_id = 'clk_part_2'").run();
    const repair = (repeat: boolean) => repairLateLp({ ...env, APP_URL: "https://capve.app", CLICKS_ARCHIVE: bucket },
      seeded.programId, at + 2, now, "clk_part_2", repeat);
    failRollup = true;
    await expect(repair(false)).rejects.toThrow("rollup unavailable");
    failRollup = false;
    await repair(true);
    expect((await getGzipJson<DailyClickRollup>(bucket, rollup))?.total.lp_clicks).toBe(1);
    reads.length = 0;
    await repair(true);
    expect(reads).toEqual([]);
  });

  it("recovers a sampled-out signed visit after raw publication without inventing a click", async () => {
    const s = await seedOwnerAndCampaign("cold-lp");
    const now = Date.now();
    const at = now - 100 * 86_400_000;
    const day = utcDayString(at);
    const key = rawPartKeyFor(s.programId, day, 0);
    const rollup = rollupKeyFor(s.programId, day);
    const id = "clk_w_cold_missing";
    const storage: Env = { ...env, APP_URL: "https://capve.app" };
    await expect(repairLateLp(storage, s.programId, at, now, id, false, {
      affiliate_id: s.affId, country: "PT", sub1: "late", creative_id: "cr_cold",
    })).rejects.toThrow("awaiting an archive manifest");
    await putGzipNdjson(env.CLICKS_ARCHIVE, key, [JSON.stringify({
      id: "clk_w_other", program_id: s.programId, affiliate_id: s.affId, created_at: at, cost_cents: 15,
    })]);
    await env.DB.prepare(`INSERT INTO click_archive_days
      (program_id, day, source, clicks_count, real_clicks_count, rollup_key, raw_keys_json, archived_at)
      VALUES (?, ?, 'wae', 1, 1, ?, ?, ?)`).bind(s.programId, day, rollup, JSON.stringify([key]), now).run();
    const broken = new Proxy(env.CLICKS_ARCHIVE, {
      get(target, prop) {
        if (prop === "put") return async (...args: Parameters<R2Bucket["put"]>) => {
          if (args[0] === rollup) throw new Error("rollup unavailable");
          return target.put(...args);
        };
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    await expect(repairLateLp({ ...storage, CLICKS_ARCHIVE: broken }, s.programId, at, now + 1, id, true))
      .rejects.toThrow("rollup unavailable");
    // Older missing manifests must not occupy the three cron slots.
    await env.DB.prepare(`INSERT INTO pending_lp_repairs
      (click_id, program_id, created_at, visited_at, retry_at)
      SELECT 'clk_w_stuck_' || value, ?, ?, ?, ? FROM json_each(?)`)
      .bind(s.programId, at - 86_400_000, now, now, JSON.stringify(Array.from({ length: 200 }, (_, i) => i))).run();
    await retryLateLpRepairs(storage, now + 60_001);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM pending_lp_repairs WHERE retry_at = ?")
      .bind(now).first("n")).toBe(200);
    await repairLateLp(storage, s.programId, at, now + 60_002, id, true);
    expect(await readGzipNdjson(env.CLICKS_ARCHIVE, key)).toHaveLength(1);
    const all = await readGzipNdjson<ArchivedRawClick>(env.CLICKS_ARCHIVE, key, true);
    expect(all).toHaveLength(2);
    expect(all[1]).toMatchObject({ id, lp_only: true, lp_clicked_at: now, country: "PT", sub1: "late" });
    expect((await getGzipJson<DailyClickRollup>(env.CLICKS_ARCHIVE, rollup))?.total)
      .toMatchObject({ clicks: 1, lp_clicks: 1, click_cost_cents: 15 });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM pending_lp_repairs WHERE click_id = ?")
      .bind(id).first("n")).toBe(0);
  });

  it("repairs the published archive if the last eligible LP refresh fails", async () => {
    const s = await seedOwnerAndCampaign("expired-lp");
    const dayMs = 86_400_000;
    const now = utcDayStartMs(utcDayString(Date.now())) + 3_600_000;
    const at = now - 89 * dayMs;
    const day = utcDayString(at);
    const key = rawPartKeyFor(s.programId, day, 0);
    const rollup = rollupKeyFor(s.programId, day);
    const storage: Env = { ...env, APP_URL: "https://capve.app", CLICK_STORAGE_MODE: "wae",
      CF_ACCOUNT_ID: "a", CF_ANALYTICS_API_TOKEN: "t", CLICKS_AE: { writeDataPoint() {} } };
    await ensureWaeCutoverAt(env.DB, at - 1);
    await putGzipNdjson(env.CLICKS_ARCHIVE, key, [JSON.stringify({
      id: "clk_w_day88", program_id: s.programId, affiliate_id: s.affId, created_at: at, cost_cents: 15,
    })]);
    const published = createEmptyRollup(s.programId, day, "wae");
    Object.assign(published.total, { clicks: 1, unique_clicks: 1, click_cost_cents: 15 });
    await putGzipJson(env.CLICKS_ARCHIVE, rollup, published);
    await env.DB.prepare(`INSERT INTO click_archive_days
      (program_id, day, source, clicks_count, real_clicks_count, rollup_key, raw_keys_json, archived_at)
      VALUES (?, ?, 'wae', 1, 1, ?, ?, ?)`).bind(s.programId, day, rollup, JSON.stringify([key]), at + dayMs).run();
    await repairLateLp(storage, s.programId, at, now - dayMs, "clk_w_day88", false, { affiliate_id: s.affId });
    await repairLateLp(storage, s.programId, at, now, "clk_w_day89", false, { affiliate_id: s.affId });
    const sql = vi.spyOn(globalThis, "fetch").mockImplementation(async (_, init) =>
      String(init?.body).includes("GROUP BY program_id, day")
        ? Response.json({ data: [{ program_id: s.programId, day }] })
        : new Response(null, { status: 503 }));
    try {
      expect((await archiveWaeDaysToR2(storage, { now })).failedDays).toBe(1);
    } finally { sql.mockRestore(); }
    await retryLateLpRepairs(storage, now + 60_000);
    expect((await getGzipJson<DailyClickRollup>(env.CLICKS_ARCHIVE, rollup))?.total.lp_clicks).toBe(0);
    const version = () => env.DB.prepare("SELECT version FROM wae_snapshot_versions WHERE program_id = ? AND day = ?")
      .bind(s.programId, day).first("version");
    const before = await version();
    // A visitor can lose the cookie while the original marker is still retained.
    await repairLateLp(storage, s.programId, at, now + dayMs - 3_600_000, "clk_w_day88", false, { affiliate_id: s.affId });
    expect(await version()).toBe(before);
    await retryLateLpRepairs(storage, now + dayMs);
    await retryLateLpRepairs(storage, now + 2 * dayMs);
    expect((await getGzipJson<DailyClickRollup>(env.CLICKS_ARCHIVE, rollup))?.total)
      .toMatchObject({ clicks: 1, lp_clicks: 2, click_cost_cents: 15 });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM pending_lp_repairs").first("n")).toBe(0);
  });

  it.each([
    { phase: "discovery", firstArchive: false, minute: 0 },
    { phase: "publication", firstArchive: false, minute: 0 },
    { phase: "publication", firstArchive: false, minute: -3 },
    { phase: "publication", firstArchive: true, minute: -3 },
  ])("keeps final spend and visits during $phase (first archive $firstArchive, UTC offset $minute min)", async ({ phase, firstArchive, minute }) => {
    const s = await seedOwnerAndCampaign("midnight-lp");
    const dayMs = 86_400_000;
    const midnight = utcDayStartMs(utcDayString(Date.now()));
    const at = midnight - 90 * dayMs + 1000;
    const day = utcDayString(at);
    const storage: Env = { ...env, APP_URL: "https://capve.app", CLICK_STORAGE_MODE: "wae",
      CF_ACCOUNT_ID: "a", CF_ANALYTICS_API_TOKEN: "t", CLICKS_AE: { writeDataPoint() {} } };
    await ensureWaeCutoverAt(env.DB, at - 1);
    const id = "clk_w_midnight";
    let price = 5;
    let repaired = false;
    const visit = async () => {
      repaired = true;
      const clock = vi.spyOn(Date, "now").mockReturnValue(midnight + minute * 60_000);
      try {
        await expect(applyCostUpdate(env.DB, {
          userId: s.userId, programId: s.programId, from: at, to: at + 1, totalCents: 200,
        }, storage)).rejects.toMatchObject({ status: 409 });
      } finally { clock.mockRestore(); }
      await repairLateLp(storage, s.programId, at, midnight + minute * 60_000, id, false, { affiliate_id: s.affId });
      await retryLateLpRepairs(storage, midnight + 5 * 60_000);
    };
    const sql = vi.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
      const query = String(init?.body);
      if (query.includes("GROUP BY program_id, day")) {
        if (phase === "discovery" && price === 100 && !repaired) await visit();
        return Response.json({ data: [{ program_id: s.programId, day }] });
      }
      if (query.includes("SELECT blob2, blob3, blob4")) return Response.json({ data: [
        { blob2: s.affId, blob17: id, double1: at, double3: 1, double6: price },
      ] });
      return Response.json({ data: [] });
    });
    try {
      if (!firstArchive) {
        expect((await archiveWaeDaysToR2(storage, { now: midnight - 600_000 })).archivedDays).toBe(1);
        await env.DB.prepare("UPDATE click_archive_days SET needs_refresh = 1 WHERE program_id = ?").bind(s.programId).run();
      }
      price = 100;
      const bucket = new Proxy(env.CLICKS_ARCHIVE, {
        get(target, prop) {
          if (prop === "head") return async (key: string) => {
            if (phase === "publication" && !repaired && key.endsWith(".json.gz")) await visit();
            return target.head(key);
          };
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const result = await archiveWaeDaysToR2({ ...storage, CLICKS_ARCHIVE: bucket }, { now: midnight - 5 * 60_000 });
      expect(repaired).toBe(true);
      expect(result).toEqual({ archivedDays: 1, failedDays: 0 });
      expect(await env.DB.prepare("SELECT retry_at FROM pending_lp_repairs WHERE click_id = ?")
        .bind(id).first("retry_at")).toBe(midnight + 3_600_000);
      await retryLateLpRepairs(storage, midnight + 3_600_000);
      await retryLateLpRepairs(storage, midnight + 4_200_000);
      expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM pending_lp_repairs").first("n")).toBe(0);
      const key = await env.DB.prepare("SELECT rollup_key FROM click_archive_days WHERE program_id = ?")
        .bind(s.programId).first<string>("rollup_key");
      expect((await getGzipJson<DailyClickRollup>(env.CLICKS_ARCHIVE, key!))?.total)
        .toMatchObject({ clicks: 1, lp_clicks: 1, click_cost_cents: 100 });
      // A published day is safe to edit directly, even during the guard window.
      const clock = vi.spyOn(Date, "now").mockReturnValue(midnight + 600_000);
      try {
        await expect(applyCostUpdate(env.DB, {
          userId: s.userId, programId: s.programId, from: at, to: at + 1, totalCents: 200,
        }, storage)).resolves.toMatchObject({ clicks_updated: 1 });
        const nextKey = await env.DB.prepare("SELECT rollup_key FROM click_archive_days WHERE program_id = ?")
          .bind(s.programId).first<string>("rollup_key");
        expect(nextKey).not.toBe(key);
        expect((await getGzipJson<DailyClickRollup>(env.CLICKS_ARCHIVE, nextKey!))?.total)
          .toMatchObject({ clicks: 1, lp_clicks: 1, click_cost_cents: 200 });
        expect((await getGzipJson<DailyClickRollup>(env.CLICKS_ARCHIVE, key!))?.total)
          .toMatchObject({ clicks: 1, lp_clicks: 1, click_cost_cents: 100 });
      } finally { clock.mockRestore(); }
    } finally { sql.mockRestore(); }
  });

  it.each([
    { change: "spend", hotDays: "90", refresh: true },
    { change: "spend", hotDays: "7", refresh: false },
    { change: "visit", hotDays: "90", refresh: false },
    { change: "visit", hotDays: "90", refresh: true },
    { change: "visit", hotDays: "7", refresh: true },
  ])("retries a day-89 snapshot after a fallback $change (hot days $hotDays, refresh $refresh)", async ({ change, hotDays, refresh }) => {
    const s = await seedOwnerAndCampaign("fallback-race");
    const now = Date.UTC(2026, 11, 12, 12);
    const at = now - 89 * 86_400_000;
    const storage: Env = { ...env, APP_URL: "https://capve.app", CLICK_STORAGE_MODE: "wae", CLICK_HOT_DAYS: hotDays,
      CF_ACCOUNT_ID: "a", CF_ANALYTICS_API_TOKEN: "t", CLICKS_AE: { writeDataPoint() {} } };
    await ensureWaeCutoverAt(env.DB, at - 1);
    await env.DB.prepare("INSERT INTO clicks(id, program_id, affiliate_id, created_at, cost_cents) VALUES ('fallback', ?, ?, ?, 5)")
      .bind(s.programId, s.affId, at).run();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const sql = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ data: [] }));
    try {
      if (refresh) {
        expect((await archiveWaeDaysToR2(storage, { now: now - 600_000 })).archivedDays).toBe(1);
        await env.DB.prepare("UPDATE click_archive_days SET needs_refresh = 1 WHERE program_id = ?").bind(s.programId).run();
      }
      const edit = () => applyCostUpdate(env.DB, {
        userId: s.userId, programId: s.programId, from: at, to: at + 1, totalCents: 70,
      }, storage);
      if (hotDays === "7" && change === "spend") {
        // A short live reporting window leaves only the fallback D1 range at 23:55.
        clock.mockReturnValue(now + 12 * 3_600_000 - 300_000);
        await expect(edit()).rejects.toMatchObject({ status: 409 });
        clock.mockReturnValue(now);
      }
      let changed = false;
      const bucket = new Proxy(env.CLICKS_ARCHIVE, {
        get(target, prop) {
          if (prop === "head") return async (key: string) => {
            if (!changed && key.endsWith(".json.gz")) {
              changed = true;
              if (change === "spend") {
                await expect(edit()).resolves.toMatchObject({ clicks_updated: 1 });
              } else {
                await env.DB.prepare("UPDATE clicks SET lp_clicked_at = ? WHERE id = 'fallback'").bind(now).run();
                await repairLateLp(storage, s.programId, at, now, "fallback", false);
              }
            }
            return target.head(key);
          };
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      expect(await archiveWaeDaysToR2({ ...storage, CLICKS_ARCHIVE: bucket }, { now }))
        .toEqual({ archivedDays: 0, failedDays: 0 });
      expect(changed).toBe(true);
      expect(await runClickArchiveCron(storage, now + 600_000))
        .toMatchObject({ prunedD1Clicks: 0, archivedWaeDays: 1 });
      const key = await env.DB.prepare("SELECT rollup_key FROM click_archive_days WHERE program_id = ?")
        .bind(s.programId).first<string>("rollup_key");
      expect((await getGzipJson<DailyClickRollup>(env.CLICKS_ARCHIVE, key!))?.total)
        .toMatchObject({ clicks: 1, lp_clicks: change === "visit" ? 1 : 0, click_cost_cents: change === "spend" ? 70 : 5 });
    } finally { clock.mockRestore(); sql.mockRestore(); }
  });

  it.each([
    { age: 89, hotDays: "90", converted: false, finalCost: 70 },
    { age: 50, hotDays: "7", converted: false, finalCost: 70 },
    { age: 50, hotDays: "7", converted: false, finalCost: 90 },
    { age: 50, hotDays: "7", converted: true, finalCost: 90 },
    { age: 50, hotDays: "7", converted: false, finalCost: 70, signed: true },
    { age: 50, hotDays: "7", converted: false, finalCost: 90, signed: true },
  ])(
    "refreshes a day-$age snapshot published during spend planning (converted $converted, cost $finalCost, signed $signed)",
    async ({ age, hotDays, converted, finalCost, signed = false }) => {
      const s = await seedOwnerAndCampaign("spend-publish");
      const now = Date.UTC(2026, 11, 12, 12);
      const at = now - age * 86_400_000;
      const storage: Env = { ...env, APP_URL: "https://capve.app", CLICK_STORAGE_MODE: "wae", CLICK_HOT_DAYS: hotDays,
        CF_ACCOUNT_ID: "a", CF_ANALYTICS_API_TOKEN: "t", CLICKS_AE: { writeDataPoint() {} } };
      await ensureWaeCutoverAt(env.DB, at - 1);
      await env.DB.prepare("INSERT INTO clicks(id, program_id, affiliate_id, created_at, cost_cents) VALUES ('fallback', ?, ?, ?, 5)")
        .bind(s.programId, s.affId, at).run();
      if (converted) {
        await env.DB.prepare(`INSERT INTO conversions
          (id, program_id, affiliate_id, click_id, order_id, amount_cents, status, currency, created_at)
          VALUES ('sale', ?, ?, 'fallback', 'order', 100, 'approved', 'USD', ?)`)
          .bind(s.programId, s.affId, now).run();
      }
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      const sql = vi.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
        const query = String(init?.body);
        if (signed && query.includes("AS hour_mid_ms")) return Response.json({ data: [{
          hour_mid_ms: at, event_kind: "click", blob2: s.affId, in_range_clicks: 1, in_range_cost_cents: 5, min_click_ms: at,
        }] });
        if (signed && query.includes("SELECT blob2, blob3, blob4")) return Response.json({ data: [{
          blob17: "clk_w_signed", blob2: s.affId, double1: at, double3: 1, double6: 5,
        }] });
        return Response.json({ data: [] });
      });
      let editing = false;
      let published = false;
      const db = new Proxy(env.DB, {
        get(target, prop) {
          if (prop === "prepare") return (query: string) => {
            if (query.includes("UPDATE clicks SET cost_cents")) editing = true;
            return target.prepare(query);
          };
          if (prop === "batch") return async (statements: D1PreparedStatement[]) => {
            if (editing && !published) {
              expect((await archiveWaeDaysToR2(storage, { now })).archivedDays).toBe(1);
              published = true;
            }
            return target.batch(statements);
          };
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      try {
        await expect(applyCostUpdate(db, {
          userId: s.userId, programId: s.programId, from: at, to: at + 1, totalCents: 70,
        }, storage)).resolves.toMatchObject({ clicks_updated: signed ? 2 : 1 });
        expect(published).toBe(true);
        if (finalCost !== 70) {
          await expect(applyCostUpdate(env.DB, {
            userId: s.userId, programId: s.programId, from: at, to: at + 1, totalCents: finalCost,
          }, storage)).resolves.toMatchObject({ clicks_updated: signed ? 2 : 1 });
        }
        expect(await runClickArchiveCron(storage, now + 600_000))
          .toMatchObject({ prunedD1Clicks: 0, archivedWaeDays: 1 });
        const key = await env.DB.prepare("SELECT rollup_key FROM click_archive_days WHERE program_id = ?")
          .bind(s.programId).first<string>("rollup_key");
        expect((await getGzipJson<DailyClickRollup>(env.CLICKS_ARCHIVE, key!))?.total.click_cost_cents).toBe(finalCost);
        if (hotDays === "7") {
          expect((await runClickArchiveCron(storage, now + 1_200_000)).prunedD1Clicks).toBe(converted ? 0 : 1);
        }
      } finally { clock.mockRestore(); sql.mockRestore(); }
    },
  );

  it("recovers expired fallback edits from D1 before pruning without replacing signed history", async () => {
    const s = await seedOwnerAndCampaign("stuck-day");
    const now = Date.UTC(2026, 11, 12, 12);
    const at = now - 92 * 86_400_000;
    const storage: Env = { ...env, APP_URL: "https://capve.app", CLICK_STORAGE_MODE: "wae",
      CF_ACCOUNT_ID: "a", CF_ANALYTICS_API_TOKEN: "t", CLICKS_AE: { writeDataPoint() {} } };
    await ensureWaeCutoverAt(env.DB, at - 1);
    await env.DB.prepare("INSERT INTO clicks(id, program_id, affiliate_id, created_at, cost_cents) VALUES ('fallback', ?, ?, ?, 5)")
      .bind(s.programId, s.affId, at).run();
    const sql = vi.spyOn(globalThis, "fetch").mockImplementation(async (_, init) =>
      Response.json({ data: String(init?.body).includes("SELECT blob2, blob3, blob4")
        ? [{ blob17: "clk_w_signed", blob2: s.affId, double1: at, double3: 1, double6: 8 }] : [] }));
    try {
      expect((await archiveWaeDaysToR2(storage, { now: at + 2 * 86_400_000 })).archivedDays).toBe(1);
      await env.DB.prepare("UPDATE clicks SET cost_cents = 70, lp_clicked_at = ? WHERE id = 'fallback'").bind(now - 1).run();
      await env.DB.prepare("UPDATE click_archive_days SET needs_refresh = 1 WHERE program_id = ?").bind(s.programId).run();
      // Refuse to authorize pruning when a D1 click is missing from the published archive.
      await env.DB.prepare("INSERT INTO clicks(id, program_id, affiliate_id, created_at) VALUES ('missing', ?, ?, ?)")
        .bind(s.programId, s.affId, at + 1).run();
      expect((await runClickArchiveCron(storage, now - 600_000)).prunedD1Clicks).toBe(0);
      expect(await env.DB.prepare("SELECT needs_refresh FROM click_archive_days WHERE program_id = ?")
        .bind(s.programId).first("needs_refresh")).toBe(1);
      await env.DB.prepare("DELETE FROM clicks WHERE id = 'missing'").run();
      expect((await runClickArchiveCron(storage, now)).prunedD1Clicks).toBe(0);
      const row = await env.DB.prepare("SELECT * FROM click_archive_days WHERE program_id = ?").bind(s.programId).first<ArchiveDayRow>();
      expect(row?.needs_refresh).toBe(0);
      expect((await getGzipJson<DailyClickRollup>(env.CLICKS_ARCHIVE, row!.rollup_key))?.total)
        .toMatchObject({ clicks: 2, click_cost_cents: 78, lp_clicks: 1 });
      expect((await runClickArchiveCron(storage, now + 600_000)).prunedD1Clicks).toBe(1);
    } finally { sql.mockRestore(); }
  });

  it.each([
    { age: 90, sampled: false, concurrent: false },
    { age: 92, sampled: false, concurrent: true },
    { age: 92, sampled: true, concurrent: false },
  ])("keeps expired day-$age spend (sampled $sampled, concurrent $concurrent)", async ({ age, sampled, concurrent }) => {
    const s = await seedOwnerAndCampaign("expired-spend");
    const now = Date.UTC(2026, 11, 12, 12);
    const at = now - age * 86_400_000;
    const storage: Env = { ...env, APP_URL: "https://capve.app", CLICK_STORAGE_MODE: "wae",
      CF_ACCOUNT_ID: "a", CF_ANALYTICS_API_TOKEN: "t", CLICKS_AE: { writeDataPoint() {} } };
    await ensureWaeCutoverAt(env.DB, at - 1);
    await env.DB.prepare("INSERT INTO clicks(id, program_id, affiliate_id, created_at, cost_cents) VALUES ('fallback', ?, ?, ?, 5)")
      .bind(s.programId, s.affId, at).run();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const sql = vi.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
      const query = String(init?.body);
      if (query.includes("AS hour_mid_ms")) return Response.json({ data: [{
        hour_mid_ms: at, event_kind: "click", blob2: s.affId, in_range_clicks: 1, in_range_cost_cents: 5, min_click_ms: at,
      }] });
      return Response.json({ data: query.includes("SELECT blob2, blob3, blob4")
        ? [{ blob17: "clk_w_signed", blob2: s.affId, double1: at, double3: 1, double6: 5, sample_interval: sampled ? 9 : 1 }] : [] });
    });
    try {
      expect((await archiveWaeDaysToR2(storage, { now: at + 2 * 86_400_000 })).archivedDays).toBe(1);
      await env.DB.prepare("UPDATE click_archive_days SET needs_refresh = 1 WHERE program_id = ?").bind(s.programId).run();
      let raced = false;
      const bucket = new Proxy(env.CLICKS_ARCHIVE, {
        get(target, prop) {
          if (prop === "put") return async (...args: Parameters<R2Bucket["put"]>) => {
            const result = await target.put(...args);
            if (concurrent && !raced && args[0].endsWith(".ndjson.gz")) {
              raced = true;
              await recoverExpiredFallbackDay(storage, now);
            }
            return result;
          };
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const totalCents = sampled ? 4 : 90;
      await applyCostUpdate(env.DB, { userId: s.userId, programId: s.programId, from: at, to: at + 1, totalCents },
        { ...storage, CLICKS_ARCHIVE: bucket });
      expect(raced).toBe(concurrent);
      await env.DB.prepare("UPDATE clicks SET lp_clicked_at = ? WHERE id = 'fallback'").bind(now).run();
      await recoverExpiredFallbackDay(storage, now + 600_000);
      const row = await env.DB.prepare("SELECT * FROM click_archive_days WHERE program_id = ?").bind(s.programId).first<ArchiveDayRow>();
      expect(row?.needs_refresh).toBe(0);
      const rollup = await getGzipJson<DailyClickRollup>(env.CLICKS_ARCHIVE, row!.rollup_key);
      expect(rollup?.total.click_cost_cents).toBeCloseTo(totalCents);
      expect(rollup?.total.lp_clicks).toBe(1);
    } finally { clock.mockRestore(); sql.mockRestore(); }
  });

  it("rechecks the manifest when a refresh starts during prune verification", async () => {
    const s = await seedOwnerAndCampaign("prune-refresh");
    const now = Date.UTC(2026, 11, 12, 12);
    const at = now - 50 * 86_400_000;
    const day = utcDayString(at);
    const key = rollupKeyFor(s.programId, day);
    const raw = rawPartKeyFor(s.programId, day, 0);
    await env.DB.prepare("INSERT INTO clicks(id, program_id, affiliate_id, created_at) VALUES ('fallback', ?, ?, ?)")
      .bind(s.programId, s.affId, at).run();
    await env.DB.prepare(`INSERT INTO click_archive_days
      (program_id, day, source, clicks_count, real_clicks_count, rollup_key, raw_keys_json, archived_at)
      VALUES (?, ?, 'wae', 1, 1, ?, ?, ?)`).bind(s.programId, day, key, JSON.stringify([raw]), at).run();
    await putGzipJson(env.CLICKS_ARCHIVE, key, createEmptyRollup(s.programId, day, "wae"));
    await putGzipNdjson(env.CLICKS_ARCHIVE, raw, [JSON.stringify({ id: "fallback", created_at: at })]);
    const bucket = new Proxy(env.CLICKS_ARCHIVE, {
      get(target, prop) {
        if (prop === "head") return async (part: string) => {
          if (part === raw) {
            await env.DB.prepare("UPDATE click_archive_days SET needs_refresh = 1 WHERE program_id = ?").bind(s.programId).run();
          }
          return target.head(part);
        };
        return Reflect.get(target, prop, target);
      },
    });
    expect(await pruneArchivedD1Clicks({ ...env, APP_URL: "https://capve.app", CLICKS_ARCHIVE: bucket }, { now, hotDays: 7 }))
      .toEqual({ prunedClicks: 0, finalizedDays: 0 });
    expect(await env.DB.prepare("SELECT needs_refresh, pruned_at FROM click_archive_days WHERE program_id = ?")
      .bind(s.programId).first()).toMatchObject({ needs_refresh: 1, pruned_at: null });
    expect(await env.DB.prepare("SELECT id FROM clicks WHERE id = 'fallback'").first("id")).toBe("fallback");
  });

  it("shares the raw archive read limit across campaigns and days", async () => {
    const day = "2026-01-01";
    const at = utcDayStartMs(day) + 1000;
    const plan: TieredClickPlan = {
      mode: "wae", active: true, hasNonD1Data: true, excludeMaterializedWae: true,
      state: { cutover_at: at, wae_billing_synced_at: null }, waeHotStartMs: null, byProgram: new Map(),
    };
    const dates = new Map<string, Set<string>>();
    const count = R2_READ_CONCURRENCY + 2;
    for (let i = 0; i < count; i++) {
      const programId = "p" + i;
      const length = i === 0 ? count : 1;
      const r2Days: ArchiveDayRow[] = [];
      for (let d = 0; d < length; d++) {
        const created = at + d * 86_400_000;
        const date = utcDayString(created);
        const key = rawPartKeyFor(programId, date, 0);
        await putGzipNdjson(env.CLICKS_ARCHIVE, key, [JSON.stringify({
          id: `c${i}-${d}`, program_id: programId, created_at: created, ip: "192.0.2.1", cost_cents: 5 + d,
        })]);
        r2Days.push({ program_id: programId, day: date, source: "wae", archived_at: created, pruned_at: created,
          clicks_count: 1, real_clicks_count: 1, rollup_key: "unused", raw_keys_json: JSON.stringify([key]) });
      }
      plan.byProgram.set(programId, { programId, d1Ranges: [], waeRanges: [], r2Days,
        effectiveRange: { from: at, to: at + (length - 1) * 86_400_000 + 1 } });
      dates.set(programId, new Set([i === 0 ? "2026-01-02" : day]));
    }
    const reads: string[] = [];
    let active = 0;
    let peak = 0;
    const bucket = new Proxy(env.CLICKS_ARCHIVE, {
      get(target, prop) {
        if (prop === "get") return async (key: string) => {
          reads.push(key);
          peak = Math.max(peak, ++active);
          try { return await target.get(key); } finally { active--; }
        };
        return Reflect.get(target, prop, target);
      },
    });
    const storage = { ...env, APP_URL: "https://capve.app", CLICKS_ARCHIVE: bucket };
    const groups = await queryTieredExtraGroupedClicks(storage, "owner", plan, "ip", {});
    expect(groups).toHaveLength(count);
    for (const group of groups) {
      const n = group.programId === "p0" ? count : 1;
      expect(group.rows).toMatchObject([{ k: "192.0.2.1", clicks: n, cost: 5 * n + n * (n - 1) / 2 }]);
    }
    reads.length = 0;
    const costs = await queryTieredImportedDayClickCosts(storage, plan, dates, 330);
    for (let i = 0; i < count; i++) expect(costs.get("p" + i)).toBe(i === 0 ? 6 : 5);
    // The second local day spans the end of Jan 1 and the start of Jan 2 UTC.
    expect(reads).toHaveLength(count + 1);
    expect(reads).toContain(rawPartKeyFor("p0", day, 0));
    expect(reads).toContain(rawPartKeyFor("p0", "2026-01-02", 0));
    expect(peak).toBeGreaterThan(1);
    const { R2_RAW_READ_CONCURRENCY } = await import("../worker/lib/click-archive");
    expect(peak).toBeLessThanOrEqual(R2_RAW_READ_CONCURRENCY);

    // Mid-report R2 failure while sibling reads remain unresolved must not leak raw-read slots
    // or stall a subsequent independent report call (no module-global semaphore).
    let failCount = 0;
    const failingBucket = new Proxy(env.CLICKS_ARCHIVE, {
      get(target, prop) {
        if (prop === "get") {
          return async (key: string) => {
            failCount++;
            if (failCount === 1) throw new Error("Injected mid-report R2 failure");
            // Simulate a sibling read still pending when the first read fails.
            await new Promise(() => {});
            return target.get(key);
          };
        }
        return Reflect.get(target, prop, target);
      },
    });
    await expect(
      queryTieredExtraGroupedClicks({ ...storage, CLICKS_ARCHIVE: failingBucket }, "owner", plan, "ip", {}),
    ).rejects.toThrow("Injected mid-report R2 failure");

    // Separate subsequent report succeeds immediately with exact results.
    const recovered = await queryTieredExtraGroupedClicks(storage, "owner", plan, "ip", {});
    expect(recovered).toHaveLength(count);

    // Direct handover keeps concurrency strictly <= limit even when a new caller arrives during release.
    const { createConcurrencyLimiter } = await import("../worker/lib/click-archive");
    for (let delay = 0; delay < 10; delay++) {
      const lim = createConcurrencyLimiter(1);
      let cur = 0;
      let maxSeen = 0;
      let open!: () => void;
      const gate = new Promise<void>((r) => (open = r));
      const task = (wait: () => Promise<void>) =>
        lim(async () => {
          maxSeen = Math.max(maxSeen, ++cur);
          await wait();
          cur--;
        });
      const short = async () => {
        for (let i = 0; i < 3; i++) await null;
      };
      const first = task(() => gate);
      const queued = task(short);
      open();
      for (let i = 0; i < delay; i++) await null;
      await Promise.all([first, queued, task(short)]);
      expect(maxSeen).toBe(1);
    }
  });

  it("retains spend during a final snapshot crossing midnight and removes it a day later", async () => {
    const s = await seedOwnerAndCampaign("midnight-spend");
    const dayMs = 86_400_000;
    const midnight = Date.UTC(2026, 11, 12);
    const storage: Env = { ...env, APP_URL: "https://capve.app", CLICK_STORAGE_MODE: "wae",
      CF_ACCOUNT_ID: "a", CF_ANALYTICS_API_TOKEN: "t", CLICKS_AE: { writeDataPoint() {} } };
    await env.DB.prepare("INSERT INTO wae_cost_ledger(program_id, anchor, metadata, cents, resolved) VALUES (?, ?, '{}', 95, 0)")
      .bind(s.programId, midnight - 90 * dayMs + 1000).run();
    const cents = () => env.DB.prepare("SELECT cents FROM wae_cost_ledger WHERE program_id = ?").bind(s.programId).first("cents");
    const clock = vi.spyOn(Date, "now").mockReturnValue(midnight + 300_000);
    try {
      await resumeCostBatches(storage, { remaining: 0 });
      expect(await cents()).toBe(95);
      clock.mockReturnValue(midnight + dayMs + 300_000);
      await resumeCostBatches(storage, { remaining: 0 });
      expect(await cents()).toBeNull();
    } finally { clock.mockRestore(); }
  });

  it("merges late visits before WAE visibility and preserves them on subsequent refreshes", async () => {
    const s = await seedOwnerAndCampaign("delayed-lp");
    const midnight = utcDayStartMs(utcDayString(Date.now()));
    const now = midnight + 3_600_000;
    const day = utcDayString(midnight - 86_400_000);
    const at = utcDayStartMs(day) + 1000;
    await ensureWaeCutoverAt(env.DB, at - 1);
    const storage: Env = { ...env, APP_URL: "https://capve.app", CLICK_STORAGE_MODE: "wae",
      CF_ACCOUNT_ID: "a", CF_ANALYTICS_API_TOKEN: "t", CLICKS_AE: { writeDataPoint() {} } };
    const id = "clk_w_late";
    let visible = false;
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
      const sql = String(init?.body);
      if (sql.includes("GROUP BY program_id, day")) return Response.json({ data: [{ program_id: s.programId, day }] });
      if (sql.includes("SELECT blob2, blob3, blob4")) return Response.json({ data: [
        { blob2: s.affId, blob17: id, double1: at, sample_interval: 10 },
      ] });
      if (visible && sql.includes("blob1 = 'lp'")) return Response.json({ data: [
        { click_id: id, lp_at: at, lp_weight: 3, blob2: s.affId },
        { click_id: "clk_w_sampled_out", lp_at: at, lp_weight: 10, blob2: s.affId },
      ] });
      return Response.json({ data: [] });
    });
    const publish = async (expected: number) => {
      expect((await archiveWaeDaysToR2(storage, { now })).archivedDays).toBe(1);
      const row = await env.DB.prepare("SELECT * FROM click_archive_days WHERE program_id = ?")
        .bind(s.programId).first<ArchiveDayRow>();
      const rollup = await getGzipJson<DailyClickRollup>(env.CLICKS_ARCHIVE, row!.rollup_key);
      expect(rollup?.total).toMatchObject({ clicks: 10, lp_clicks: expected });
      const raw = await readGzipNdjson<ArchivedRawClick>(env.CLICKS_ARCHIVE, JSON.parse(row!.raw_keys_json)[0]);
      expect(raw).toHaveLength(1);
      if (expected) {
        expect(raw[0]?.lp_clicked_at).toBe(now);
        const records = await readGzipNdjson<ArchivedRawClick>(env.CLICKS_ARCHIVE, JSON.parse(row!.raw_keys_json)[0], true);
        expect(records.find(r => r.lp_only)).toMatchObject({
          path_id: s.pathId, creative_id: "cr_late", traffic_source_id: s.sourceId, city: "Lisbon", isp: "Example",
          sub10: "late", external_id: "ext", ip: "192.0.2.1", device_type: "desktop", is_unique: false,
        });
      }
    };
    try {
      expect(await archiveWaeDaysToR2(storage, { now: midnight + 5 * 60_000 }))
        .toEqual({ archivedDays: 0, failedDays: 0 });
      expect(spy).not.toHaveBeenCalled();
      await publish(0);
      for (const key of [id, "clk_w_sampled_out"]) {
        await repairLateLp(storage, s.programId, at, now, key, false, {
          affiliate_id: s.affId, path_id: s.pathId, creative_id: "cr_late", traffic_source_id: s.sourceId,
          packed_geo: JSON.stringify({ ci: "Lisbon", is: "Example" }), sub10: "late", external_id: "ext",
          ip: "192.0.2.1", device_type: "desktop", is_unique: false,
        });
      }
      await publish(2);
      await repairLateLp(storage, s.programId, at, now, id, true);
      expect((await archiveWaeDaysToR2(storage, { now })).archivedDays).toBe(0);
      await invalidateArchivedDayForLateLp(env.DB, s.programId, at, storage, now, id);
      await publish(2);
      visible = true;
      await invalidateArchivedDayForLateLp(env.DB, s.programId, at, storage, now, id);
      await publish(2);
      // The day is outside the normal refresh cutoff, but an earlier
      // invalidation still has one final opportunity to replace its manifest.
      const finalRun = now + 88 * 86_400_000;
      // A clean manifest can still be invalidated by a spend edit planned
      // before publication. Its direct LP patch must survive that replacement.
      await repairLateLp(storage, s.programId, at, finalRun, "clk_w_clean", false, { affiliate_id: s.affId });
      expect(await env.DB.prepare("SELECT snapshot_day FROM pending_lp_repairs WHERE click_id = 'clk_w_clean'")
        .first("snapshot_day")).toBe(day);
      await env.DB.prepare("UPDATE click_archive_days SET needs_refresh = 1 WHERE program_id = ?")
        .bind(s.programId).run();
      await repairLateLp(storage, s.programId, at, finalRun, "clk_w_boundary", false, { affiliate_id: s.affId });
      expect((await archiveWaeDaysToR2(storage, { now: finalRun })).archivedDays).toBe(1);
      const finalKey = await env.DB.prepare("SELECT rollup_key FROM click_archive_days WHERE program_id = ?")
        .bind(s.programId).first<string>("rollup_key");
      expect((await getGzipJson<DailyClickRollup>(env.CLICKS_ARCHIVE, finalKey!))?.total.lp_clicks).toBe(4);
      await archiveWaeDaysToR2(storage, { now: now + 91 * 86_400_000 });
      expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM pending_lp_repairs").first("n")).toBe(0);
    } finally { spy.mockRestore(); }
  });

  it("retains the published manifest and locator through failed and invalidated refreshes", async () => {
    const seeded = await seedOwnerAndCampaign("generations");
    const now = Date.now();
    const day = utcDayString(now - 2 * 86_400_000);
    const at = utcDayStartMs(day) + 1000;
    const clickId = id("clk");
    await ensureWaeCutoverAt(env.DB, at - 1);
    await env.DB.prepare("INSERT INTO clicks (id, program_id, affiliate_id, cost_cents, created_at) VALUES (?, ?, ?, 7, ?)")
      .bind(clickId, seeded.programId, seeded.affId, at).run();
    const storage: Env = { ...env, APP_URL: "https://capve.app", CLICK_STORAGE_MODE: "wae",
      CF_ACCOUNT_ID: "a", CF_ANALYTICS_API_TOKEN: "t", CLICKS_AE: { writeDataPoint() {} } };
    const probe = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ data: [] }));
    const manifest = () => env.DB.prepare("SELECT rollup_key, raw_keys_json FROM click_archive_days WHERE program_id = ?")
      .bind(seeded.programId).first<{ rollup_key: string; raw_keys_json: string }>();
    const locator = () => env.DB.prepare("SELECT part_key FROM legacy_click_parts WHERE click_id = ?").bind(clickId).first("part_key");
    try {
      expect((await archiveWaeDaysToR2(storage, { now })).archivedDays).toBe(1);
      const first = await manifest();
      const original = await locator();
      expect(original).toBe(JSON.parse(first!.raw_keys_json)[0]);
      await env.DB.prepare("UPDATE clicks SET cost_cents = 99 WHERE id = ?").bind(clickId).run();
      const invalidate = () => invalidateArchivedDayForLateLp(env.DB, seeded.programId, at, storage, now, clickId);
      await invalidate();
      let fail = true;
      const bucket = new Proxy(env.CLICKS_ARCHIVE, {
        get(target, prop) {
          if (prop === "put") return async (...args: Parameters<R2Bucket["put"]>) => {
            if (args[0].endsWith(".json.gz")) {
              if (fail && args[0].includes(seeded.programId)) throw new Error("rollup failed");
              if (!fail) await invalidate();
            }
            return target.put(...args);
          };
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const healthy = await seedOwnerAndCampaign("healthy");
      await env.DB.prepare("INSERT INTO clicks (id, program_id, affiliate_id, created_at) VALUES (?, ?, ?, ?)")
        .bind(id("clk"), healthy.programId, healthy.affId, at + 86_400_000).run();
      expect(await archiveWaeDaysToR2({ ...storage, CLICKS_ARCHIVE: bucket }, { now }))
        .toEqual({ failedDays: 1, archivedDays: 1 });
      fail = false;
      expect((await archiveWaeDaysToR2({ ...storage, CLICKS_ARCHIVE: bucket }, { now })).archivedDays).toBe(0);
      expect(await manifest()).toEqual(first);
      expect(await locator()).toBe(original);
      expect((await lookupArchivedLegacyClickById(storage, clickId))?.cost_cents).toBe(7);
      expect((await archiveWaeDaysToR2(storage, { now })).archivedDays).toBe(1);
      expect((await manifest())!.rollup_key).not.toBe(first!.rollup_key);
      expect(await locator()).not.toBe(original);
      expect((await lookupArchivedLegacyClickById(storage, clickId))?.cost_cents).toBe(99);
      await env.DB.prepare("DELETE FROM clicks WHERE id = ?").bind(clickId).run();
      await invalidate();
      const missing = new Proxy(env.CLICKS_ARCHIVE, {
        get(target, prop) {
          if (prop === "head") return async () => null;
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      expect((await archiveWaeDaysToR2({ ...storage, CLICKS_ARCHIVE: missing }, { now })).failedDays).toBe(1);
      const blockedCleanup = new Proxy(env.CLICKS_ARCHIVE, {
        get(target, prop) {
          if (prop === "delete") return async () => { throw new Error("transient delete failure"); };
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      expect((await archiveWaeDaysToR2({ ...storage, CLICKS_ARCHIVE: blockedCleanup },
        { now: now + 86_400_001 })).archivedDays).toBe(1);
      expect(await env.CLICKS_ARCHIVE.head(first!.rollup_key)).toBeTruthy();
      // More than one full run of expired copies with the same timestamp.
      await env.DB.batch(Array.from({ length: 30 }, (_, i) =>
        env.DB.prepare("INSERT INTO wae_generation_cleanup VALUES (?, '[]', ?)").bind("expired/" + i, now)));
      await archiveWaeDaysToR2(storage, { now: now + 86_400_001 });
      expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM wae_generation_cleanup WHERE expires_at <= ?")
        .bind(now + 86_400_001).first("n")).toBe(0);
      expect(await env.CLICKS_ARCHIVE.head(first!.rollup_key)).toBeTruthy();
      await archiveWaeDaysToR2(storage, { now: now + 86_400_001 + 3_600_000 });
      expect(await env.CLICKS_ARCHIVE.head(first!.rollup_key)).toBeNull();
      expect((await lookupArchivedLegacyClickById(storage, clickId))?.cost_cents).toBe(99);
    } finally {
      probe.mockRestore();
    }
  });

  it("merges retained samples before pagination and counts same-time archived clicks once", async () => {
    const seeded = await seedOwnerAndCampaign("samples");
    const storage: Env = { ...env, APP_URL: "https://capve.app", CLICK_STORAGE_MODE: "d1" };
    const now = Date.now();
    const at = utcDayStartMs(utcDayString(now - 100 * 86_400_000)) + 1000;
    const insert = env.DB.prepare("INSERT INTO clicks (id, program_id, affiliate_id, user_agent, created_at) VALUES (?, ?, ?, ?, ?)");
    await env.DB.batch([
      insert.bind("clk_actual", seeded.programId, seeded.affId, "real", at),
      ...Array.from({ length: 40 }, (_, i) => insert.bind("clk_sample_" + i, seeded.programId, seeded.affId, "Capve Funnel Test", at + i)),
    ]);
    expect((await archiveD1ClicksToR2(storage, { now })).archivedClicks).toBe(1);
    const filters = { from: at, to: at + 100 };
    const report = await getGroupedReport(env.DB, seeded.userId, "date", {
      campaign_id: seeded.programId, storage_env: storage, ...filters,
    });
    expect(report[0]?.metrics.clicks).toBe(41);
    expect((await listClickLog(env.DB, seeded.programId, { ...filters, limit: 1, offset: 1 }, storage))[0]?.id).toBe("clk_sample_38");
    const csv = await exportTieredClickLogCsvPages(storage, seeded.programId, filters, { maxRows: 1 });
    expect((await csv!.next()).value[0][0]).toBe("clk_sample_39");
    await env.DB.prepare("DELETE FROM clicks WHERE user_agent = 'Capve Funnel Test'").run();
    expect((await listClickLog(env.DB, seeded.programId, filters, storage)).map(c => c.id)).toEqual(["clk_actual"]);
  });

  it("allocates legacy spend only to eligible cohorts after scoped sampling", async () => {
    const s = await seedOwnerAndCampaign("scoped");
    const storage: Env = { ...env, APP_URL: "https://capve.app", CLICK_STORAGE_MODE: "wae",
      CF_ACCOUNT_ID: "a", CF_ANALYTICS_API_TOKEN: "t", CLICKS_AE: { writeDataPoint() {} } };
    const at = Date.now();
    const a = JSON.stringify({ ex: "A" });
    const sql = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ data: [
      { event_kind: "click", blob20: a, clicks: 2, unknown_costs: 1 },
      { event_kind: "click", blob20: JSON.stringify({ ex: "B" }), clicks: 1, unknown_costs: 1 },
      { event_kind: "cost_adj", blob20: a, unknown_costs: -2 },
      { event_kind: "cost_adj", blob20: "", cost_cents: 90 },
    ] }));
    try {
      const groups = await queryWaeCostGroupsForAdjustment(storage, s.programId, at, at, []);
      expect(groups.map(g => [g.existing_cost, g.unknown_costs])).toEqual([[90, 0], [0, 1]]);
    } finally { sql.mockRestore(); }
  });

  it.each([1, 2])("preserves individual prices outside an adjustment resolving %i of two unknown clicks", async (resolved) => {
    const seeded = await seedOwnerAndCampaign("mixed-cost");
    const storage: Env = { ...env, APP_URL: "https://capve.app", CLICK_STORAGE_MODE: "wae",
      CF_ACCOUNT_ID: "a", CF_ANALYTICS_API_TOKEN: "t", CLICKS_AE: { writeDataPoint() {} } };
    const now = Date.now();
    const day = utcDayString(now - 2 * 86_400_000);
    const at = utcDayStartMs(day) + 1_800_000;
    await ensureWaeCutoverAt(env.DB, at - 1);
    await enqueueAdjustments(storage, { userId: seeded.userId, from: at, to: at }, [{
      program_id: seeded.programId, affiliate_id: seeded.affId, created_at: at, delta_cost_cents: 100,
      resolved_unknown_costs: resolved,
    }], { remaining: 200 });
    const probe = vi.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
      const sql = String(init?.body);
      if (sql.includes("GROUP BY program_id, day")) return Response.json({ data: [{ program_id: seeded.programId, day }] });
      if (sql.includes("AS hour_mid_ms")) return Response.json({ data: [{
        blob2: seeded.affId, event_kind: "click", hour_mid_ms: at, clicks: 2, unknown_costs: 2,
      }, {
        blob2: seeded.affId, blob12: "untouched", event_kind: "click", hour_mid_ms: at, clicks: 2, cost_cents: 10,
      }] });
      if (sql.includes("SELECT blob2, blob3, blob4")) return Response.json({ data: [
        ...[0, 1].map(i => ({
          blob2: seeded.affId, blob17: "clk_w_test" + i, double1: at + i, double3: 1, double9: 1,
        })),
        ...[1, 9].map((price, i) => ({
          blob2: seeded.affId, blob12: "untouched", blob17: "clk_w_unadjusted" + i,
          double1: at + (i ? 900_000 : -900_000), double3: 1, double6: price,
        })),
      ] });
      return Response.json({ data: [] });
    });
    try {
      expect((await archiveWaeDaysToR2(storage, { now })).archivedDays).toBe(1);
      const meta = await env.DB.prepare("SELECT * FROM click_archive_days WHERE program_id = ?").bind(seeded.programId).first<ArchiveDayRow>();
      const rollup = await getGzipJson<DailyClickRollup>(env.CLICKS_ARCHIVE, meta!.rollup_key);
      expect(rollup!.total.click_cost_cents).toBe(110);
      expect(rollup!.total.unknown_costs ?? 0).toBe(2 - resolved);
      const rows = await readGzipNdjson<ArchivedRawClick>(env.CLICKS_ARCHIVE, JSON.parse(meta!.raw_keys_json)[0]);
      expect(rows.map(r => r.cost_cents)).toEqual(resolved === 1 ? [100, null, 1, 9] : [50, 50, 1, 9]);
    } finally {
      probe.mockRestore();
    }
  });
});

describe("publication recovery", () => {
  it("reports committed D1 progress even if guard cleanup fails", async () => {
    const seeded = await seedOwnerAndCampaign("cleanup");
    const now = Date.now();
    await env.DB.prepare("INSERT INTO clicks (id, program_id, affiliate_id, created_at) VALUES (?, ?, ?, ?)")
      .bind(id("clk"), seeded.programId, seeded.affId, now - 100 * 86_400_000).run();
    await env.DB.prepare(`CREATE TRIGGER fail_cleanup BEFORE DELETE ON click_archive_guards
      BEGIN SELECT RAISE(ABORT, 'forced cleanup error'); END`).run();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await archiveD1ClicksToR2({ ...env, APP_URL: "https://capve.app" }, { now }))
        .toEqual({ archivedDays: 1, archivedClicks: 1 });
      expect(log).toHaveBeenCalledWith("[archive] guard cleanup failed", expect.anything());
    } finally {
      log.mockRestore();
      await env.DB.prepare("DROP TRIGGER fail_cleanup").run();
    }
  });

  it("discards a D1 snapshot if spend changes after the raw read and before publication", async () => {
    const seeded = await seedOwnerAndCampaign("archive-race");
    const now = Date.now();
    const at = now - 100 * 86_400_000;
    const day = utcDayString(at);
    const storage: Env = { ...env, APP_URL: "https://capve.app", CLICK_STORAGE_MODE: "d1" };
    await env.DB.prepare(`INSERT INTO clicks (id, program_id, affiliate_id, cost_cents, created_at)
      VALUES (?, ?, ?, 10, ?)`).bind(id("clk"), seeded.programId, seeded.affId, at).run();
    let changed = false;
    const bucket = new Proxy(env.CLICKS_ARCHIVE, {
      get(target, prop) {
        if (prop === "put") return async (...args: Parameters<R2Bucket["put"]>) => {
          if (!changed && args[0] === rollupKeyFor(seeded.programId, day)) {
            changed = true;
            const update = await applyCostUpdate(env.DB, {
              userId: seeded.userId, programId: seeded.programId, from: at, to: at, totalCents: 90,
            }, storage);
            expect(update.clicks_updated).toBe(1);
          }
          return target.put(...args);
        };
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    expect((await archiveD1ClicksToR2({ ...storage, CLICKS_ARCHIVE: bucket }, { now })).archivedDays).toBe(0);
    expect(changed).toBe(true);
    expect((await pruneArchivedD1Clicks(storage, { now })).prunedClicks).toBe(0);
    expect((await archiveD1ClicksToR2(storage, { now })).archivedDays).toBe(1);
    expect((await pruneArchivedD1Clicks(storage, { now })).prunedClicks).toBe(1);
    const raw = await readGzipNdjson<ArchivedRawClick>(env.CLICKS_ARCHIVE, rawPartKeyFor(seeded.programId, day, 0));
    expect(raw[0]?.cost_cents).toBe(90);
    const report = await getGroupedReport(env.DB, seeded.userId, "date", {
      campaign_id: seeded.programId, storage_env: storage,
    });
    expect(report[0]?.metrics.cost_cents).toBe(90);
  });

  it("recovers a partial WAE batch without replaying visible adjustments or blocking the next replacement", async () => {
    const seeded = await seedOwnerAndCampaign("partial-batch");
    const now = Date.now();
    const scope = { userId: seeded.userId, from: now - 1000, to: now };
    const accepted: string[] = [];
    let interrupt = true;
    const storage: Env = {
      ...env, APP_URL: "https://capve.app", CLICK_STORAGE_MODE: "wae", CF_ACCOUNT_ID: "a", CF_ANALYTICS_API_TOKEN: "t",
      CLICKS_AE: { writeDataPoint(point) {
        if (interrupt && accepted.length === 1) throw new Error("interrupted");
        accepted.push(String(point?.blobs?.[16]));
      } },
    };
    const probe = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      Response.json({ data: accepted.map(point_id => ({ point_id })) }));
    try {
      const points = [1, 2, 3].map(delta_cost_cents => ({
        program_id: seeded.programId, created_at: now, delta_cost_cents,
      }));
      await expect(enqueueAdjustments(storage, scope, points, { remaining: 200 })).rejects.toThrow("interrupted");
      const batch = await env.DB.prepare("SELECT id, sent_at, payload FROM wae_cost_batches WHERE account_id = ?")
        .bind(seeded.userId).first<{ id: string; sent_at: number | null; payload: string }>();
      expect(batch?.sent_at).toBeNull();
      expect(JSON.parse(batch!.payload)).toEqual([{ ...points[0], accepted: true }, ...points.slice(1)]);
      interrupt = false;
      await resumeCostBatches(storage, { remaining: 200 });
      expect(accepted).toHaveLength(1);
      // Simulate an abrupt exit before the catch block could save the prefix.
      await env.DB.prepare("UPDATE wae_cost_batches SET attempted_at = 0, payload = ? WHERE id = ?")
        .bind(JSON.stringify(points), batch!.id).run();
      const budget = { remaining: 2 };
      await resumeCostBatches(storage, budget);
      expect(budget.remaining).toBe(0);
      expect(accepted).toEqual([0, 1, 2].map(i => `${batch!.id}:${i}`));
      await expect(serializeCostUpdate(storage, scope, async () => "ready")).resolves.toBe("ready");
    } finally {
      probe.mockRestore();
    }
  });
});

describe("bounded archive log pagination", () => {
  it("merges interleaved parts across a window boundary for deep offsets and capped CSV exports", async () => {
    const seeded = await seedOwnerAndCampaign("log-parts");
    const storage: Env = { ...env, APP_URL: "https://capve.app" };
    const day = "2026-01-05";
    const start = utcDayStartMs(day);
    const keys = [0, 1, 2].map(i => rawPartKeyFor(seeded.programId, day, i));
    const clickId = (n: number) => `clk_${String(n).padStart(5, "0")}`;
    for (const [i, key] of keys.entries()) {
      // The newest and oldest rows are outside the requested interval.
      const lines = Array.from({ length: 1500 }, (_, j) => JSON.stringify({
        id: clickId(j * 3 + i), program_id: seeded.programId, affiliate_id: seeded.affId,
        created_at: start + (j === 0 ? 0 : j === 1499 ? 2 : 1),
      }));
      await putGzipNdjson(env.CLICKS_ARCHIVE, key, i === 1 ? lines.reverse() : lines);
    }
    await env.DB.prepare(
      `INSERT INTO click_archive_days
       (program_id, day, source, clicks_count, real_clicks_count, rollup_key, raw_keys_json, archived_at, pruned_at)
       VALUES (?, ?, 'd1', 4500, 4500, ?, ?, ?, ?)`,
    ).bind(seeded.programId, day, rollupKeyFor(seeded.programId, day), JSON.stringify(keys), start, start).run();
    const filters = { from: start + 1, to: start + 1 };
    const expected = Array.from({ length: 4494 }, (_, i) => clickId(4496 - i));
    const log = await listClickLog(env.DB, seeded.programId, { ...filters, offset: 4093, limit: 10 }, storage);
    expect(log.map(row => row.id)).toEqual(expected.slice(4093, 4103));
    for (const maxRows of [5, 4111, 5000]) {
      const csv = await exportTieredClickLogCsvPages(storage, seeded.programId, filters, { pageSize: 97, maxRows });
      const ids = [];
      for await (const page of csv!) {
        expect(page.length).toBeLessThanOrEqual(97);
        ids.push(...page.map(row => row[0]));
      }
      expect(ids).toEqual(expected.slice(0, maxRows));
    }
  });
});

describe("bounded archive cost allocation", () => {
  it("retains part summaries and allocates extra cents by time and ID across interleaved parts", async () => {
    const seeded = await seedOwnerAndCampaign("cost-parts");
    const storage: Env = { ...env, APP_URL: "https://capve.app" };
    const day = "2026-01-03";
    const start = utcDayStartMs(day);
    const keys = [0, 1, 2].map(i => rawPartKeyFor(seeded.programId, day, i));
    const data = [
      [["e", 900], ["a", 1], ["z", 2000]],
      [["d", 900], ["b", 900], ["f", 1000]],
      [["c", 900], ["g", 1010]],
    ] as const;
    for (const [i, rows] of data.entries()) {
      await putGzipNdjson(env.CLICKS_ARCHIVE, keys[i]!, rows.map(([id, offset]) => JSON.stringify({
        id, program_id: seeded.programId, affiliate_id: seeded.affId, is_bot: false,
        created_at: start + offset, country: id === "z" ? "CA" : "US", cost_cents: 50,
      })));
    }
    const row: ArchiveDayRow = {
      program_id: seeded.programId, day, source: "d1", clicks_count: 8, real_clicks_count: 8,
      rollup_key: rollupKeyFor(seeded.programId, day), raw_keys_json: JSON.stringify(keys),
      archived_at: start, pruned_at: start,
    };
    const plan = await loadArchivedR2CostMatches(storage, [row], start, start + 3000, [{ dim: "country", value: "US" }]);
    expect(plan.totalMatched).toBe(7);
    expect(plan.days[0]?.parts.map(p => p.count)).toEqual([2, 3, 2]);
    for (const part of plan.days[0]!.parts) expect(part).not.toHaveProperty("clicks");
    expect(plan.days[0]).not.toHaveProperty("matches");
    await applyArchivedR2CostUpdate(storage, plan.days, 73);
    const costs = new Map<string, number | null>();
    for (const key of keys) {
      for (const click of await readGzipNdjson<ArchivedRawClick>(env.CLICKS_ARCHIVE, key)) {
        costs.set(click.id, click.cost_cents ?? null);
      }
    }
    expect(Object.fromEntries(costs)).toEqual({ a: 11, b: 11, c: 11, d: 10, e: 10, f: 10, g: 10, z: 50 });
  });

  it.each(["normal", "outage", "interrupted"])("rebuilds the daily rollup when a spend job loses ownership between raw parts (%s)", async mode => {
    const outage = mode === "outage";
    const s = await seedOwnerAndCampaign("cost-superseded");
    const storage: Env = { ...env, APP_URL: "https://capve.app" };
    const day = "2026-01-05";
    const start = utcDayStartMs(day);
    const keys = [0, 1].map(i => rawPartKeyFor(s.programId, day, i));
    const rollup = rollupKeyFor(s.programId, day);
    for (const [i, key] of keys.entries()) {
      await putGzipNdjson(env.CLICKS_ARCHIVE, key, [JSON.stringify({
        id: "clk_" + i, program_id: s.programId, affiliate_id: s.affId, created_at: start,
        is_bot: false, cost_cents: 5,
      })]);
    }
    const plan = await loadArchivedR2CostMatches(storage, [{
      program_id: s.programId, day, source: "d1", clicks_count: 2, real_clicks_count: 2,
      rollup_key: rollup, raw_keys_json: JSON.stringify(keys), archived_at: start, pruned_at: start,
    }], start, start, []);
    await applyArchivedR2CostUpdate(storage, plan.days, 10);
    await env.DB.prepare(`INSERT INTO click_archive_days
      (program_id, day, source, clicks_count, real_clicks_count, rollup_key, raw_keys_json, archived_at, pruned_at)
      VALUES (?, ?, 'd1', 2, 2, ?, ?, ?, ?)`).bind(s.programId, day, rollup, JSON.stringify(keys), start, start).run();
    const bucket = new Proxy(env.CLICKS_ARCHIVE, { get(target, prop) {
      if (prop === "put") return async (...args: Parameters<R2Bucket["put"]>) => {
        if (outage && args[0] === rollup) throw new Error("R2 outage");
        if (mode === "interrupted" && args[0] === rollup && !recovered) {
          // Run recovery before this request can return or execute any cleanup.
          const now = Date.now();
          await env.DB.prepare("INSERT INTO click_rollup_repairs (rollup_key, token, retry_at) VALUES (?, 'other', ?)")
            .bind(rollup, otherRetry).run();
          await runClickArchiveCron(storage, now + 10 * 60_000);
          expect((await getGzipJson<DailyClickRollup>(target, rollup))?.total.click_cost_cents).toBe(10);
          await runClickArchiveCron(storage, now + 18 * 60_000);
          recovered = (await getGzipJson<DailyClickRollup>(target, rollup))?.total.click_cost_cents === 105;
        }
        return target.put(...args);
      };
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    } });
    const otherRetry = Date.now() + 30 * 60_000;
    let recovered = false;
    let checks = 0;
    await expect(applyArchivedR2CostUpdate({ ...storage, CLICKS_ARCHIVE: bucket }, plan.days, 200, undefined, async () => {
      if (++checks === 2) throw new Error("Superseded");
    })).rejects.toThrow(outage ? "R2 outage" : "Superseded");
    if (mode === "interrupted") {
      expect(recovered).toBe(true);
      const pending = await env.DB.prepare("SELECT token, retry_at FROM click_rollup_repairs").all();
      expect(pending.results).toEqual([{ token: "other", retry_at: otherRetry }]);
      await runClickArchiveCron(storage, otherRetry);
    }
    if (outage) {
      expect((await getGzipJson<DailyClickRollup>(env.CLICKS_ARCHIVE, rollup))?.total.click_cost_cents).toBe(10);
      await runClickArchiveCron(storage, Date.now() + 600_000);
    }
    const costs = [];
    for (const key of keys) {
      costs.push((await readGzipNdjson<ArchivedRawClick>(env.CLICKS_ARCHIVE, key))[0]!.cost_cents);
    }
    expect(costs).toEqual([100, 5]);
    expect(await env.DB.prepare("SELECT * FROM click_rollup_repairs").first()).toBeNull();
    expect((await getGzipJson<DailyClickRollup>(env.CLICKS_ARCHIVE, rollup))?.total.click_cost_cents).toBe(105);
  });

  it("synchronizes partially pruned D1 costs in sets and publishes the same total in R2", async () => {
    const s = await seedOwnerAndCampaign("cost-sync-sets");
    const day = "2026-01-05";
    const start = utcDayStartMs(day);
    const key = rawPartKeyFor(s.programId, day, 0);
    const rollup = rollupKeyFor(s.programId, day);
    const ids = Array.from({ length: 1101 }, (_, i) => "clk_" + String(i).padStart(4, "0"));
    await putGzipNdjson(env.CLICKS_ARCHIVE, key, ids.map(id => JSON.stringify({
      id, program_id: s.programId, affiliate_id: s.affId, created_at: start, is_bot: false, cost_cents: 0,
    })));
    await env.DB.prepare(`INSERT INTO clicks (id, program_id, affiliate_id, created_at, cost_cents)
      SELECT value, ?, ?, ?, 0 FROM json_each(?)`).bind(s.programId, s.affId, start, JSON.stringify(ids.slice(1))).run();
    let statements = 0;
    let updateSql = "";
    const db = new Proxy(env.DB, { get(target, prop) {
      if (prop === "prepare") return (sql: string) => {
        if (sql.includes("UPDATE clicks SET cost_cents")) updateSql = sql;
        return target.prepare(sql);
      };
      if (prop === "batch") return (batch: D1PreparedStatement[]) => {
        statements += batch.length;
        if (statements > 1000) throw new Error("D1 query budget exceeded");
        return target.batch(batch);
      };
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    } });
    const storage: Env = { ...env, DB: db, APP_URL: "https://capve.app" };
    const plan = await loadArchivedR2CostMatches(storage, [{
      program_id: s.programId, day, source: "d1", clicks_count: ids.length, real_clicks_count: ids.length,
      rollup_key: rollup, raw_keys_json: JSON.stringify([key]), archived_at: start, pruned_at: null,
    }], start, start, []);
    await applyArchivedR2CostUpdate(storage, plan.days, 1601);
    expect(statements).toBeLessThanOrEqual(2);
    const queryPlan = await env.DB.prepare("EXPLAIN QUERY PLAN " + updateSql)
      .bind(1, JSON.stringify(ids), s.programId).all<{ detail: string }>();
    expect(queryPlan.results.some(r => r.detail.includes("SEARCH clicks") && r.detail.includes("(id=?)"))).toBe(true);
    // The first click was already pruned and gets two cents only in R2.
    expect(await env.DB.prepare("SELECT COUNT(*) AS n, SUM(cost_cents) AS total FROM clicks").first())
      .toEqual({ n: 1100, total: 1599 });
    const raw = await readGzipNdjson<ArchivedRawClick>(env.CLICKS_ARCHIVE, key);
    expect(raw.reduce((sum, row) => sum + row.cost_cents!, 0)).toBe(1601);
    expect((await getGzipJson<DailyClickRollup>(env.CLICKS_ARCHIVE, rollup))?.total.click_cost_cents).toBe(1601);
  });

  it("finds the remainder boundary across more than one part of same-millisecond clicks", async () => {
    const seeded = await seedOwnerAndCampaign("cost-many");
    const storage: Env = { ...env, APP_URL: "https://capve.app" };
    const day = "2026-01-04";
    const start = utcDayStartMs(day);
    const keys = [0, 1].map(i => rawPartKeyFor(seeded.programId, day, i));
    for (const [i, key] of keys.entries()) {
      // Interleave even/odd IDs so neither part alone determines the boundary.
      const lines = Array.from({ length: 12_510 }, (_, j) => JSON.stringify({
        id: String(2 * j + i).padStart(5, "0"), program_id: seeded.programId,
        affiliate_id: seeded.affId, created_at: start, is_bot: false, cost_cents: null,
      }));
      await putGzipNdjson(env.CLICKS_ARCHIVE, key, lines);
    }
    const plan = await loadArchivedR2CostMatches(storage, [{
      program_id: seeded.programId, day, source: "d1", clicks_count: 25020, real_clicks_count: 25020,
      rollup_key: rollupKeyFor(seeded.programId, day), raw_keys_json: JSON.stringify(keys),
      archived_at: start, pruned_at: start,
    }], start, start, []);
    expect(plan.totalMatched).toBe(25_020);
    await applyArchivedR2CostUpdate(storage, plan.days, 25_020 + 13_001);
    for (const key of keys) {
      const clicks = await readGzipNdjson<ArchivedRawClick>(env.CLICKS_ARCHIVE, key);
      expect(clicks.every(click => click.cost_cents === (Number(click.id) < 13_001 ? 2 : 1))).toBe(true);
    }
  });
});

describe("history outside D1", () => {
  it("keeps archived references and counts a partition once before and after pruning", async () => {
    const s = await seedOwnerAndCampaign("references");
    const now = Date.now();
    const at = now - 120 * 86_400_000;
    const storage: Env = { ...env, APP_URL: "https://capve.app", CLICK_STORAGE_MODE: "d1" };
    await env.DB.prepare("DELETE FROM paths WHERE id = ?").bind(s.pathId).run();
    await env.DB.prepare(`INSERT INTO campaign_creatives
      (id, program_id, name, destination_url, status, created_at, updated_at)
      VALUES ('cr_old', ?, 'Archived', 'https://merchant.example.com', 'active', ?, ?)`)
      .bind(s.programId, at, at).run();
    await env.DB.prepare(`INSERT INTO clicks (id, program_id, affiliate_id, offer_id, lander_id, creative_id, created_at)
      VALUES (?, ?, ?, ?, ?, 'cr_old', ?)`).bind(id("clk"), s.programId, s.affId, s.offerId, s.landerId, at).run();
    await runClickArchiveCron(storage, now);
    expect((await getPlatformOverview(env.DB, storage)).clicks).toBe(1);
    expect((await runClickArchiveCron(storage, now + 61_000)).prunedD1Clicks).toBe(1);
    expect((await getPlatformOverview(env.DB, storage)).clicks).toBe(1);
    expect(await creativeHasClicks(env.DB, s.programId, "cr_old", storage)).toBe(true);
    expect((await listCampaignCreatives(env.DB, s.programId, storage)).clicks.get("cr_old")).toBe(1);
    for (const kind of ["offer", "lander"] as const) {
      expect(await deleteEntity(env.DB, kind, kind === "offer" ? s.offerId : s.landerId, s.userId, storage))
        .toMatchObject({ ok: false, status: 409, error: expect.stringContaining("archived clicks") });
    }
  });

  it("uses numeric ASN groups and counts live campaign clicks without D1 mirrors", async () => {
    const s = await seedOwnerAndCampaign("live_asn");
    const now = Date.now();
    await ensureWaeCutoverAt(env.DB, now - 60_000);
    const storage: Env = { ...env, APP_URL: "https://capve.app", CLICK_STORAGE_MODE: "wae",
      CF_ACCOUNT_ID: "a", CF_ANALYTICS_API_TOKEN: "t", CLICKS_AE: { writeDataPoint() {} } };
    const sql = vi.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
      const query = String(init?.body);
      if (query.includes("GROUP BY program_id")) return Response.json({ data: [
        { program_id: s.programId, clicks: 3 }, { program_id: "d1:" + s.programId, clicks: 2 },
      ] });
      expect(query).toContain("double7 AS k0");
      return Response.json({ data: [{ k0: 64512, clicks: 2 }, { k0: 0, clicks: 1 }] });
    });
    try {
      const groups = await queryWaeGroupedClicks(storage, s.programId, "asn", now - 60_000, now, 0);
      expect(groups.get("64512")?.clicks).toBe(2);
      expect(groups.get(null)?.clicks).toBe(1);
      expect((await getPlatformOverview(env.DB, storage)).clicks).toBe(3);
    } finally {
      sql.mockRestore();
    }
  });
});

describe("bounded archive progress", () => {
  it("resumes tied D1 cursors, invalidates changed snapshots and skips a failing day", async () => {
    const s = await seedOwnerAndCampaign("progress");
    const now = Date.now();
    const at = now - 120 * 86_400_000;
    const storage: Env = { ...env, APP_URL: "https://capve.app" };
    for (let i = 0; i < 5; i++) {
      await env.DB.prepare("INSERT INTO clicks (id, program_id, affiliate_id, cost_cents, created_at) VALUES (?, ?, ?, 1, ?)")
        .bind("clk_progress_" + i, s.programId, s.affId, at).run();
    }
    const run = () => archiveD1ClicksToR2(storage, { now, maxPagesPerRun: 1, pageSize: 2 });
    expect((await run()).archivedDays).toBe(0);
    await env.DB.prepare("UPDATE clicks SET cost_cents = 10 WHERE id = 'clk_progress_0'").run();
    expect((await run()).archivedDays).toBe(0);
    expect((await run()).archivedDays).toBe(0);
    expect((await pruneArchivedD1Clicks(storage, { now })).prunedClicks).toBe(0);
    expect(await run()).toEqual({ archivedDays: 1, archivedClicks: 5 });
    const rollup = await getGzipJson<DailyClickRollup>(env.CLICKS_ARCHIVE, rollupKeyFor(s.programId, utcDayString(at)));
    expect(rollup?.total.click_cost_cents).toBe(14);
    const failedDay = utcDayString(at - 2 * 86_400_000);
    for (const i of [1, 2]) {
      await env.DB.prepare("INSERT INTO clicks (id, program_id, affiliate_id, created_at) VALUES (?, ?, ?, ?)")
        .bind(id("clk"), s.programId, s.affId, at - i * 86_400_000).run();
    }
    const bucket = new Proxy(env.CLICKS_ARCHIVE, {
      get(target, prop) {
        if (prop === "put") return async (...args: Parameters<R2Bucket["put"]>) => {
          if (args[0].includes(failedDay)) throw new Error("broken partition");
          return target.put(...args);
        };
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const failed = await archiveD1ClicksToR2({ ...storage, CLICKS_ARCHIVE: bucket }, { now });
    expect(failed.archivedDays).toBe(1);
    expect((await archiveD1ClicksToR2(storage, { now })).archivedDays).toBe(1);
  });

  it("rotates failed WAE slots and preserves unmatched LP weights without adding click log rows", async () => {
    const s = await seedOwnerAndCampaign("lp-only");
    const now = Date.now();
    const day = utcDayString(now - 2 * 86_400_000);
    const at = utcDayStartMs(day) + 5000;
    const older = utcDayString(at - 86_400_000);
    await ensureWaeCutoverAt(env.DB, at - 86_400_000);
    const storage: Env = { ...env, APP_URL: "https://capve.app", CLICK_STORAGE_MODE: "wae",
      CF_ACCOUNT_ID: "a", CF_ANALYTICS_API_TOKEN: "t", CLICKS_AE: { writeDataPoint() {} } };
    const probe = vi.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
      const sql = String(init?.body);
      if (sql.includes("GROUP BY program_id, day")) return Response.json({ data: [older, day].map(day => ({ program_id: s.programId, day })) });
      if (sql.includes(String(at - 86_400_000))) return new Response(null, { status: 422 });
      if (sql.includes("blob1 = 'lp'")) return Response.json({ data: Array.from({ length: 5 }, (_, i) => ({
        click_id: "clk_w_lp" + i, lp_at: at, lp_weight: 10, blob8: "FR", blob20: '{"ip":"192.0.2.1"}',
      })) });
      if (sql.includes("SELECT blob2, blob3, blob4")) return Response.json({ data: [{
        blob17: "clk_w_lp0", blob8: "FR", double1: at, sample_interval: 10, blob20: '{"ip":"192.0.2.1"}',
      }] });
      return Response.json({ data: [] });
    });
    try {
      const run = () => archiveWaeDaysToR2(storage, { now, maxPairsPerRun: 1 });
      expect((await run()).failedDays).toBe(1);
      expect((await run()).archivedDays).toBe(1);
      const row = await env.DB.prepare("SELECT * FROM click_archive_days WHERE program_id = ?").bind(s.programId).first<ArchiveDayRow>();
      expect(row!.clicks_count).toBe(10);
      for (const [dim, key] of [["country", "FR"], ["ip", "192.0.2.1"]] as const) {
        const groups = await queryR2ArchivedGroupedClicks(storage, [row!], dim, undefined, undefined, 0);
        expect(groups.get(key)).toMatchObject({ clicks: 10, lp_clicks: 50 });
      }
      expect(await readGzipNdjson(env.CLICKS_ARCHIVE, JSON.parse(row!.raw_keys_json)[0])).toHaveLength(1);
    } finally {
      probe.mockRestore();
    }
  });
});

describe("spend attribution and deferred imports", () => {
  it("preserves distinct IPs and agents through queued writes, replacements and raw R2 reports", async () => {
    const s = await seedOwnerAndCampaign("attribution");
    const now = Date.now();
    const day = utcDayString(now - 2 * 86_400_000);
    const at = utcDayStartMs(day) + 1_800_000;
    await ensureWaeCutoverAt(env.DB, at - 1);
    const written: { k0: string; click_cost_cents: number }[] = [];
    const storage: Env = { ...env, APP_URL: "https://capve.app", CLICK_STORAGE_MODE: "wae",
      CF_ACCOUNT_ID: "a", CF_ANALYTICS_API_TOKEN: "t", CLICKS_AE: { writeDataPoint(p) {
        written.push({ k0: String(p!.blobs![19]), click_cost_cents: p!.doubles![5]! });
      } } };
    const meta = [{ ip: "192.0.2.1", ua: "A" }, { ip: "192.0.2.1", ua: "B" }, { ip: "198.51.100.2", ua: "A" }];
    const sql = vi.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
      const q = String(init?.body);
      if (q.includes("GROUP BY program_id, day")) return Response.json({ data: [{ program_id: s.programId, day }] });
      if (q.includes("AS hour_mid_ms")) {
        expect(q).toContain("blob20, event_kind");
        return Response.json({ data: meta.map((m, i) => ({
          hour_mid_ms: at, event_kind: "click", blob2: s.affId, blob20: JSON.stringify(m),
          in_range_clicks: 1, in_range_cost_cents: i * 10, min_click_ms: at,
        })) });
      }
      if (q.includes("blob20 AS k0")) return Response.json({ data: [
        ...meta.map((m, i) => ({ k0: JSON.stringify(m), clicks: 1, click_cost_cents: i * 10 })), ...written,
      ] });
      if (q.includes("SELECT blob2, blob3, blob4")) return Response.json({ data: meta.map((m, i) => ({
        blob17: "clk_w_attr" + i, blob2: s.affId, blob20: JSON.stringify(m), double1: at, double3: 1, double6: i * 10,
      })) });
      return Response.json({ data: [] });
    });
    try {
      const input = { userId: s.userId, programId: s.programId, from: at, to: at + 1, totalCents: 300 };
      await applyCostUpdate(env.DB, input, storage, { remaining: 0 });
      expect(written).toHaveLength(0);
      await resumeCostBatches(storage, { remaining: 200 });
      await applyCostUpdate(env.DB, input, storage);
      expect(written.map(w => w.click_cost_cents)).toEqual([100, 90, 80]);
      expect((await archiveWaeDaysToR2(storage, { now })).archivedDays).toBe(1);
      const row = await env.DB.prepare("SELECT * FROM click_archive_days WHERE program_id = ?").bind(s.programId).first<ArchiveDayRow>();
      await applyCostUpdate(env.DB, input, storage);
      expect((await archiveWaeDaysToR2(storage, { now })).archivedDays).toBe(0);
      for (const [dim, key] of [["ip", "192.0.2.1"], ["ip_range", "192.0.2.xxx"], ["user_agent", "A"]] as const) {
        const live = await queryWaeGroupedClicks(storage, s.programId, dim, at, at + 1, 0);
        const archived = await queryR2ArchivedGroupedClicks(storage, [row!], dim, undefined, undefined, 0);
        expect(live.get(key)?.click_cost_cents).toBe(200);
        expect(archived.get(key)?.click_cost_cents).toBe(200);
        expect(live.has(null)).toBe(false);
      }
    } finally { sql.mockRestore(); }
  });

  it("dispatches additional invocations to publish high-cardinality spend", async () => {
    const s = await seedOwnerAndCampaign("fanout");
    const at = Date.now();
    let signals = 0;
    let emitted = 0;
    const storage: Env = { ...env, APP_URL: "https://capve.app", CLICK_STORAGE_MODE: "wae",
      CF_ACCOUNT_ID: "a", CF_ANALYTICS_API_TOKEN: "t", CLICKS_AE: { writeDataPoint() { emitted++; } },
      COST_WORK: { async sendBatch(messages: unknown[]) { signals += messages.length; } } as unknown as Queue<"drain"> };
    await enqueueAdjustments(storage, { userId: s.userId, origin: "api", from: at, to: at },
      Array.from({ length: 2000 }, (_, i) => ({
        program_id: s.programId, created_at: at, ip: "192.0.2.1", user_agent: "agent" + i, delta_cost_cents: 1,
      })), { remaining: 200 });
    expect(emitted).toBe(200);
    expect(signals).toBe(9);
    for (let i = 0; i < 9; i++) {
      await runCostWork(storage);
      expect(emitted).toBe(200 * (i + 2));
    }
    await runCostWork(storage);
    expect(emitted).toBe(2000);
  });

  it.each(["d1", "hybrid"] as const)("keeps importing independent %s zones and retries only conflicts", async mode => {
    const s = await seedOwnerAndCampaign("busy-source");
    const day = utcDayString(Date.now() - 86_400_000);
    const at = utcDayStartMs(day) + 1000;
    const storage: Env = { ...env, AUTH_SECRET, APP_URL: "https://capve.app", CLICK_STORAGE_MODE: mode };
    const settings = { traffic_source_id: s.sourceId, user_id: s.userId, template: null,
      tokens: JSON.stringify([{ kind: "zone", slot: "sub1" }]), api_provider: "adcash",
      api_key_sealed: await sealSecret("test", AUTH_SECRET), status_api_key_sealed: null,
      last_sync_at: null, last_sync_error: null, updated_at: at };
    const zones = ["1", "2", "3"];
    for (const zone of zones) {
      await env.DB.prepare("INSERT INTO clicks(id, program_id, affiliate_id, created_at, sub1, cost_cents) VALUES (?, ?, ?, ?, ?, 0)")
        .bind("zone" + zone, s.programId, s.affId, at, zone).run();
      if (zone !== "3") await env.DB.prepare(`INSERT INTO click_archive_guards
        (token, account_id, program_id, from_ms, to_ms, kind, filters, expires_at)
        VALUES (?, ?, ?, ?, ?, 'cost', ?, ?)`)
        .bind("edit" + zone, s.userId, s.programId, at, at,
          JSON.stringify([{ dim: "sub1", value: zone }]), Date.now() + 60_000).run();
    }
    // The first edit finishes while zone 3 imports. Zone 2 remains busy.
    await env.DB.prepare(`CREATE TRIGGER release_zone_one AFTER INSERT ON cost_updates
      BEGIN DELETE FROM click_archive_guards WHERE token = 'edit1'; END`).run();
    const provider = vi.spyOn(COST_PROVIDERS.adcash!, "fetchSpend").mockResolvedValue(
      zones.map(zone => ({ date: day, zone_id: zone, spend_cents: Number(zone) * 100 })));
    const fx = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 503 }));
    try {
      await expect(syncSourceCost(storage, settings, { days: [day] })).rejects.toMatchObject({ status: 409 });
      expect((await env.DB.prepare("SELECT cost_cents FROM clicks WHERE program_id = ? ORDER BY sub1")
        .bind(s.programId).all()).results).toEqual([{ cost_cents: 100 }, { cost_cents: 0 }, { cost_cents: 300 }]);
      expect(await env.DB.prepare("SELECT COUNT(*) FROM cost_updates WHERE user_id = ?").bind(s.userId).first("COUNT(*)")).toBe(2);
    } finally {
      provider.mockRestore();
      fx.mockRestore();
      await env.DB.prepare("DROP TRIGGER release_zone_one").run();
    }
  });

  it.each(["d1", "hybrid", "wae"] as const)("preserves broad-before-specific %s spend order after a conflict", async mode => {
    const s = await seedOwnerAndCampaign("order");
    const day = utcDayString(Date.now() - 86_400_000);
    const at = utcDayStartMs(day) + 1000;
    const settings = { traffic_source_id: s.sourceId, user_id: s.userId, template: null,
      tokens: JSON.stringify([{ kind: "campaign", slot: "sub1" }]), api_provider: "adcash",
      api_key_sealed: await sealSecret("test", AUTH_SECRET), status_api_key_sealed: null,
      last_sync_at: null, last_sync_error: null, updated_at: at };
    const campaigns = ["1", "2", "3", "4", "5", "6"];
    for (const campaign of campaigns) {
      await env.DB.prepare("INSERT INTO clicks(id, program_id, affiliate_id, created_at, sub1, cost_cents) VALUES (?, ?, ?, ?, ?, 0)")
        .bind("camp" + campaign, s.programId, s.affId, at, campaign).run();
    }
    await env.DB.prepare(`INSERT INTO click_archive_guards
      (token, account_id, program_id, from_ms, to_ms, kind, filters, expires_at)
      VALUES ('manual', ?, ?, ?, ?, 'cost', ?, ?)`)
      .bind(s.userId, s.programId, at, at, JSON.stringify([{ dim: "sub1", value: "2" }]), Date.now() + 60_000).run();
    let released = false;
    const db = new Proxy(env.DB, { get(target, prop) {
      if (prop === "batch") return async (statements: D1PreparedStatement[]) => {
        const result = await target.batch(statements);
        // Release the manual edit immediately after the broad group loses its guard.
        if (!released && statements.length === 2 && result[0]?.meta.changes === 0 && result[1]?.meta.changes === 0 &&
          await target.prepare("SELECT 1 FROM click_archive_guards WHERE token = 'manual'").first()) {
          released = true;
          await target.prepare("DELETE FROM click_archive_guards WHERE token = 'manual'").run();
        }
        return result;
      };
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    } });
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const deliveries: number[] = [];
    const storage: Env = { ...env, DB: db, AUTH_SECRET, APP_URL: "https://capve.app", CLICK_STORAGE_MODE: mode,
      COST_WORK: { async sendBatch(messages: unknown[], options: { delaySeconds: number }) {
        for (const _ of messages) deliveries.push(Date.now() + options.delaySeconds * 1000);
      } } as unknown as Queue<"drain">,
      CF_ACCOUNT_ID: "a", CF_ANALYTICS_API_TOKEN: "t", CLICKS_AE: { writeDataPoint() {} } };
    const provider = vi.spyOn(COST_PROVIDERS.adcash!, "fetchSpend").mockResolvedValue([
      { date: day, spend_cents: 30 },
      ...campaigns.map(campaign_id => ({ date: day, campaign_id, spend_cents: Number(campaign_id) * 100 })),
    ]);
    const fx = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ data: [] }));
    try {
      const result = await syncSourceCost(storage, settings, { days: [day] });
      if (mode === "wae") {
        expect(result.queued_groups).toBe(7);
        // Consume only actual queue signals. The first broad job fails and the
        // second initial delivery finds all its successors blocked.
        const start = Date.now();
        let runs = 0;
        while (deliveries.length && runs++ < 10) {
          deliveries.sort((a, b) => a - b);
          clock.mockReturnValue(deliveries.shift()!);
          await runCostWork(storage);
        }
        expect(deliveries).toHaveLength(0);
        expect(Date.now() - start).toBeGreaterThanOrEqual(60_000);
        expect(Date.now() - start).toBeLessThan(120_000);
        expect(await env.DB.prepare("SELECT COUNT(*) FROM source_cost_jobs").first("COUNT(*)")).toBe(0);
      } else {
        expect(result.updates).toBe(7);
      }
      expect(released).toBe(true);
      expect((await env.DB.prepare("SELECT cost_cents FROM clicks WHERE program_id = ? ORDER BY sub1")
        .bind(s.programId).all()).results).toEqual(campaigns.map(c => ({ cost_cents: Number(c) * 100 })));
    } finally { clock.mockRestore(); provider.mockRestore(); fx.mockRestore(); }
  });

  it("retires failed jobs on an empty resync without hiding the source warning", async () => {
    const s = await seedOwnerAndCampaign("retire");
    const day = utcDayString(Date.now() - 86_400_000);
    const storage: Env = { ...env, AUTH_SECRET, APP_URL: "https://capve.app", CLICK_STORAGE_MODE: "wae",
      CF_ACCOUNT_ID: "a", CF_ANALYTICS_API_TOKEN: "t", CLICKS_AE: { writeDataPoint() {} } };
    await env.DB.prepare(`INSERT INTO traffic_source_settings
      (traffic_source_id,user_id,tokens,api_provider,api_key_sealed,last_sync_error,updated_at)
      VALUES (?, ?, '[]', 'adcash', ?, 'Unmapped campaign', ?)`)
      .bind(s.sourceId, s.userId, await sealSecret("test", AUTH_SECRET), Date.now()).run();
    const settings = (await getSourceSettingsRow(env.DB, s.sourceId))!;
    const fx = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 503 }));
    const provider = vi.spyOn(COST_PROVIDERS.adcash!, "fetchSpend")
      .mockResolvedValueOnce([{ date: day, spend_cents: 50 }]).mockResolvedValueOnce([]);
    try {
      await syncSourceCost(storage, settings, { days: [day] });
      await env.DB.prepare("INSERT INTO wae_cost_leases VALUES (?, 'manual', ?)").bind(s.userId, Date.now() + 60_000).run();
      await runCostWork(storage);
      const warning = async () => publicSettings(await getSourceSettingsRow(env.DB, s.sourceId), s.sourceId).last_sync_error;
      expect(await warning()).toContain("Unmapped campaign Spend processing delayed");
      await syncSourceCost(storage, settings, { days: [day] });
      expect(await warning()).toBe("Unmapped campaign");
      expect(await env.DB.prepare("SELECT * FROM source_cost_jobs").first()).toBeNull();
    } finally { provider.mockRestore(); fx.mockRestore(); }
  });

  it("processes two 100-zone imports with bounded D1 calls per delivery and ignores duplicate wakeups", async () => {
    const s = await seedOwnerAndCampaign("manyzones");
    const day = utcDayString(Date.now() - 86_400_000);
    const at = utcDayStartMs(day) + 1_800_000;
    await ensureWaeCutoverAt(env.DB, at - 1);
    let queries = 0;
    const db = new Proxy(env.DB, { get(target, prop) {
      const v = Reflect.get(target, prop, target);
      if (prop === "prepare") return (sql: string) => { queries++; return target.prepare(sql); };
      return typeof v === "function" ? v.bind(target) : v;
    } });
    let signals = 0;
    const sendBatch = vi.fn(async (messages: unknown[]) => { signals += messages.length; });
    const amounts = new Map<string, number>();
    const storage: Env = { ...env, DB: db, AUTH_SECRET, APP_URL: "https://capve.app", CLICK_STORAGE_MODE: "wae",
      CF_ACCOUNT_ID: "a", CF_ANALYTICS_API_TOKEN: "t", COST_WORK: { sendBatch } as unknown as Queue<"drain">,
      CLICKS_AE: { writeDataPoint(p) {
        const zone = String(p!.blobs![11]);
        amounts.set(zone, (amounts.get(zone) ?? 0) + p!.doubles![5]!);
      } } };
    const settings = { traffic_source_id: s.sourceId, user_id: s.userId, template: null,
      tokens: JSON.stringify([{ kind: "zone", slot: "sub1" }]), api_provider: "adcash",
      api_key_sealed: await sealSecret("test", AUTH_SECRET), status_api_key_sealed: null,
      last_sync_at: null, last_sync_error: null, updated_at: at };
    const provider = vi.spyOn(COST_PROVIDERS.adcash!, "fetchSpend");
    const sql = vi.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
      const q = String(init?.body);
      const zone = q.match(/blob12 = '(\d+)'/)?.[1];
      return Response.json({ data: zone ? [{ blob2: s.affId, blob12: zone, hour_mid_ms: at,
        event_kind: "click", min_click_ms: at, in_range_clicks: 1, in_range_cost_cents: 0 }] : [] });
    });
    try {
      for (const spend_cents of [50, 75]) {
        provider.mockResolvedValue(Array.from({ length: 100 }, (_, i) => ({ date: day, zone_id: String(i), spend_cents })));
        queries = 0;
        const result = await syncSourceCost(storage, settings, { days: [day] });
        expect(result.queued_groups).toBe(100);
        expect(queries).toBeLessThan(50);
        expect(signals).toBe(25);
        while (signals > 0) {
          signals--;
          queries = 0;
          await runCostWork(storage);
          expect(queries).toBeLessThan(200);
        }
        await runCostWork(storage);
        expect(amounts.size).toBe(100);
        expect([...amounts.values()]).toEqual(Array(100).fill(spend_cents));
      }
    } finally { provider.mockRestore(); sql.mockRestore(); }
  }, 30_000);

  it("returns conservative creative history when WAE is unavailable", async () => {
    const s = await seedOwnerAndCampaign("creative-outage");
    const storage: Env = { ...env, APP_URL: "https://capve.app", CLICK_STORAGE_MODE: "wae",
      CF_ACCOUNT_ID: "a", CF_ANALYTICS_API_TOKEN: "t", CLICKS_AE: { writeDataPoint() {} } };
    await env.DB.prepare(`INSERT INTO campaign_creatives
      (id, program_id, name, destination_url, status, created_at, updated_at)
      VALUES ('cr_out', ?, 'Saved', 'https://merchant.example.com', 'active', 1, 1)`).bind(s.programId).run();
    const sql = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 503 }));
    try {
      await ensureWaeCutoverAt(env.DB, Date.now() - 60_000);
      expect(await getPlatformOverview(env.DB, storage)).toMatchObject({ clicks: null, users: 1, programs: 1 });
      await env.DB.prepare("DELETE FROM paths WHERE id = ?").bind(s.pathId).run();
      for (const token of ["", "t"]) {
        expect(await deleteEntity(env.DB, "lander", s.landerId, s.userId, { ...storage, CF_ANALYTICS_API_TOKEN: token }))
          .toMatchObject({ ok: false, status: 503 });
      }
      const catalog = await listCampaignCreatives(env.DB, s.programId, storage);
      expect(catalog.unavailable.has("cr_out")).toBe(true);
      expect(catalog.clicks.get("cr_out")).toBe(1);
      expect(await creativeHasClicks(env.DB, s.programId, "cr_out", storage)).toBe(true);
    } finally { sql.mockRestore(); }
  });
});

describe("late LP delivery and archive retention", () => {
  it.each([true, false])("retries failed LP enqueue without duplicating the event (D1 row present %s)", async live => {
    const s = await seedOwnerAndCampaign("lp-retry");
    const at = Date.now() - 100 * 86_400_000;
    const day = utcDayString(at);
    const key = rawPartKeyFor(s.programId, day, 0);
    const rollup = rollupKeyFor(s.programId, day);
    const clickId = id("clk");
    const writeDataPoint = vi.fn();
    const storage: Env = { ...env, APP_URL: "https://capve.app", AUTH_SECRET, CLICKS_AE: { writeDataPoint } };
    await putGzipNdjson(env.CLICKS_ARCHIVE, key, [JSON.stringify({
      id: clickId, program_id: s.programId, affiliate_id: s.affId, offer_id: s.offerId, created_at: at,
    })]);
    await env.DB.prepare(`INSERT INTO click_archive_days
      (program_id, day, source, clicks_count, real_clicks_count, rollup_key, raw_keys_json, archived_at)
      VALUES (?, ?, 'd1', 1, 1, ?, ?, ?)`).bind(s.programId, day, rollup, JSON.stringify([key]), Date.now()).run();
    await env.DB.prepare("INSERT INTO legacy_click_parts VALUES (?, ?, ?)").bind(clickId, s.programId, key).run();
    if (live) await env.DB.prepare("INSERT INTO clicks (id, program_id, affiliate_id, offer_id, created_at) VALUES (?, ?, ?, ?, ?)")
      .bind(clickId, s.programId, s.affId, s.offerId, at).run();
    const visit = (cookie = "") => fetchWorker(new Request("https://capve.app/lp/" + clickId, { headers: { cookie } }), storage);
    await env.DB.prepare(`CREATE TRIGGER fail_enqueue BEFORE INSERT ON pending_lp_repairs
      BEGIN SELECT RAISE(ABORT, 'forced enqueue failure'); END`).run();
    const first = await visit();
    expect(first.status).toBe(302);
    expect(await env.CLICKS_ARCHIVE.head(rollup)).toBeNull();
    if (live) {
      expect(await env.DB.prepare("SELECT lp_clicked_at FROM clicks WHERE id = ?").bind(clickId).first("lp_clicked_at"))
        .not.toBeNull();
    }
    await env.DB.prepare("DROP TRIGGER fail_enqueue").run();
    const second = await visit(first.headers.get("set-cookie")?.split(";")[0]);
    expect(second.status).toBe(302);
    expect((await getGzipJson<DailyClickRollup>(env.CLICKS_ARCHIVE, rollup))?.total.lp_clicks).toBe(1);
    expect((await visit(second.headers.get("set-cookie")?.split(";")[0])).status).toBe(302);
    expect(writeDataPoint).toHaveBeenCalledTimes(live ? 1 : 0);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM pending_lp_repairs").first("n")).toBe(0);
  });

  it("keeps only the sampled-out signed LP from the start of the cutover second", async () => {
    const s = await seedOwnerAndCampaign("lp-second");
    const at = utcDayStartMs(utcDayString(Date.now())) - 2 * 86_400_000 + 1000;
    const day = utcDayString(at);
    await ensureWaeCutoverAt(env.DB, at + 900);
    const storage: Env = { ...env, APP_URL: "https://capve.app", CLICK_STORAGE_MODE: "wae",
      CF_ACCOUNT_ID: "a", CF_ANALYTICS_API_TOKEN: "t", CLICKS_AE: { writeDataPoint() {} } };
    const sql = vi.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
      const query = String(init?.body);
      if (query.includes("GROUP BY program_id, day")) {
        expect(query).toContain(`double1 >= ${at} AND`);
        return Response.json({ data: [{ program_id: s.programId, day }] });
      }
      if (query.includes("blob1 = 'lp'")) return Response.json({ data: [
        { click_id: "clk_legacy", lp_at: at, lp_weight: 1, blob2: s.affId },
        { click_id: "clk_w_signed", lp_at: at, lp_weight: 5, blob2: s.affId },
      ] });
      return Response.json({ data: [] });
    });
    try {
      expect((await archiveWaeDaysToR2(storage)).archivedDays).toBe(1);
      const row = await env.DB.prepare("SELECT rollup_key, raw_keys_json FROM click_archive_days WHERE program_id = ?")
        .bind(s.programId).first<{ rollup_key: string; raw_keys_json: string }>();
      expect((await getGzipJson<DailyClickRollup>(env.CLICKS_ARCHIVE, row!.rollup_key))?.total).toMatchObject({ clicks: 0, lp_clicks: 5 });
      const raw = await readGzipNdjson<ArchivedRawClick>(env.CLICKS_ARCHIVE, (JSON.parse(row!.raw_keys_json) as string[])[0]!, true);
      expect(raw).toHaveLength(1);
      expect(raw[0]).toMatchObject({ id: "clk_w_signed", created_at: at + 900, lp_clicked_at: at, lp_only: true });
    } finally { sql.mockRestore(); }
  });

  it("moves 50 failed generations behind another expired generation", async () => {
    const now = Date.now();
    await env.DB.batch(Array.from({ length: 51 }, (_, i) =>
      env.DB.prepare("INSERT INTO wae_generation_cleanup VALUES (?, '[]', ?)").bind("old/" + i, now - 51 + i)));
    const storage: Env = { ...env, APP_URL: "https://capve.app", CLICK_STORAGE_MODE: "wae",
      CF_ACCOUNT_ID: "a", CF_ANALYTICS_API_TOKEN: "t", CLICKS_AE: { writeDataPoint() {} } };
    const bucket = new Proxy(env.CLICKS_ARCHIVE, { get(target, prop) {
      if (prop === "delete") return async () => { throw new Error("delete failure"); };
      return Reflect.get(target, prop, target);
    } });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try { await archiveWaeDaysToR2({ ...storage, CLICKS_ARCHIVE: bucket }, { now }); }
    finally { warn.mockRestore(); }
    await archiveWaeDaysToR2(storage, { now: now + 60_000 });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM wae_generation_cleanup").first("n")).toBe(50);
    expect(await env.DB.prepare("SELECT 1 FROM wae_generation_cleanup WHERE rollup_key = 'old/50'").first()).toBeNull();
    await archiveWaeDaysToR2(storage, { now: now + 3_600_000 });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM wae_generation_cleanup").first("n")).toBe(0);
  });

  it("blocks superseded archived cost publish at manifest fence and keeps live prices unchanged", async () => {
    const s = await seedOwnerAndCampaign("fence-manifest");
    const day = "2026-01-05";
    const start = utcDayStartMs(day);
    const key = rawPartKeyFor(s.programId, day, 0);
    const rollup = rollupKeyFor(s.programId, day);
    const storage: Env = { ...env, APP_URL: "https://capve.app", CLICK_STORAGE_MODE: "wae",
      CF_ACCOUNT_ID: "a", CF_ANALYTICS_API_TOKEN: "t", CLICKS_AE: { writeDataPoint() {} } };
    await putGzipNdjson(env.CLICKS_ARCHIVE, key, [JSON.stringify({
      id: "clk_w_1", program_id: s.programId, affiliate_id: s.affId, created_at: start,
      is_bot: false, cost_cents: 10,
    })]);
    const initialRollup = { ...await getGzipJson<DailyClickRollup>(env.CLICKS_ARCHIVE, rollup) };
    await env.DB.prepare(`INSERT INTO click_archive_days
      (program_id, day, source, clicks_count, real_clicks_count, rollup_key, raw_keys_json, archived_at, pruned_at)
      VALUES (?, ?, 'wae', 1, 1, ?, ?, ?, ?)`).bind(s.programId, day, rollup, JSON.stringify([key]), start, start).run();
    const row = await env.DB.prepare("SELECT * FROM click_archive_days WHERE program_id = ? AND day = ?")
      .bind(s.programId, day).first<ArchiveDayRow>();
    const loaded = await loadArchivedR2CostMatches(storage, [row!], start, start, []);
    await applyArchivedR2CostUpdate(storage, loaded.days, 10);
    await env.DB.prepare("INSERT INTO traffic_sources (id, user_id, name, created_at) VALUES ('src_f', ?, 'S', ?)")
      .bind(s.userId, start).run();
    await env.DB.prepare("INSERT INTO source_cost_jobs (id, account_id, source_id, day, filters, cents) VALUES ('job_1', ?, 'src_f', ?, '[]', 250)")
      .bind(s.userId, day).run();
    // Simulate job retired after staging completes, right before manifest commit.
    await env.DB.prepare("INSERT INTO wae_cost_leases (account_id, token, expires_at) VALUES (?, 'lease_1', ?)")
      .bind(s.userId, Date.now() + 60_000).run();
    let retired = false;
    const bucket = new Proxy(env.CLICKS_ARCHIVE, { get(target, prop) {
      if (prop === "head") return async (k: string) => {
        if (!retired && k.includes("/cost-")) {
          retired = true;
          await env.DB.prepare("DELETE FROM source_cost_jobs WHERE id = 'job_1'").run();
        }
        return target.head(k);
      };
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    } });
    await expect(applyArchivedR2CostUpdate(
      { ...storage, CLICKS_ARCHIVE: bucket },
      loaded.days,
      250,
      undefined,
      undefined,
      () => env.DB.prepare(`INSERT INTO wae_cost_fence(stale) SELECT 1 WHERE NOT EXISTS (
        SELECT 1 FROM wae_cost_leases WHERE account_id = ? AND token = 'lease_1'
      ) OR NOT EXISTS (SELECT 1 FROM source_cost_jobs WHERE id = 'job_1')`).bind(s.userId),
    )).rejects.toThrow(/CHECK/);
    const after = await env.DB.prepare("SELECT rollup_key FROM click_archive_days WHERE program_id = ? AND day = ?")
      .bind(s.programId, day).first<string>("rollup_key");
    expect(after).toBe(rollup);
    expect((await getGzipJson<DailyClickRollup>(env.CLICKS_ARCHIVE, after!))?.total.click_cost_cents).toBe(10);
    expect(initialRollup).toBeDefined();
  });

  it("marks permanently missing or unmatchable expired archive repairs terminal and unblocks spend edits", async () => {
    const s = await seedOwnerAndCampaign("terminal-repair");
    const dayMissing = "2026-01-01";
    const dayEmpty = "2026-01-02";
    const now = utcDayStartMs(dayMissing) + 95 * 86_400_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const storage: Env = { ...env, APP_URL: "https://capve.app", CLICK_STORAGE_MODE: "wae",
      CF_ACCOUNT_ID: "a", CF_ANALYTICS_API_TOKEN: "t", CLICKS_AE: { writeDataPoint() {} } };
    try {
      await env.DB.prepare(`INSERT INTO cost_updates
        (id, user_id, program_id, traffic_source_id, from_ms, to_ms, filter_dim, filter_value, total_cents, clicks_updated, origin, created_at)
        VALUES ('cst_miss', ?, ?, NULL, ?, ?, NULL, NULL, 500, 1, 'manual', ?),
               ('cst_empty', ?, ?, NULL, ?, ?, 'sub1', 'sampled-out', 500, 1, 'manual', ?)`)
        .bind(s.userId, s.programId, utcDayStartMs(dayMissing), utcDayStartMs(dayMissing) + 1000, now - 1000,
          s.userId, s.programId, utcDayStartMs(dayEmpty), utcDayStartMs(dayEmpty) + 1000, now - 1000).run();
      await env.DB.prepare(`INSERT INTO wae_cost_archive_repairs (update_id, program_id, day, filters, cents, retry_at)
        VALUES ('cst_miss', ?, ?, '[]', 500, 0),
               ('cst_empty', ?, ?, '[{"dim":"sub1","value":"sampled-out"}]', 500, 0)`)
        .bind(s.programId, dayMissing, s.programId, dayEmpty).run();
      const emptyKey = rawPartKeyFor(s.programId, dayEmpty, 0);
      const emptyRollup = rollupKeyFor(s.programId, dayEmpty);
      await putGzipNdjson(env.CLICKS_ARCHIVE, emptyKey, [JSON.stringify({
        id: "clk_w_other", program_id: s.programId, affiliate_id: s.affId, created_at: utcDayStartMs(dayEmpty) + 100,
        sub1: "other", is_bot: false, cost_cents: 10,
      })]);
      await env.DB.prepare(`INSERT INTO click_archive_days
        (program_id, day, source, clicks_count, real_clicks_count, rollup_key, raw_keys_json, archived_at, pruned_at, needs_refresh)
        VALUES (?, ?, 'wae', 1, 1, ?, ?, ?, ?, 0)`)
        .bind(s.programId, dayEmpty, emptyRollup, JSON.stringify([emptyKey]), now - 10_000, now - 10_000).run();

      await resumeArchivedAllocation(storage);
      await resumeArchivedAllocation(storage);

      const rows = await env.DB.prepare("SELECT update_id, terminal_reason FROM wae_cost_archive_repairs ORDER BY update_id")
        .all<{ update_id: string; terminal_reason: string | null }>();
      expect(rows.results).toEqual([
        { update_id: "cst_empty", terminal_reason: "no_matching_clicks" },
        { update_id: "cst_miss", terminal_reason: "missing_archive" },
      ]);
      // Subsequent edits are no longer permanently blocked with 409.
      await expect(serializeCostUpdate(storage, {
        userId: s.userId, programId: s.programId, from: utcDayStartMs(dayMissing), to: utcDayStartMs(dayEmpty) + 1000,
      }, async () => "ok")).resolves.toBe("ok");
      const listed = await listCostUpdates(env.DB, s.userId, s.programId, null);
      expect(listed.every(u => !u.pending_adjustments && u.incomplete_adjustments === 1)).toBe(true);
    } finally { clock.mockRestore(); }
  });

  it("bulk-inserts 999 mapped daily rows plus queue delete under D1's 1,000-statement limit", async () => {
    const s = await seedOwnerAndCampaign("bulk-999");
    await env.DB.prepare("INSERT INTO traffic_sources (id, user_id, name, created_at) VALUES ('src_999', ?, 'S', ?)")
      .bind(s.userId, Date.now()).run();
    const { replaceSourceDailyStats } = await import("../worker/db/traffic-source-stats");
    const rows = Array.from({ length: 999 }, (_, i) => ({
      programId: s.programId, date: "2026-06-01", externalCampaignId: String(i + 1),
      impressions: 10, spendCents: 1, currency: "USD",
    }));
    await replaceSourceDailyStats(env.DB, {
      userId: s.userId, trafficSourceId: "src_999", dates: ["2026-06-01"], rows,
      replaceJobs: day => [env.DB.prepare("DELETE FROM source_cost_jobs WHERE source_id = 'src_999' AND day = ?").bind(day)],
    });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM traffic_source_daily_stats WHERE traffic_source_id = 'src_999'").first("n")).toBe(999);
  });

  it("selects an 11th ready recovery account even when 10 earlier accounts have blocked heads", async () => {
    await env.DB.prepare("DELETE FROM wae_cost_batches").run();
    const now = Date.now();
    const accounts: string[] = [];
    for (let i = 0; i < 11; i++) {
      const uid = `usr_rec_${i}`;
      accounts.push(uid);
      await env.DB.prepare("INSERT INTO users (id, email, created_at) VALUES (?, ?, ?)")
        .bind(uid, `rec${i}@example.com`, now).run();
      if (i < 10) {
        // Blocked head (attempted 10s ago) + untouched tail (attempted_at IS NULL).
        await env.DB.prepare(`INSERT INTO wae_cost_batches
          (id, account_id, from_ms, to_ms, filters, payload, points, attempted_at, sent_at)
          VALUES (?, ?, ?, ?, '[]', '[]', 1, ?, NULL), (?, ?, ?, ?, '[]', '[]', 1, NULL, NULL)`)
          .bind(`b_head_${i}`, uid, now, now, now - 10_000, `b_tail_${i}`, uid, now, now).run();
      } else {
        // 11th account has a ready head (attempted_at IS NULL).
        await env.DB.prepare(`INSERT INTO wae_cost_batches
          (id, account_id, from_ms, to_ms, filters, payload, points, attempted_at, sent_at)
          VALUES ('b_ready_10', ?, ?, ?, '[]', '[]', 0, NULL, NULL)`)
          .bind(uid, now, now).run();
      }
    }
    const storage: Env = { ...env, APP_URL: "https://capve.app", CLICK_STORAGE_MODE: "wae",
      CF_ACCOUNT_ID: "a", CF_ANALYTICS_API_TOKEN: "t", CLICKS_AE: { writeDataPoint() {} } };
    const { resumeCostBatches } = await import("../worker/lib/wae-cost-batches");
    await resumeCostBatches(storage, { remaining: 200 });
    expect(await env.DB.prepare("SELECT 1 FROM wae_cost_batches WHERE id = 'b_ready_10'").first()).toBeNull();
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM wae_cost_batches WHERE id LIKE 'b_head_%'").first("n")).toBe(10);
  });

  it("keeps live R2 archive objects intact if D1 batch commits but transport response is lost", async () => {
    const s = await seedOwnerAndCampaign("lost-batch-resp");
    const day = "2026-01-06";
    const start = utcDayStartMs(day);
    const key = rawPartKeyFor(s.programId, day, 0);
    const rollup = rollupKeyFor(s.programId, day);
    const storage: Env = { ...env, APP_URL: "https://capve.app", CLICK_STORAGE_MODE: "wae",
      CF_ACCOUNT_ID: "a", CF_ANALYTICS_API_TOKEN: "t", CLICKS_AE: { writeDataPoint() {} } };
    await putGzipNdjson(env.CLICKS_ARCHIVE, key, [JSON.stringify({
      id: "clk_w_keep", program_id: s.programId, affiliate_id: s.affId, created_at: start,
      is_bot: false, cost_cents: 10,
    })]);
    await env.DB.prepare(`INSERT INTO click_archive_days
      (program_id, day, source, clicks_count, real_clicks_count, rollup_key, raw_keys_json, archived_at, pruned_at)
      VALUES (?, ?, 'wae', 1, 1, ?, ?, ?, ?)`).bind(s.programId, day, rollup, JSON.stringify([key]), start, start).run();
    const row = await env.DB.prepare("SELECT * FROM click_archive_days WHERE program_id = ? AND day = ?")
      .bind(s.programId, day).first<ArchiveDayRow>();
    const loaded = await loadArchivedR2CostMatches(storage, [row!], start, start, []);
    await env.DB.prepare("INSERT INTO wae_cost_leases (account_id, token, expires_at) VALUES (?, 'lease_keep', ?)")
      .bind(s.userId, Date.now() + 60_000).run();
    let dropped = false;
    const flakyDb = new Proxy(env.DB, { get(target, prop) {
      if (prop === "batch") return async (stmts: D1PreparedStatement[]) => {
        const res = await target.batch(stmts);
        if (!dropped) {
          dropped = true;
          throw new Error("D1 transport response lost after commit");
        }
        return res;
      };
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    } });
    await expect(applyArchivedR2CostUpdate(
      { ...storage, DB: flakyDb },
      loaded.days,
      300,
      undefined,
      undefined,
      () => env.DB.prepare(`INSERT INTO wae_cost_fence(stale) SELECT 1 WHERE NOT EXISTS (
        SELECT 1 FROM wae_cost_leases WHERE account_id = ? AND token = 'lease_keep'
      )`).bind(s.userId),
    )).rejects.toThrow("D1 transport response lost after commit");
    const after = await env.DB.prepare("SELECT rollup_key, raw_keys_json FROM click_archive_days WHERE program_id = ? AND day = ?")
      .bind(s.programId, day).first<{ rollup_key: string; raw_keys_json: string }>();
    expect(after!.rollup_key).toMatch(/^rollups\/v1\//);
    expect(after!.rollup_key).not.toBe(rollup);
    const activePart = (JSON.parse(after!.raw_keys_json) as string[])[0]!;
    expect(activePart).toMatch(/^raw\/v1\//);
    expect((await getGzipJson<DailyClickRollup>(env.CLICKS_ARCHIVE, after!.rollup_key))?.total.click_cost_cents).toBe(300);
    expect((await readGzipNdjson<ArchivedRawClick>(env.CLICKS_ARCHIVE, activePart))[0]?.cost_cents).toBe(300);
  });

  it("preserves both late LP visit and archived cost update across overlapping generation switches", async () => {
    const s = await seedOwnerAndCampaign("lp-cost-race");
    const day = "2026-01-07";
    const start = utcDayStartMs(day);
    const now = start + 100 * 86_400_000;
    const key = rawPartKeyFor(s.programId, day, 0);
    const rollup = rollupKeyFor(s.programId, day);
    const storage: Env = { ...env, APP_URL: "https://capve.app", CLICK_STORAGE_MODE: "wae",
      CF_ACCOUNT_ID: "a", CF_ANALYTICS_API_TOKEN: "t", CLICKS_AE: { writeDataPoint() {} } };
    await putGzipNdjson(env.CLICKS_ARCHIVE, key, [JSON.stringify({
      id: "clk_w_race", program_id: s.programId, affiliate_id: s.affId, created_at: start,
      is_bot: false, cost_cents: 10,
    })]);
    await env.DB.prepare(`INSERT INTO click_archive_days
      (program_id, day, source, clicks_count, real_clicks_count, rollup_key, raw_keys_json, archived_at, pruned_at)
      VALUES (?, ?, 'wae', 1, 1, ?, ?, ?, ?)`).bind(s.programId, day, rollup, JSON.stringify([key]), start, start).run();
    const row = await env.DB.prepare("SELECT * FROM click_archive_days WHERE program_id = ? AND day = ?")
      .bind(s.programId, day).first<ArchiveDayRow>();
    const loaded = await loadArchivedR2CostMatches(storage, [row!], start, start, []);
    await env.DB.prepare("INSERT INTO wae_cost_leases (account_id, token, expires_at) VALUES (?, 'lease_race', ?)")
      .bind(s.userId, Date.now() + 60_000).run();

    // Interleave a late LP repair right before the first cost-generation manifest commit.
    let interleaved = false;
    const bucket = new Proxy(env.CLICKS_ARCHIVE, { get(target, prop) {
      if (prop === "head") return async (k: string) => {
        if (!interleaved && k.includes("/cost-")) {
          interleaved = true;
          await repairLateLp(storage, s.programId, start, now, "clk_w_race", false);
        }
        return target.head(k);
      };
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    } });

    await applyArchivedR2CostUpdate(
      { ...storage, CLICKS_ARCHIVE: bucket },
      loaded.days,
      250,
      undefined,
      undefined,
      () => env.DB.prepare(`INSERT INTO wae_cost_fence(stale) SELECT 1 WHERE NOT EXISTS (
        SELECT 1 FROM wae_cost_leases WHERE account_id = ? AND token = 'lease_race'
      )`).bind(s.userId),
    );

    const after = await env.DB.prepare("SELECT rollup_key, raw_keys_json FROM click_archive_days WHERE program_id = ? AND day = ?")
      .bind(s.programId, day).first<{ rollup_key: string; raw_keys_json: string }>();
    expect((await getGzipJson<DailyClickRollup>(env.CLICKS_ARCHIVE, after!.rollup_key))?.total)
      .toMatchObject({ clicks: 1, lp_clicks: 1, click_cost_cents: 250 });
    const raw = await readGzipNdjson<ArchivedRawClick>(env.CLICKS_ARCHIVE, (JSON.parse(after!.raw_keys_json) as string[])[0]!);
    expect(raw[0]).toMatchObject({ id: "clk_w_race", cost_cents: 250, lp_clicked_at: now });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM pending_lp_repairs WHERE click_id = 'clk_w_race'").first("n")).toBe(0);
  });

  it("pre-archives recent completed D1 days to R2 rollups via D1_ARCHIVE_AFTER_DAYS without pruning before CLICK_HOT_DAYS", async () => {
    const s = await seedOwnerAndCampaign("pre-archive-1d");
    const now = Date.UTC(2026, 11, 13, 12, 0, 0);
    const twoDaysAgo = Date.UTC(2026, 11, 11, 10, 0, 0);
    const day = utcDayString(twoDaysAgo);
    await env.DB.prepare(
      `INSERT INTO clicks (id, program_id, affiliate_id, country, sub1, cost_cents, is_bot, is_unique, created_at)
       VALUES ('clk_pre_1', ?, ?, 'ZA', 'z1', 25, 0, 1, ?)`,
    ).bind(s.programId, s.affId, twoDaysAgo).run();
    const storage: Env = {
      ...env,
      APP_URL: "https://capve.app",
      CLICK_STORAGE_MODE: "d1",
      CLICK_HOT_DAYS: "90",
      D1_ARCHIVE_AFTER_DAYS: "1",
    };
    const archived = await archiveD1ClicksToR2(storage, { now });
    expect(archived).toEqual({ archivedDays: 1, archivedClicks: 1 });
    // Pruning still strictly obeys CLICK_HOT_DAYS=90: zero D1 rows deleted.
    const pruned = await pruneArchivedD1Clicks(storage, { now });
    expect(pruned).toEqual({ prunedClicks: 0, finalizedDays: 0 });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM clicks WHERE id = 'clk_pre_1'").first("n")).toBe(1);

    // Rollup-capable single-dim report uses R2 rollup (zero D1 range left).
    const { loadTieredClickPlan } = await import("../worker/lib/click-query");
    const rollupPlan = await loadTieredClickPlan(
      storage,
      [s.programId],
      new Map([[s.programId, { from: twoDaysAgo, to: twoDaysAgo }]]),
      { from: utcDayStartMs(day), to: utcDayStartMs(day) + 86_400_000 - 1, now },
    );
    expect(rollupPlan.byProgram.get(s.programId)?.r2Days).toHaveLength(1);
    expect(rollupPlan.byProgram.get(s.programId)?.d1Ranges).toEqual([]);

    // Raw-only multi-dim drilldown stays on unpruned D1 instead of streaming raw R2 NDJSON.
    const rawPlan = await loadTieredClickPlan(
      storage,
      [s.programId],
      new Map([[s.programId, { from: twoDaysAgo, to: twoDaysAgo }]]),
      { from: utcDayStartMs(day), to: utcDayStartMs(day) + 86_400_000 - 1, now, preferD1ForUnprunedRaw: true },
    );
    expect(rawPlan.byProgram.get(s.programId)?.r2Days).toEqual([]);
    expect(rawPlan.byProgram.get(s.programId)?.d1Ranges).toHaveLength(1);

    // Partial-day cost update on a pre-archived unpruned D1 day still updates BOTH R2 and D1.
    await applyCostUpdate(env.DB, {
      userId: s.userId,
      programId: s.programId,
      from: twoDaysAgo - 60_000,
      to: twoDaysAgo + 60_000,
      totalCents: 180,
    }, storage);
    expect(await env.DB.prepare("SELECT cost_cents FROM clicks WHERE id = 'clk_pre_1'").first("cost_cents")).toBe(180);
    const rollupKey = await env.DB.prepare("SELECT rollup_key FROM click_archive_days WHERE program_id = ? AND day = ?")
      .bind(s.programId, day).first<string>("rollup_key");
    expect((await getGzipJson<DailyClickRollup>(env.CLICKS_ARCHIVE, rollupKey!))?.total.click_cost_cents).toBe(180);

    // If a day is partially pruned under a lower CLICK_HOT_DAYS and CLICK_HOT_DAYS is later raised,
    // `d1_click_days.last_attempt = -1` ensures raw queries still route to R2 instead of incomplete D1.
    await env.DB.prepare(
      `INSERT INTO clicks (id, program_id, affiliate_id, country, sub1, cost_cents, is_bot, is_unique, created_at)
       VALUES ('clk_pre_2', ?, ?, 'ZA', 'z2', 25, 0, 1, ?)`,
    ).bind(s.programId, s.affId, twoDaysAgo + 1000).run();
    const partialPrune = await pruneArchivedD1Clicks(storage, { now, hotDays: 1, batchSize: 1, maxBatches: 1 });
    expect(partialPrune.prunedClicks).toBe(1);
    const afterPartial = await loadTieredClickPlan(
      storage,
      [s.programId],
      new Map([[s.programId, { from: twoDaysAgo, to: twoDaysAgo + 1000 }]]),
      { from: utcDayStartMs(day), to: utcDayStartMs(day) + 86_400_000 - 1, now, preferD1ForUnprunedRaw: true },
    );
    expect(afterPartial.byProgram.get(s.programId)?.r2Days).toHaveLength(1);
    expect(afterPartial.byProgram.get(s.programId)?.d1Ranges).toEqual([]);
  });

  it("routes legacy archived days with unknown pruning history (pre-change partial prune) to R2 instead of D1", async () => {
    const s = await seedOwnerAndCampaign("legacy-partial-prune");
    const now = Date.UTC(2026, 11, 13, 12, 0, 0);
    const twoDaysAgo = Date.UTC(2026, 11, 11, 10, 0, 0);
    const day = utcDayString(twoDaysAgo);
    await env.DB.prepare(
      `INSERT INTO clicks (id, program_id, affiliate_id, country, sub1, cost_cents, is_bot, is_unique, created_at)
       VALUES ('clk_leg_1', ?, ?, 'ZA', 'z1', 25, 0, 1, ?),
              ('clk_leg_2', ?, ?, 'ZA', 'z2', 25, 0, 1, ?)`,
    ).bind(s.programId, s.affId, twoDaysAgo, s.programId, s.affId, twoDaysAgo + 1000).run();
    const storage: Env = {
      ...env,
      APP_URL: "https://capve.app",
      CLICK_STORAGE_MODE: "d1",
      CLICK_HOT_DAYS: "90",
      D1_ARCHIVE_AFTER_DAYS: "1",
    };
    expect((await archiveD1ClicksToR2(storage, { now })).archivedDays).toBe(1);

    // Simulate a legacy base-revision partial prune: one click deleted, pruned_at still NULL,
    // and d1_click_days.last_attempt left at its positive archive timestamp (never marked -2 or -1).
    await env.DB.prepare("DELETE FROM clicks WHERE id = 'clk_leg_1'").run();
    await env.DB.prepare(
      "UPDATE d1_click_days SET last_attempt = ? WHERE program_id = ? AND day = ?",
    ).bind(now - 60_000, s.programId, day).run();

    const { loadTieredClickPlan } = await import("../worker/lib/click-query");
    const plan = await loadTieredClickPlan(
      storage,
      [s.programId],
      new Map([[s.programId, { from: twoDaysAgo + 1000, to: twoDaysAgo + 1000 }]]),
      { from: utcDayStartMs(day), to: utcDayStartMs(day) + 86_400_000 - 1, now, preferD1ForUnprunedRaw: true },
    );
    expect(plan.byProgram.get(s.programId)?.r2Days).toHaveLength(1);
    expect(plan.byProgram.get(s.programId)?.d1Ranges).toEqual([]);
  });

  it("preserves all rows in exportTieredClickLogCsvPages when D1 pruning runs between pages across multiple UTC midnights", async () => {
    const s = await seedOwnerAndCampaign("csv-export-pruned-midnights");
    const startNow = Date.now();
    const archivedDayTs = utcDayStartMs(utcDayString(startNow - 2 * 86_400_000)) + 12 * 3600_000;
    const day = utcDayString(archivedDayTs);
    for (let i = 0; i < 4; i++) {
      await env.DB.prepare(
        `INSERT INTO clicks (id, program_id, affiliate_id, country, sub1, cost_cents, is_bot, is_unique, created_at)
         VALUES (?, ?, ?, 'US', ?, 10, 0, 1, ?)`,
      ).bind(`clk_csv_${i}`, s.programId, s.affId, `s${i}`, archivedDayTs + i * 1000).run();
    }
    const storage: Env = {
      ...env,
      APP_URL: "https://capve.app",
      CLICK_STORAGE_MODE: "d1",
      CLICK_HOT_DAYS: "3",
      D1_ARCHIVE_AFTER_DAYS: "1",
    };
    expect((await archiveD1ClicksToR2(storage, { now: startNow })).archivedDays).toBe(1);

    const { exportTieredClickLogCsvPages } = await import("../worker/lib/click-query");
    const gen = await exportTieredClickLogCsvPages(
      storage,
      s.programId,
      { from: utcDayStartMs(day), to: utcDayStartMs(day) + 86_400_000 - 1 },
      { pageSize: 2, maxRows: 10 },
    );
    expect(gen).not.toBeNull();

    const firstPage = await gen!.next();
    expect(firstPage.done).toBe(false);
    expect(firstPage.value).toHaveLength(2);

    // Advance past TWO UTC midnights and prune all D1 rows before reading the remaining pages.
    const afterTwoMidnights = startNow + 2 * 86_400_000 + 600_000;
    const pruned = await pruneArchivedD1Clicks(storage, { now: afterTwoMidnights, hotDays: 3 });
    expect(pruned.prunedClicks).toBe(4);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM clicks WHERE program_id = ?").bind(s.programId).first("n")).toBe(0);

    const rows: Array<Array<string | number>> = [...firstPage.value!];
    for await (const page of gen!) rows.push(...page);
    expect(rows).toHaveLength(4);
    expect(rows.map((r) => r[0]).sort()).toEqual(["clk_csv_0", "clk_csv_1", "clk_csv_2", "clk_csv_3"]);
  });

  it("keeps queryTieredCreativeClicks with a custom slot on intact unpruned D1 while slot=null uses R2 rollups", async () => {
    const s = await seedOwnerAndCampaign("creative-slot-pre-archived");
    const now = Date.now();
    const twoDaysAgo = utcDayStartMs(utcDayString(now - 2 * 86_400_000)) + 10 * 3600_000;
    const day = utcDayString(twoDaysAgo);
    await env.DB.prepare(
      `INSERT INTO clicks (id, program_id, affiliate_id, creative_id, sub2, cost_cents, is_bot, is_unique, created_at)
       VALUES ('clk_cr_1', ?, ?, 'cre_1', 'ad_42', 50, 0, 1, ?)`,
    ).bind(s.programId, s.affId, twoDaysAgo).run();
    const storage: Env = {
      ...env,
      APP_URL: "https://capve.app",
      CLICK_STORAGE_MODE: "d1",
      CLICK_HOT_DAYS: "90",
      D1_ARCHIVE_AFTER_DAYS: "1",
    };
    expect((await archiveD1ClicksToR2(storage, { now })).archivedDays).toBe(1);

    const { queryTieredCreativeClicks } = await import("../worker/lib/click-query");
    const range = { from: utcDayStartMs(day), to: utcDayStartMs(day) + 86_400_000 - 1 };

    // With a custom slot (`sub2`), intact pre-archived days stay on grouped D1 (no R2 raw scan).
    const withSlot = await queryTieredCreativeClicks(storage, s.programId, "sub2", { from: twoDaysAgo, to: twoDaysAgo }, range);
    expect(withSlot.d1Ranges).toHaveLength(1);
    expect(withSlot.extraRows).toEqual([]);

    // Without a custom slot (`null`), full pre-archived days use the compact R2 rollup directly.
    const withoutSlot = await queryTieredCreativeClicks(storage, s.programId, null, { from: twoDaysAgo, to: twoDaysAgo }, range);
    expect(withoutSlot.d1Ranges).toEqual([]);
    expect(withoutSlot.extraRows).toEqual([{ k: "cre_1", clicks: 1, bot_clicks: 0, cost: 50 }]);
  });

  it("keeps fractional-hour timezone trends and imported-spend reconciliation off raw R2 on intact pre-archived days", async () => {
    const s = await seedOwnerAndCampaign("fractional-tz-pre-archived");
    const now = Date.now();
    const twoDaysAgo = utcDayStartMs(utcDayString(now - 2 * 86_400_000)) + 10 * 3600_000;
    const day = utcDayString(twoDaysAgo);
    await env.DB.prepare(
      `INSERT INTO clicks (id, program_id, affiliate_id, country, sub1, cost_cents, is_bot, is_unique, created_at)
       VALUES ('clk_tz_1', ?, ?, 'IN', 'z1', 40, 0, 1, ?)`,
    ).bind(s.programId, s.affId, twoDaysAgo).run();
    const baseStorage: Env = {
      ...env,
      APP_URL: "https://capve.app",
      CLICK_STORAGE_MODE: "d1",
      CLICK_HOT_DAYS: "90",
      D1_ARCHIVE_AFTER_DAYS: "1",
    };
    expect((await archiveD1ClicksToR2(baseStorage, { now })).archivedDays).toBe(1);

    const r2Reads: string[] = [];
    const trackedBucket = new Proxy(env.CLICKS_ARCHIVE, {
      get(target, prop, receiver) {
        if (prop === "get") {
          return (key: string, options?: R2GetOptions) => {
            r2Reads.push(key);
            return target.get(key, options);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const storage: Env = { ...baseStorage, CLICKS_ARCHIVE: trackedBucket };
    const range = { from: utcDayStartMs(day), to: utcDayStartMs(day) + 86_400_000 - 1 };

    const { getCampaignTrendsWithCurrency, listCampaignReports } = await import("../worker/db/reports");

    // Offset +330 (India +5:30): trends cannot use hourly rollups -> stays on intact D1 (0 R2 reads).
    r2Reads.length = 0;
    const indiaTrends = await getCampaignTrendsWithCurrency(env.DB, s.programId, s.userId, {
      ...range,
      tz_offset_minutes: 330,
      storage_env: storage,
    });
    expect(indiaTrends.trends.reduce((sum, t) => sum + t.clicks, 0)).toBe(1);
    expect(r2Reads).toEqual([]);

    // Offset 0 (UTC): trends use the compact R2 rollup (0 raw part reads).
    r2Reads.length = 0;
    const utcTrends = await getCampaignTrendsWithCurrency(env.DB, s.programId, s.userId, {
      ...range,
      tz_offset_minutes: 0,
      storage_env: storage,
    });
    expect(utcTrends.trends.reduce((sum, t) => sum + t.clicks, 0)).toBe(1);
    expect(r2Reads.filter((k) => k.startsWith("rollups/"))).toHaveLength(1);
    expect(r2Reads.filter((k) => k.startsWith("raw/"))).toEqual([]);

    // listCampaignReports with imported daily spend and offset +330: campaign totals use rollup,
    // imported spend uses intact D1 -> ZERO raw R2 reads.
    const localDate = new Date(twoDaysAgo + 330 * 60_000).toISOString().slice(0, 10);
    await env.DB.prepare(
      `INSERT OR REPLACE INTO fx_rates (rate_date, pair, rate, source_date, fetched_at) VALUES (?, 'EURUSD', 1.1, ?, ?)`,
    ).bind(localDate, localDate, now).run();
    await env.DB.prepare(
      `INSERT INTO traffic_sources (id, user_id, name, created_at) VALUES ('src_tz_1', ?, 'TZ Source', ?)`,
    ).bind(s.userId, now).run();
    await env.DB.prepare(
      `INSERT INTO traffic_source_daily_stats (id, user_id, traffic_source_id, program_id, external_campaign_id, date, spend_cents, currency, created_at, updated_at)
       VALUES ('tsds_tz_1', ?, 'src_tz_1', ?, 'ext_1', ?, 250, 'USD', ?, ?)`,
    ).bind(s.userId, s.programId, localDate, now, now).run();
    r2Reads.length = 0;
    const campaigns = await listCampaignReports(env.DB, s.userId, {
      ...range,
      tz_offset_minutes: 330,
      storage_env: storage,
    });
    const camp = campaigns.find((c) => c.id === s.programId);
    expect(camp?.metrics.clicks).toBe(1);
    expect(camp?.imported_spend_cents).toBe(250);
    // Click cost (40) was replaced by imported spend (250 USD / 1.1 EURUSD = 227 EUR); without replacement it would be -264.
    expect(camp?.metrics.profit_cents).toBe(-227);
    expect(r2Reads.filter((k) => k.startsWith("rollups/"))).toHaveLength(1);
    expect(r2Reads.filter((k) => k.startsWith("raw/"))).toEqual([]);
  });

  it("keeps overflowed high-cardinality dimensions on intact D1 while non-overflowed dimensions use R2 rollups", async () => {
    const s = await seedOwnerAndCampaign("overflow-dim-pre-archived");
    const now = Date.now();
    const twoDaysAgo = utcDayStartMs(utcDayString(now - 2 * 86_400_000)) + 10 * 3600_000;
    const day = utcDayString(twoDaysAgo);
    await env.DB.prepare(
      `INSERT INTO clicks (id, program_id, affiliate_id, country, sub1, cost_cents, is_bot, is_unique, created_at)
       VALUES ('clk_ov_1', ?, ?, 'ZA', 'z1', 10, 0, 1, ?),
              ('clk_ov_2', ?, ?, 'ZA', 'z2', 20, 0, 1, ?),
              ('clk_ov_3', ?, ?, 'ZA', 'z3', 30, 0, 1, ?)`,
    ).bind(
      s.programId, s.affId, twoDaysAgo,
      s.programId, s.affId, twoDaysAgo + 1000,
      s.programId, s.affId, twoDaysAgo + 2000,
    ).run();
    const baseStorage: Env = {
      ...env,
      APP_URL: "https://capve.app",
      CLICK_STORAGE_MODE: "d1",
      CLICK_HOT_DAYS: "90",
      D1_ARCHIVE_AFTER_DAYS: "1",
    };
    expect((await archiveD1ClicksToR2(baseStorage, { now, maxKeysPerDim: 2 })).archivedDays).toBe(1);

    const overflowJson = await env.DB.prepare(
      "SELECT overflow_dims_json FROM click_archive_days WHERE program_id = ? AND day = ?",
    ).bind(s.programId, day).first<string | null>("overflow_dims_json");
    expect(JSON.parse(overflowJson ?? "[]")).toContain("sub1");
    expect(JSON.parse(overflowJson ?? "[]")).not.toContain("country");

    const r2Reads: string[] = [];
    const trackedBucket = new Proxy(env.CLICKS_ARCHIVE, {
      get(target, prop, receiver) {
        if (prop === "get") {
          return (key: string, options?: R2GetOptions) => {
            r2Reads.push(key);
            return target.get(key, options);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const storage: Env = { ...baseStorage, CLICKS_ARCHIVE: trackedBucket };
    const range = { from: utcDayStartMs(day), to: utcDayStartMs(day) + 86_400_000 - 1 };

    const { getGroupedReport } = await import("../worker/db/reports");

    // sub1 overflowed maxKeysPerDim=2 -> planner keeps intact day on D1 (0 R2 reads).
    r2Reads.length = 0;
    const bySub1 = await getGroupedReport(env.DB, s.userId, "sub1", {
      ...range,
      campaign_id: s.programId,
      storage_env: storage,
    });
    expect(bySub1.map((r) => r.key).sort()).toEqual(["z1", "z2", "z3"]);
    expect(r2Reads).toEqual([]);

    // country did NOT overflow -> planner uses the compact R2 rollup (1 rollup read, 0 raw reads).
    r2Reads.length = 0;
    const byCountry = await getGroupedReport(env.DB, s.userId, "country", {
      ...range,
      campaign_id: s.programId,
      storage_env: storage,
    });
    expect(byCountry).toHaveLength(1);
    expect(byCountry[0]).toMatchObject({ key: "ZA" });
    expect(byCountry[0]!.metrics.clicks).toBe(3);
    expect(r2Reads.filter((k) => k.startsWith("rollups/"))).toHaveLength(1);
    expect(r2Reads.filter((k) => k.startsWith("raw/"))).toEqual([]);
  });

  it("prunes verified R2-archived source='d1' days via D1_PRUNE_AFTER_DAYS without losing history or pruning hot source='wae' mixed days", async () => {
    const s = await seedOwnerAndCampaign("d1-prune-after-1d");
    const now = Date.now();
    const twoDaysAgo = utcDayStartMs(utcDayString(now - 2 * 86_400_000)) + 10 * 3600_000;
    const day = utcDayString(twoDaysAgo);

    // Seed 2 clicks (one non-converted, one converted) on a completed D1 day.
    await env.DB.prepare(
      `INSERT INTO clicks (id, program_id, affiliate_id, country, sub1, cost_cents, is_bot, is_unique, created_at)
       VALUES ('clk_pr_1', ?, ?, 'ZA', 'z1', 30, 0, 1, ?),
              ('clk_pr_2', ?, ?, 'ZA', 'z2', 50, 0, 1, ?)`,
    ).bind(s.programId, s.affId, twoDaysAgo, s.programId, s.affId, twoDaysAgo + 1000).run();
    await env.DB.prepare(
      `INSERT INTO conversions (id, program_id, affiliate_id, click_id, order_id, amount_cents, status, event, currency, created_at)
       VALUES ('cnv_pr_2', ?, ?, 'clk_pr_2', 'ord_pr_2', 1000, 'approved', 'ftd', 'USD', ?)`,
    ).bind(s.programId, s.affId, twoDaysAgo + 5000).run();
    await env.DB.prepare(
      `INSERT OR REPLACE INTO fx_rates (rate_date, pair, rate, source_date, fetched_at) VALUES (?, 'EURUSD', 1.1, ?, ?)`,
    ).bind(day, day, now).run();

    const storage: Env = {
      ...env,
      APP_URL: "https://capve.app",
      CLICK_STORAGE_MODE: "d1",
      CLICK_HOT_DAYS: "90",
      D1_ARCHIVE_AFTER_DAYS: "1",
      D1_PRUNE_AFTER_DAYS: "1",
    };

    const { d1PruneAfterDays } = await import("../worker/lib/click-archive");
    expect(d1PruneAfterDays({ ...storage, D1_ARCHIVE_AFTER_DAYS: "7", D1_PRUNE_AFTER_DAYS: "1" })).toBe(7);
    expect(d1PruneAfterDays(storage)).toBe(1);

    // Capture exact pre-archive baseline reports.
    const { listCampaignReports, getCampaignTrendsWithCurrency, getGroupedReport } = await import("../worker/db/reports");
    const { getDrilldownReport } = await import("../worker/db/drilldown");
    const { loadTieredClickPlan, queryTieredClickLog } = await import("../worker/lib/click-query");
    const range = { from: utcDayStartMs(day), to: utcDayStartMs(day) + 86_400_000 - 1 };

    const beforeCampaigns = await listCampaignReports(env.DB, s.userId, range);
    const beforeDrill = await getDrilldownReport(env.DB, s.userId, ["sub1", "country"], {
      ...range,
      campaign_id: s.programId,
    });

    // Archive completed D1 day to R2.
    expect(await archiveD1ClicksToR2(storage, { now })).toEqual({ archivedDays: 1, archivedClicks: 2 });

    // Even before pruning runs, safeHotCutoffDay respects D1_PRUNE_AFTER_DAYS=1 so planners route to R2 (no race with pruning).
    const prePrunePlan = await loadTieredClickPlan(
      storage,
      [s.programId],
      new Map([[s.programId, { from: twoDaysAgo, to: twoDaysAgo + 1000 }]]),
      { ...range, now, preferD1ForUnprunedRaw: true },
    );
    expect(prePrunePlan.byProgram.get(s.programId)?.r2Days).toHaveLength(1);
    expect(prePrunePlan.byProgram.get(s.programId)?.d1Ranges).toEqual([]);

    // Prune verified archived D1 day: deletes ONLY the non-converted click; converted click stays forever.
    const pruned = await pruneArchivedD1Clicks(storage, { now });
    expect(pruned).toEqual({ prunedClicks: 1, finalizedDays: 1 });
    const remainingIds = (
      await env.DB.prepare("SELECT id FROM clicks WHERE program_id = ?").bind(s.programId).all<{ id: string }>()
    ).results.map((r) => r.id);
    expect(remainingIds).toEqual(["clk_pr_2"]);
    expect(
      await env.DB.prepare("SELECT last_attempt FROM d1_click_days WHERE program_id = ? AND day = ?")
        .bind(s.programId, day).first("last_attempt"),
    ).toBe(-1);

    // Every report, trend, breakdown, drilldown, and click log stays 100% lossless after pruning D1.
    const afterCampaigns = await listCampaignReports(env.DB, s.userId, { ...range, storage_env: storage });
    expect(afterCampaigns.find((c) => c.id === s.programId)?.metrics).toEqual(
      beforeCampaigns.find((c) => c.id === s.programId)?.metrics,
    );
    const afterTrends = await getCampaignTrendsWithCurrency(env.DB, s.programId, s.userId, { ...range, storage_env: storage });
    expect(afterTrends.trends.reduce((sum, t) => sum + t.clicks, 0)).toBe(2);
    const afterGrouped = await getGroupedReport(env.DB, s.userId, "sub1", { ...range, campaign_id: s.programId, storage_env: storage });
    expect(afterGrouped.map((r) => r.key).sort()).toEqual(["z1", "z2"]);
    const afterDrill = await getDrilldownReport(env.DB, s.userId, ["sub1", "country"], {
      ...range,
      campaign_id: s.programId,
      storage_env: storage,
    });
    expect(afterDrill.map((r) => ({ key: r.key, clicks: r.metrics.clicks, conv: r.metrics.leads }))).toEqual(
      beforeDrill.map((r) => ({ key: r.key, clicks: r.metrics.clicks, conv: r.metrics.leads })),
    );
    const logRows = await queryTieredClickLog(storage, s.programId, { ...range, limit: 10, offset: 0 });
    expect(logRows?.map((r) => r.id).sort()).toEqual(["clk_pr_1", "clk_pr_2"]);

    // Replacing spend on a pruned day updates R2 AND keeps retained converted D1 rows synchronized without restoring pruned rows.
    await applyCostUpdate(
      env.DB,
      { userId: s.userId, programId: s.programId, from: range.from, to: range.to, totalCents: 200 },
      storage,
    );
    expect(
      await env.DB.prepare("SELECT id, cost_cents FROM clicks WHERE program_id = ?")
        .bind(s.programId)
        .all<{ id: string; cost_cents: number }>(),
    ).toMatchObject({ results: [{ id: "clk_pr_2", cost_cents: 100 }] });
    const updatedRollupKey = await env.DB.prepare(
      "SELECT rollup_key FROM click_archive_days WHERE program_id = ? AND day = ?",
    ).bind(s.programId, day).first<string>("rollup_key");
    expect((await getGzipJson<DailyClickRollup>(env.CLICKS_ARCHIVE, updatedRollupKey!))?.total.click_cost_cents).toBe(200);

    // Fenced cost update path (`applyFencedArchivedCostDay`, used in WAE mode) also keeps retained converted D1 rows synchronized on pruned days.
    const { loadArchivedR2CostMatches, applyArchivedR2CostUpdate, forEachGzipNdjson } = await import("../worker/lib/click-archive");
    const archRow = await env.DB.prepare("SELECT * FROM click_archive_days WHERE program_id = ? AND day = ?")
      .bind(s.programId, day).first<ArchiveDayRow>();
    const { days: loadedDays } = await loadArchivedR2CostMatches(storage, [archRow!], range.from, range.to, []);
    await applyArchivedR2CostUpdate(storage, loadedDays, 300, undefined, undefined, () => env.DB.prepare("SELECT 1"));
    expect(
      await env.DB.prepare("SELECT id, cost_cents FROM clicks WHERE program_id = ?")
        .bind(s.programId)
        .all<{ id: string; cost_cents: number }>(),
    ).toMatchObject({ results: [{ id: "clk_pr_2", cost_cents: 150 }] });
    const fencedRow = await env.DB.prepare("SELECT rollup_key, raw_keys_json FROM click_archive_days WHERE program_id = ? AND day = ?")
      .bind(s.programId, day).first<{ rollup_key: string; raw_keys_json: string }>();
    expect((await getGzipJson<DailyClickRollup>(env.CLICKS_ARCHIVE, fencedRow!.rollup_key))?.total.click_cost_cents).toBe(300);

    // Streaming gzip NDJSON reader decodes every line, honors early-stop (`return false`),
    // and cancels the underlying R2 body stream when stopping early.
    const rawKey = (JSON.parse(fencedRow!.raw_keys_json) as string[])[0]!;
    const streamedIds: string[] = [];
    await forEachGzipNdjson<ArchivedRawClick>(env.CLICKS_ARCHIVE, rawKey, (item) => {
      streamedIds.push(item.id);
    });
    expect(streamedIds.sort()).toEqual(["clk_pr_1", "clk_pr_2"]);
    let bodyCanceled = false;
    let chunksPulled = 0;
    const bigLines = Array.from({ length: 2_000 }, (_, i) =>
      JSON.stringify({ id: `clk_s_${i}`, pad: `${i}_${"x".repeat(80)}` }),
    );
    const bigKey = rawPartKeyFor(s.programId, day, 99);
    await putGzipNdjson(env.CLICKS_ARCHIVE, bigKey, bigLines);
    const bigObj = await env.CLICKS_ARCHIVE.get(bigKey);
    const gzBytes = new Uint8Array(await bigObj!.arrayBuffer());
    let offset = 0;
    const chunkSize = 1024;
    const wrappedBucket = {
      get: async () => ({
        body: new ReadableStream<Uint8Array>({
          pull(controller) {
            if (offset >= gzBytes.length) {
              controller.close();
              return;
            }
            chunksPulled++;
            controller.enqueue(gzBytes.subarray(offset, offset + chunkSize));
            offset += chunkSize;
          },
          cancel() {
            bodyCanceled = true;
          },
        }),
      }),
    } as unknown as R2Bucket;
    const earlyIds: string[] = [];
    await forEachGzipNdjson<{ id: string }>(wrappedBucket, bigKey, (item) => {
      earlyIds.push(item.id);
      return false;
    });
    expect(earlyIds).toEqual(["clk_s_0"]);
    expect(bodyCanceled).toBe(true);
    expect(chunksPulled).toBeLessThan(Math.ceil(gzBytes.length / chunkSize));

    // Recent source='wae' mixed days still obey CLICK_HOT_DAYS=90 and are NOT pruned by D1_PRUNE_AFTER_DAYS=1.
    const s2 = await seedOwnerAndCampaign("wae-mixed-not-pruned");
    await env.DB.prepare(
      `INSERT INTO clicks (id, program_id, affiliate_id, country, cost_cents, is_bot, is_unique, created_at)
       VALUES ('clk_mix_1', ?, ?, 'ZA', 15, 0, 1, ?)`,
    ).bind(s2.programId, s2.affId, twoDaysAgo).run();
    const rollupKey = `rollups/v1/${s2.programId}/${day}/gen-1.json.gz`;
    const partKey = `raw/v1/${s2.programId}/${day}/gen-1/part-0000.ndjson.gz`;
    await env.CLICKS_ARCHIVE.put(rollupKey, new Uint8Array([1]));
    await env.CLICKS_ARCHIVE.put(partKey, new Uint8Array([1]));
    await env.DB.prepare(
      `INSERT INTO click_archive_days (program_id, day, source, clicks_count, real_clicks_count, rollup_key, raw_keys_json, archived_at, pruned_at, needs_refresh)
       VALUES (?, ?, 'wae', 1, 1, ?, ?, ?, NULL, 0)`,
    ).bind(s2.programId, day, rollupKey, JSON.stringify([partKey]), now - 120_000).run();
    const mixedPrune = await pruneArchivedD1Clicks(storage, { now });
    expect(mixedPrune).toEqual({ prunedClicks: 0, finalizedDays: 0 });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM clicks WHERE id = 'clk_mix_1'").first("n")).toBe(1);
  });

  it("queryWaeGroupedClicks avoids standalone NULL in IF() and deduplicates LP clicks accurately", async () => {
    // Unit-check LP aggregation edge cases directly.
    expect(computeWaeLpClicks({ lp_distinct_raw: 0, lp_has_empty: 0, lp_rows: 0, lp_weighted: 0 })).toBe(0);
    expect(computeWaeLpClicks({ lp_distinct_raw: 1, lp_has_empty: 1, lp_rows: 0, lp_weighted: 0 })).toBe(0);
    // Clicks + 3 LP rows for 2 distinct click IDs at 10x sampling: (3 - 1) * (30 / 3) = 20.
    expect(computeWaeLpClicks({ lp_distinct_raw: 3, lp_has_empty: 1, lp_rows: 3, lp_weighted: 30 })).toBe(20);
    // LP-only group (no click rows, e.g. next-day LP visit): (2 - 0) * (3 / 3) = 2.
    expect(computeWaeLpClicks({ lp_distinct_raw: 2, lp_has_empty: 0, lp_rows: 3, lp_weighted: 3 })).toBe(2);
    // Malformed empty click ID mixed with one real LP click: (2 - 1) * (20 / 2) = 10.
    expect(computeWaeLpClicks({ lp_distinct_raw: 2, lp_has_empty: 1, lp_rows: 2, lp_weighted: 20 })).toBe(10);
    // Backward compatibility with mocked precomputed lp_clicks rows.
    expect(computeWaeLpClicks({ lp_clicks: 7 })).toBe(7);

    const capturedSql: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/analytics_engine/sql")) {
        const sql = String(init?.body ?? "");
        capturedSql.push(sql);
        if (sql.includes("GROUP BY")) {
          return Response.json({
            data: [
              // ZA: clicks + deduplicated LPs (lp_has_empty = 1)
              { k0: "ZA", clicks: 100, unique_clicks: 80, bots: 2, lp_distinct_raw: 3, lp_has_empty: 1, lp_rows: 3, lp_weighted: 30, click_cost_cents: 50 },
              // US: LP-only bucket (lp_has_empty = 0)
              { k0: "US", clicks: 0, unique_clicks: 0, bots: 0, lp_distinct_raw: 2, lp_has_empty: 0, lp_rows: 2, lp_weighted: 2, click_cost_cents: 0 },
              // FR: clicks only, no LP rows
              { k0: "FR", clicks: 10, unique_clicks: 10, bots: 0, lp_distinct_raw: 1, lp_has_empty: 1, lp_rows: 0, lp_weighted: 0, click_cost_cents: 5 },
            ],
          });
        }
        return Response.json({
          data: [
            { clicks: 110, unique_clicks: 90, bots: 2, lp_distinct_raw: 5, lp_has_empty: 1, lp_rows: 5, lp_weighted: 32, click_cost_cents: 55 },
          ],
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    try {
      const waeEnv = {
        ...env,
        CF_ACCOUNT_ID: "acct_test",
        CF_ANALYTICS_API_TOKEN: "tok_test",
        CLICKS_AE_DATASET: "capve_clicks",
      } as Env;

      const camp = await queryWaeGroupedClicks(waeEnv, "prg_test", "campaign", 1_700_000_000_000, 1_700_086_400_000, 0);
      expect(camp.get("prg_test")?.lp_clicks).toBe(Math.round(4 * (32 / 5)));

      const byCountry = await queryWaeGroupedClicks(waeEnv, "prg_test", "country", 1_700_000_000_000, 1_700_086_400_000, 0);
      expect(byCountry.get("ZA")?.lp_clicks).toBe(20);
      expect(byCountry.get("US")?.lp_clicks).toBe(2);
      expect(byCountry.get("FR")?.lp_clicks).toBe(0);

      expect(capturedSql.length).toBe(2);
      for (const sql of capturedSql) {
        expect(sql).not.toMatch(/\bNULL\b/i);
        expect(sql).toContain("COUNT(DISTINCT if(double5 > 0, blob17, '')) AS lp_distinct_raw");
        expect(sql).toContain("MAX(if(double5 <= 0 OR blob17 = '', 1, 0)) AS lp_has_empty");
      }
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("queryWaeSql accepts distributed rows_before_limit_at_least > data.length while rejecting errors or mismatched rows", async () => {
    const waeEnv = {
      ...env,
      CF_ACCOUNT_ID: "acct_test",
      CF_ANALYTICS_API_TOKEN: "tok_test",
      CLICKS_AE_DATASET: "capve_clicks",
    } as Env;

    const responses: Array<Record<string, unknown>> = [
      // Cloudflare WAE can report rows_before_limit_at_least > data.length on un-limited aggregates.
      {
        data: [{ clicks: 42, unique_clicks: 30, bots: 0, lp_distinct_raw: 1, lp_has_empty: 1, lp_rows: 0, lp_weighted: 0, click_cost_cents: 12 }],
        rows: 1,
        rows_before_limit_at_least: 64,
      },
      // Explicit errors array must still throw with error details.
      {
        data: [],
        errors: [{ message: "Query exceeded memory limit" }],
      },
      // Mismatched payload.rows vs data.length must still throw.
      {
        data: [{ clicks: 1 }],
        rows: 2,
      },
    ];
    let idx = 0;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/analytics_engine/sql")) {
        return Response.json(responses[idx++] ?? { data: [] });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    try {
      const camp = await queryWaeGroupedClicks(waeEnv, "prg_test", "campaign", 1_700_000_000_000, 1_700_086_400_000, 0);
      expect(camp.get("prg_test")?.clicks).toBe(42);

      await expect(
        queryWaeGroupedClicks(waeEnv, "prg_test", "campaign", 1_700_000_000_000, 1_700_086_400_000, 0),
      ).rejects.toThrow("Query exceeded memory limit");

      await expect(
        queryWaeGroupedClicks(waeEnv, "prg_test", "campaign", 1_700_000_000_000, 1_700_086_400_000, 0),
      ).rejects.toThrow("Incomplete WAE SQL result: expected 2 rows, got 1");
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("queryWaeClickLog orders by SELECT aliases created_at and id for WAE SQL compatibility", async () => {
    const waeEnv = {
      ...env,
      CF_ACCOUNT_ID: "acct_test",
      CF_ANALYTICS_API_TOKEN: "tok_test",
      CLICKS_AE_DATASET: "capve_clicks",
    } as Env;

    let capturedSql = "";
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/analytics_engine/sql")) {
        capturedSql = String(init?.body ?? "");
        return Response.json({
          data: [
            {
              id: "clk_w_test_1",
              affiliate_id: "aff_1",
              offer_id: "off_1",
              lander_id: "",
              path_id: "pth_1",
              raw_meta: JSON.stringify({ ip: "192.0.2.10", ua: "TestUA" }),
              created_at: 1_700_000_001_000,
            },
          ],
          rows: 1,
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    try {
      const rows = await queryWaeClickLog(waeEnv, "prg_test", {
        from: 1_700_000_000_000,
        to: 1_700_086_400_000,
        limit: 10,
        offset: 0,
      });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        id: "clk_w_test_1",
        affiliate_id: "aff_1",
        offer_id: "off_1",
        lander_id: null,
        path_id: "pth_1",
        ip: "192.0.2.10",
        user_agent: "TestUA",
        created_at: 1_700_000_001_000,
      });
      expect(capturedSql).toContain("ORDER BY created_at DESC, id DESC");
      expect(capturedSql).not.toContain("ORDER BY double1");

      // Also verify visiblePoints uses its SELECT alias `point_id` in GROUP BY.
      capturedSql = "";
      const seen = await visiblePoints(waeEnv, { id: "b1", points: 2, sent_at: 1 });
      expect(seen.size).toBe(0);
      expect(capturedSql).toContain("GROUP BY point_id");
      expect(capturedSql).not.toContain("GROUP BY blob17");
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("D1_ARCHIVE_AFTER_DAYS=0 and D1_PRUNE_AFTER_DAYS=0 drain yesterday and pre-cutover cutover-day D1 clicks without losing history", async () => {
    const s = await seedOwnerAndCampaign("zero-day-drain");
    const day0 = "2026-06-09"; // yesterday relative to cutover
    const day1 = "2026-06-10"; // cutover day
    const day0At = Date.parse(`${day0}T10:00:00Z`);
    const day1PreAt = Date.parse(`${day1}T08:00:00Z`);
    const cutoverAt = Date.parse(`${day1}T12:00:00Z`);
    const day1PostAt = Date.parse(`${day1}T13:00:00Z`);
    const nowSameDay = Date.parse(`${day1}T14:00:00Z`);
    const nextDayAfterGrace = Date.parse("2026-06-11T02:00:00Z");

    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO clicks (id, program_id, affiliate_id, country, cost_cents, is_bot, is_unique, created_at)
         VALUES ('clk_z_y1', ?, ?, 'ZA', 10, 0, 1, ?)`,
      ).bind(s.programId, s.affId, day0At),
      env.DB.prepare(
        `INSERT INTO clicks (id, program_id, affiliate_id, country, cost_cents, is_bot, is_unique, created_at)
         VALUES ('clk_z_c1', ?, ?, 'ZA', 20, 0, 1, ?)`,
      ).bind(s.programId, s.affId, day1PreAt),
      env.DB.prepare(
        `INSERT INTO clicks (id, program_id, affiliate_id, country, cost_cents, is_bot, is_unique, created_at)
         VALUES ('clk_z_conv', ?, ?, 'ZA', 30, 0, 1, ?)`,
      ).bind(s.programId, s.affId, day1PreAt + 1000),
      env.DB.prepare(
        `INSERT INTO conversions (id, program_id, affiliate_id, order_id, click_id, status, amount_cents, created_at)
         VALUES ('cnv_z_1', ?, ?, 'ord_z_1', 'clk_z_conv', 'approved', 500, ?)`,
      ).bind(s.programId, s.affId, day1PreAt + 2000),
    ]);
    await ensureWaeCutoverAt(env.DB, cutoverAt);

    const storage = {
      ...env,
      CLICK_STORAGE_MODE: "wae",
      CF_ACCOUNT_ID: "acct_z",
      CF_ANALYTICS_API_TOKEN: "tok_z",
      CLICKS_AE_DATASET: "capve_clicks",
      CLICKS_AE: { writeDataPoint() {} },
      CLICK_HOT_DAYS: "90",
      D1_ARCHIVE_AFTER_DAYS: "0",
      D1_PRUNE_AFTER_DAYS: "0",
    } as unknown as Env;

    // 1. Archive both yesterday (2026-06-09) and cutover day pre-cutover slice (2026-06-10).
    const arch = await archiveD1ClicksToR2(storage, { now: nowSameDay });
    expect(arch.archivedDays).toBe(2);
    expect(arch.archivedClicks).toBe(3);

    // Insert a post-cutover fallback D1 click AFTER publication and BEFORE pruning to prove
    // bounded pre-cutover pruning never deletes it and read planning keeps it visible.
    const fallbackAt = cutoverAt + 120_000;
    await env.DB.prepare(
      `INSERT INTO clicks (id, program_id, affiliate_id, country, cost_cents, is_bot, is_unique, created_at)
       VALUES ('clk_z_fb1', ?, ?, 'ZA', 15, 0, 1, ?)`,
    ).bind(s.programId, s.affId, fallbackAt).run();

    // 2. Prune non-converted pre-cutover D1 clicks on both days after grace window;
    //    both the converted click and the post-cutover fallback click stay in D1.
    const pruned = await pruneArchivedD1Clicks(storage, { now: nowSameDay + 120_000, pruneGraceMs: 60_000 });
    expect(pruned.prunedClicks).toBe(2);
    expect(pruned.finalizedDays).toBe(2);
    const remainingIds = (
      await env.DB.prepare("SELECT id FROM clicks WHERE program_id = ? ORDER BY id").bind(s.programId).all<{ id: string }>()
    ).results.map((r) => r.id);
    expect(remainingIds).toEqual(["clk_z_conv", "clk_z_fb1"]);

    // 3. Plan for cutover day reads pre-cutover from R2 + post-cutover from WAE + post-cutover
    //    fallback click from D1, with ZERO pre-cutover D1 reads.
    const { loadTieredClickPlan } = await import("../worker/lib/click-query");
    const plan = await loadTieredClickPlan(storage, [s.programId], new Map(), {
      from: Date.parse(`${day0}T00:00:00Z`),
      to: nowSameDay,
      now: nowSameDay + 120_000,
    });
    const part = plan.byProgram.get(s.programId)!;
    expect(part.d1Ranges).toEqual([{ from: fallbackAt, to: fallbackAt }]);
    expect(part.r2Days.map((d) => `${d.day}:${d.source}`)).toEqual([`${day0}:d1`, `${day1}:d1`]);
    expect(part.waeRanges).toEqual([{ from: cutoverAt, to: nowSameDay }]);

    // 4. Next day after indexing grace, archiveWaeDaysToR2 upgrades cutover day from 'd1' -> 'wae',
    //    preserving pruned pre-cutover clicks from R2 + post-cutover fallback click + WAE click.
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/analytics_engine/sql")) {
        const sql = String(init?.body ?? "");
        if (sql.includes("GROUP BY program_id, day")) {
          return Response.json({ data: [{ program_id: s.programId, day: day1 }], rows: 1 });
        }
        if (sql.includes("blob1 = 'click'")) {
          return Response.json({
            data: [
              {
                blob2: s.affId, blob3: "", blob4: "", blob5: "", blob6: "", blob7: "",
                blob8: "ZA", blob9: "mobile", blob10: "iOS", blob11: "Safari",
                blob12: "", blob13: "", blob14: "", blob15: "", blob16: "",
                blob17: "clk_w_z_post1", blob18: "", blob19: "", blob20: "",
                double1: day1PostAt, double3: 1, double4: 0, double6: 25, double7: 0, double9: 0,
                sample_interval: 1,
              },
            ],
            rows: 1,
          });
        }
        return Response.json({ data: [], rows: 0 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    try {
      const waeArch = await archiveWaeDaysToR2(storage, { now: nextDayAfterGrace });
      expect(waeArch.archivedDays).toBe(1);
      expect(waeArch.failedDays).toBe(0);
      const manifest = await env.DB.prepare(
        "SELECT source, clicks_count, pruned_at FROM click_archive_days WHERE program_id = ? AND day = ?",
      ).bind(s.programId, day1).first<{ source: string; clicks_count: number; pruned_at: number | null }>();
      expect(manifest?.source).toBe("wae");
      // 2 pre-cutover clicks (from pruned R2) + 1 post-cutover fallback D1 click + 1 WAE click = 4!
      expect(manifest?.clicks_count).toBe(4);
      // Still null because clk_z_fb1 was a new unpruned live D1 row!
      expect(manifest?.pruned_at).toBeNull();

      // 5. After upgrading to `source = 'wae'`, planner MUST still read the unified R2 archive
      //    (even inside the 88-day WAE hot window) and exclude both D1 and WAE for day1 so
      //    pruned pre-cutover clicks remain readable without double-counting WAE or clk_z_fb1.
      const postUpgradePlan = await loadTieredClickPlan(storage, [s.programId], new Map(), {
        from: Date.parse(`${day0}T00:00:00Z`),
        to: nextDayAfterGrace,
        now: nextDayAfterGrace,
      });
      const postPart = postUpgradePlan.byProgram.get(s.programId)!;
      expect(postPart.d1Ranges).toEqual([]);
      expect(postPart.r2Days.map((d) => `${d.day}:${d.source}`)).toEqual([`${day0}:d1`, `${day1}:wae`]);
      expect(postPart.waeRanges).toEqual([{ from: Date.parse("2026-06-11T00:00:00Z"), to: nextDayAfterGrace }]);

      // Verify grouped report actually reads all 5 clicks across day0 (1) + day1 (4) with zero loss!
      const grouped = await queryTieredExtraGroupedClicks(storage, s.userId, postUpgradePlan, "country", { tz_offset_minutes: 0 });
      const zaRow = grouped.find((g) => g.programId === s.programId)?.rows.find((r) => r.k === "ZA");
      expect(zaRow?.clicks).toBe(5);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
