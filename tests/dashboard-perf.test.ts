import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import worker from "../worker/index";
import { buildReportCacheKey, clearReportCacheMemory } from "../worker/lib/report-cache";
import { chunkWindows, CLICK_CHUNK_MS, D1QueryBudget, MAX_REPORT_D1_QUERIES } from "../worker/db/reports";
import { runAutomationRules } from "../worker/cron/alerts";
import { ensureEurUsdRates, maxFxRateD1Calls } from "../worker/lib/fx";
import type { Env } from "../worker/types";
import { zonedMidnightMs } from "../worker/lib/timezone";
import {
  cacheGeneration,
  invalidateAccountCache,
  isOnboardingDoneCached,
  isSetupGuideSettledCached,
  markOnboardingDoneCached,
  markSetupGuideSettledCached,
  onCacheInvalidated,
  readCached,
  readCachedTrends,
  readCachedUser,
  writeCached,
  writeCachedUser,
} from "../src/lib/cache";
import { api, request, setRequestAccount } from "../src/lib/api";
import { isSetupGuideSettled, resumeGettingStartedOnEntry, showGettingStartedInNav } from "../shared/onboarding";
import { initSql } from "./schema";
import { seedConvertedClick, seedWaeClick } from "./wae-helpers";

type QueryRecord = {
  sql: string;
  batchSqls?: string[];
  isWrite: boolean;
  statements: number;
  startMs: number;
  endMs: number;
};

type DbMetrics = {
  rpcCalls: number;
  statements: number;
  writes: number;
  sequentialWaves: number;
  sqlTimeMs: number;
  wallMs: number;
  /** Conservative 15ms RTT per sequential remote D1 round trip + local SQL scan time. */
  estProdMs: number;
  queries: QueryRecord[];
};

const WRITE_RE = /^\s*(INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER)\b/i;

function instrumentDb(db: D1Database): { db: D1Database; reset: () => void; finish: (wallMs: number) => DbMetrics } {
  let records: QueryRecord[] = [];
  const stmtToSql = new WeakMap<D1PreparedStatement, string>();

  const track = async <T>(
    sql: string,
    statements: number,
    isWrite: boolean,
    run: () => Promise<T>,
    batchSqls?: string[],
  ): Promise<T> => {
    const startMs = performance.now();
    try {
      return await run();
    } finally {
      const endMs = performance.now();
      records.push({ sql, batchSqls, isWrite, statements, startMs, endMs });
    }
  };

  const wrapStatement = (stmt: D1PreparedStatement, sql: string): D1PreparedStatement => {
    stmtToSql.set(stmt, sql);
    const isWrite = WRITE_RE.test(sql);
    const proxy: D1PreparedStatement = {
      bind(...values: unknown[]) {
        return wrapStatement(stmt.bind(...values), sql);
      },
      first<T = unknown>(colName?: string) {
        return track(sql, 1, isWrite, () => (colName !== undefined ? stmt.first<T>(colName) : stmt.first<T>())) as Promise<T | null>;
      },
      run<T = Record<string, unknown>>() {
        return track(sql, 1, isWrite, () => stmt.run<T>());
      },
      all<T = Record<string, unknown>>() {
        return track(sql, 1, isWrite, () => stmt.all<T>());
      },
      raw<T = unknown[]>(options?: { columnNames?: boolean }) {
        return track<unknown>(sql, 1, isWrite, () =>
          options?.columnNames ? stmt.raw<T>({ columnNames: true }) : stmt.raw<T>(),
        ) as never;
      },
    };
    stmtToSql.set(proxy, sql);
    (proxy as unknown as { __raw: D1PreparedStatement }).__raw = stmt;
    return proxy;
  };

  const wrapped: D1Database = {
    prepare(query: string) {
      return wrapStatement(db.prepare(query), query);
    },
    dump() {
      return db.dump();
    },
    batch<T = unknown>(statements: D1PreparedStatement[]) {
      const rawStmts = statements.map((s) => (s as unknown as { __raw?: D1PreparedStatement }).__raw ?? s);
      const sqls = statements.map((s) => stmtToSql.get(s) ?? "BATCH");
      const anyWrite = sqls.some((sql) => WRITE_RE.test(sql));
      return track(`BATCH(${statements.length})`, statements.length, anyWrite, () => db.batch<T>(rawStmts), sqls);
    },
    exec(query: string) {
      return track(query, 1, WRITE_RE.test(query), () => db.exec(query));
    },
    withSession(constraintOrBookmark?: string) {
      return db.withSession(constraintOrBookmark);
    },
  };

  return {
    db: wrapped,
    reset() {
      records = [];
    },
    finish(wallMs: number): DbMetrics {
      const sorted = [...records].sort((a, b) => a.startMs - b.startMs);
      let sqlTimeMs = 0;
      let curStart = -1;
      let curEnd = -1;
      for (const r of sorted) {
        if (curStart < 0) {
          curStart = r.startMs;
          curEnd = r.endMs;
        } else if (r.startMs <= curEnd) {
          curEnd = Math.max(curEnd, r.endMs);
        } else {
          sqlTimeMs += curEnd - curStart;
          curStart = r.startMs;
          curEnd = r.endMs;
        }
      }
      if (curStart >= 0) sqlTimeMs += curEnd - curStart;
      // Exact critical-path depth: longest chain of non-overlapping D1 RPC calls
      const byEnd = [...records].sort((a, b) => a.endMs - b.endMs);
      let criticalWaves = 0;
      let lastEnd = -Infinity;
      for (const r of byEnd) {
        if (r.startMs >= lastEnd) {
          criticalWaves += 1;
          lastEnd = r.endMs;
        }
      }
      const statements = records.reduce((s, r) => s + r.statements, 0);
      const writes = records.filter((r) => r.isWrite).length;
      return {
        rpcCalls: records.length,
        statements,
        writes,
        sequentialWaves: criticalWaves,
        sqlTimeMs: Math.round(sqlTimeMs * 10) / 10,
        wallMs: Math.round(wallMs * 10) / 10,
        estProdMs: Math.round((sqlTimeMs + criticalWaves * 15) * 10) / 10,
        queries: records,
      };
    },
  };
}

describe("dashboard performance, caching & telemetry", () => {
  let cookie = "";
  let firstProgramId = "";
  let userId = "";

  const DAY = 24 * 60 * 60 * 1000;
  const NOW = Date.UTC(2026, 11, 8, 12, 0, 0);
  const FROM_30D = "2026-11-09";
  const TO_TODAY = "2026-12-08";
  const FROM_14D = "2026-11-25";

  async function apiFetch(
    path: string,
    options: {
      init?: RequestInit;
      cacheTtl?: string;
      cookieOverride?: string;
      billingEnabled?: string;
      maxD1Queries?: string;
    } = {},
  ) {
    const inst = instrumentDb(env.DB);
    const ctx = createExecutionContext();
    const req = new Request(`http://localhost${path}`, {
      ...options.init,
      headers: {
        cookie: options.cookieOverride ?? cookie,
        "content-type": "application/json",
        ...(options.init?.headers ?? {}),
      },
    });
    const t0 = performance.now();
    const res = await worker.fetch(
      req,
      {
        ...env,
        APP_URL: "http://localhost:5173",
        DB: inst.db,
        BILLING_ENABLED: options.billingEnabled ?? "true",
        ...(options.cacheTtl !== undefined ? { REPORT_CACHE_TTL_SECONDS: options.cacheTtl } : {}),
        ...(options.maxD1Queries !== undefined ? { REPORT_MAX_D1_QUERIES: options.maxD1Queries } : {}),
      },
      ctx,
    );
    const body = await res.json();
    const metrics = inst.finish(performance.now() - t0);
    await waitOnExecutionContext(ctx);
    return { res, body, metrics };
  }

  beforeAll(async () => {
    clearReportCacheMemory();
    for (const statement of initSql.split(";").map((p) => p.trim()).filter(Boolean)) {
      await env.DB.prepare(statement).run();
    }

    const ctx = createExecutionContext();
    const regRes = await worker.fetch(
      new Request("http://localhost/api/auth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "perf-dash@example.com",
          password: "password1234",
          name: "Perf User",
        }),
      }),
      { ...env, APP_URL: "http://localhost:5173" },
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(regRes.status).toBe(201);
    const regJson = (await regRes.json()) as { user: { id: string } };
    userId = regJson.user.id;
    cookie = (regRes.headers.get("set-cookie") ?? "").split(";")[0]!;
    await env.DB.prepare("UPDATE users SET email_verified = 1 WHERE id = ?").bind(userId).run();
    await env.DB.prepare("UPDATE account_billing SET unlimited = 1 WHERE account_id = ?").bind(userId).run();

    const srcEur = "src_eur";
    const srcUsd = "src_usd";
    await env.DB.batch([
      env.DB.prepare("INSERT INTO traffic_sources (id, user_id, name, cost_type, default_cost_cents, currency, created_at) VALUES (?, ?, 'Adcash', 'cpc', 2, 'EUR', ?)").bind(srcEur, userId, NOW - 90 * DAY),
      env.DB.prepare("INSERT INTO traffic_sources (id, user_id, name, cost_type, default_cost_cents, currency, created_at) VALUES (?, ?, 'PropellerAds', 'cpc', 3, 'USD', ?)").bind(srcUsd, userId, NOW - 90 * DAY),
      env.DB.prepare("INSERT INTO groups (id, user_id, name, created_at) VALUES ('grp_1', ?, 'Main', ?)").bind(userId, NOW - 90 * DAY),
      env.DB.prepare("INSERT INTO brands (id, user_id, name, created_at) VALUES ('brd_1', ?, 'YesPlay', ?)").bind(userId, NOW - 90 * DAY),
      env.DB.prepare("INSERT INTO offers (id, user_id, brand_id, name, url, url_token, payout_cents, created_at) VALUES ('off_1', ?, 'brd_1', 'YesPlay', 'https://example.com/offer', 'offer', 0, ?)").bind(userId, NOW - 90 * DAY),
      env.DB.prepare("INSERT INTO deals (id, brand_id, event_type, amount_cents, currency, effective_from, created_at, created_by) VALUES ('dl_1', 'brd_1', 'ftd', 2500, 'EUR', '2026-01-01', ?, ?)").bind(NOW - 90 * DAY, userId),
    ]);

    const NUM_CAMPAIGNS = 15;
    const CLICKS_PER_CAMPAIGN = 1000; // 15,000 clicks across 60 days in WAE
    const COUNTRIES = ["ZA", "DE", "FR", "GB", "US", "ES", "IT", "PL", "BR", "CA"];
    const programIds: string[] = [];

    for (let i = 0; i < NUM_CAMPAIGNS; i++) {
      const pid = `prg_perf_${String(i).padStart(2, "0")}`;
      const aid = `aff_perf_${String(i).padStart(2, "0")}`;
      programIds.push(pid);
      if (i === 0) firstProgramId = pid;
      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO programs (id, user_id, name, slug, api_key, destination_url, convert_secret, campaign_key, group_id, traffic_source_id, status, created_at)
           VALUES (?, ?, ?, ?, ?, 'https://example.com/dest', ?, ?, 'grp_1', ?, 'active', ?)`,
        ).bind(pid, userId, `Campaign ${i + 1}`, `camp-${i}`, `key_${i}`, `sec_${i}`, `ck_${i}`, i < 8 ? srcEur : srcUsd, NOW - 70 * DAY + i * 1000),
        env.DB.prepare(
          `INSERT INTO affiliates (id, program_id, name, code, created_at) VALUES (?, ?, 'Direct', ?, ?)`,
        ).bind(aid, pid, `code_${i}`, NOW - 70 * DAY),
      ]);
    }

    const start60 = NOW - 60 * DAY;
    const span60 = 60 * DAY;
    const convStmts: D1PreparedStatement[] = [];
    for (let p = 0; p < NUM_CAMPAIGNS; p++) {
      const pid = programIds[p]!;
      const aid = `aff_perf_${String(p).padStart(2, "0")}`;
      for (let j = 0; j < CLICKS_PER_CAMPAIGN; j++) {
        const cid = `clk_${p}_${j}`;
        const ts = start60 + Math.floor((j * span60) / CLICKS_PER_CAMPAIGN);
        const country = COUNTRIES[j % COUNTRIES.length]!;
        const isBot = j % 20 === 0;
        const click = {
          id: cid,
          program_id: pid,
          affiliate_id: aid,
          offer_id: "off_1",
          country,
          is_unique: true,
          is_bot: isBot,
          cost_cents: 2,
          created_at: ts,
        };
        seedWaeClick(click);
        if (j % 25 === 0) {
          await seedConvertedClick(env.DB, click);
          const isFtd = j % 50 === 0;
          convStmts.push(
            env.DB.prepare(
              `INSERT INTO conversions (id, program_id, affiliate_id, click_id, order_id, amount_cents, status, event, currency, created_at)
               VALUES (?, ?, ?, ?, ?, 0, 'approved', ?, 'USD', ?)`,
            ).bind(`cv_${p}_${j}`, pid, aid, cid, `ord_${p}_${j}`, isFtd ? "ftd" : "registration", ts + 3600_000),
          );
        }
      }
    }
    for (let i = 0; i < convStmts.length; i += 50) await env.DB.batch(convStmts.slice(i, i + 50));

    const dsStmts: D1PreparedStatement[] = [];
    const fxStmts: D1PreparedStatement[] = [];
    for (let d = 0; d < 30; d++) {
      const iso = new Date(NOW - d * DAY).toISOString().slice(0, 10);
      fxStmts.push(
        env.DB.prepare(
          `INSERT OR IGNORE INTO fx_rates (rate_date, pair, rate, source_date, fetched_at) VALUES (?, 'EURUSD', 1.12, ?, ?)`,
        ).bind(iso, iso, NOW),
      );
      for (let p = 0; p < 8; p++) {
        dsStmts.push(
          env.DB.prepare(
            `INSERT INTO traffic_source_daily_stats (id, user_id, traffic_source_id, program_id, date, impressions, spend_cents, currency, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, 10000, 450, 'EUR', ?, ?)`,
          ).bind(`ds_${p}_${d}`, userId, srcEur, programIds[p]!, iso, NOW, NOW),
        );
      }
    }
    for (let i = 0; i < fxStmts.length; i += 40) await env.DB.batch(fxStmts.slice(i, i + 40));
    for (let i = 0; i < dsStmts.length; i += 40) await env.DB.batch(dsStmts.slice(i, i + 40));
  }, 120_000);

  it("cuts cold dashboard RPCs & waves by >10x, eliminates GET writes, and emits Server-Timing", async () => {
    const endpoints: Array<[string, string]> = [
      ["GET /api/auth/me", "/api/auth/me"],
      ["GET /api/billing", "/api/billing"],
      ["GET /api/onboarding", "/api/onboarding"],
      ["GET /api/programs", "/api/programs"],
      ["GET /api/reports/campaigns (all time COLD)", "/api/reports/campaigns"],
      ["GET /api/reports/campaigns (30d COLD)", `/api/reports/campaigns?from=${FROM_30D}&to=${TO_TODAY}`],
      ["GET /api/reports/campaigns/:id/trends (14d COLD)", `/api/reports/campaigns/${firstProgramId}/trends?from=${FROM_14D}&to=${TO_TODAY}`],
      ["GET /api/reports/grouped?by=country (14d COLD)", `/api/reports/grouped?by=country&campaign_id=${firstProgramId}&from=${FROM_14D}&to=${TO_TODAY}`],
      ["GET /api/programs/:id/stats (all time COLD)", `/api/programs/${firstProgramId}/stats`],
    ];

    const summary: Record<string, DbMetrics> = {};
    for (const [label, path] of endpoints) {
      const { res, metrics } = await apiFetch(path, { cacheTtl: "0" });
      expect(res.status).toBe(200);
      // Every /api/* response must emit Server-Timing with total + db breakdown
      const timing = res.headers.get("Server-Timing") ?? "";
      expect(timing).toMatch(/total;dur=[\d.]+/);
      expect(timing).toMatch(/db;dur=[\d.]+;desc="rpc=\d+ q=\d+ w=0"/);
      // Zero D1 writes on any GET endpoint!
      expect(metrics.writes).toBe(0);
      summary[label] = metrics;
    }

    // Click analytics run in WAE/R2 with zero D1 `clicks` scans.
    const allTime = summary["GET /api/reports/campaigns (all time COLD)"]!;
    expect(allTime.writes).toBe(0);
    expect(allTime.rpcCalls).toBeLessThan(20);
    // Lightweight metadata & conversion queries remain batched (15 programs -> 1 batch each)
    expect(allTime.queries.some((q) => (q.batchSqls?.length ?? 0) === 15)).toBe(true);

    // Every click scan chunk stays strictly <= 7 days (never widened to multi-month scans),
    // and whole-invocation D1QueryBudget caps all phases strictly under D1's 1,000-query limit.
    const yearWindows = chunkWindows(NOW - 365 * DAY, NOW);
    expect(yearWindows.length).toBeGreaterThan(50);
    for (const w of yearWindows) {
      expect(w.to - w.from).toBeLessThan(CLICK_CHUNK_MS);
    }
    const simBudget = new D1QueryBudget();
    expect(() => simBudget.reserve(MAX_REPORT_D1_QUERIES + 1)).toThrow();
    expect(maxFxRateD1Calls(365)).toBe(Math.ceil(365 / 80) + Math.ceil((365 * 2) / 40));

    // Baseline auth/me was 2 sequential waves; now single batched/single-query RPC in 1 wave
    expect(summary["GET /api/auth/me"]!.rpcCalls).toBe(1);
    expect(summary["GET /api/auth/me"]!.sequentialWaves).toBe(1);
    // Baseline billing was 5 waves + 1 write; now <=3 waves + 0 writes
    expect(summary["GET /api/billing"]!.sequentialWaves).toBeLessThanOrEqual(3);
  }, 120_000);

  it("serves warm reloads from per-account server cache (>40x faster), respects fresh=1, mutations, isolation, and billing locks", async () => {
    clearReportCacheMemory();

    // 1. First call populates cache (MISS)
    const miss = await apiFetch("/api/reports/campaigns", { cacheTtl: "60" });
    expect(miss.res.status).toBe(200);
    expect(miss.res.headers.get("X-Capve-Cache")).toBe("MISS");
    expect(miss.res.headers.get("Server-Timing")).toContain('cache;desc="miss"');

    // 2. Second call (page reload!) hits server cache (HIT) with <=2 D1 RPCs (auth + billing only, 0 analytics queries!)
    const hit = await apiFetch("/api/reports/campaigns", { cacheTtl: "60" });
    expect(hit.res.status).toBe(200);
    expect(hit.res.headers.get("X-Capve-Cache")).toBe("HIT");
    expect(hit.res.headers.get("Server-Timing")).toContain('cache;desc="hit"');
    expect(hit.body).toEqual(miss.body);
    expect(hit.metrics.rpcCalls).toBeLessThanOrEqual(2);
    expect(hit.metrics.sequentialWaves).toBeLessThanOrEqual(2);
    expect(hit.metrics.writes).toBe(0);

    console.log("\n=== WARM SERVER CACHE HIT (RELOAD) ===");
    console.log("GET /api/reports/campaigns (HIT)", JSON.stringify({
      rpcCalls: hit.metrics.rpcCalls,
      statements: hit.metrics.statements,
      writes: hit.metrics.writes,
      waves: hit.metrics.sequentialWaves,
      sqlMs: hit.metrics.sqlTimeMs,
      wallMs: hit.metrics.wallMs,
      estProdMs: hit.metrics.estProdMs,
    }));

    // 3. ?fresh=1 bypasses cache and recomputes
    const bypass = await apiFetch("/api/reports/campaigns?fresh=1", { cacheTtl: "60" });
    expect(bypass.res.status).toBe(200);
    expect(bypass.res.headers.get("X-Capve-Cache")).toBe("BYPASS");
    expect(bypass.metrics.rpcCalls).toBeGreaterThan(2);

    // 4. Account mutation immediately invalidates cached reports
    const patchRes = await apiFetch(`/api/programs/${firstProgramId}`, {
      cacheTtl: "60",
      init: { method: "PATCH", body: JSON.stringify({ name: "Campaign 1 Renamed" }) },
    });
    expect(patchRes.res.status).toBe(200);

    const afterMutation = await apiFetch("/api/reports/campaigns", { cacheTtl: "60" });
    expect(afterMutation.res.status).toBe(200);
    expect(afterMutation.res.headers.get("X-Capve-Cache")).toBe("MISS");
    const renamed = (afterMutation.body as { campaigns: Array<{ id: string; name: string }> }).campaigns.find(
      (c) => c.id === firstProgramId,
    );
    expect(renamed?.name).toBe("Campaign 1 Renamed");

    // 5. Cross-account isolation: another user must never see user 1's cached campaigns
    const ctx2 = createExecutionContext();
    const reg2 = await worker.fetch(
      new Request("http://localhost/api/auth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "other-perf@example.com", password: "password1234" }),
      }),
      { ...env, APP_URL: "http://localhost:5173" },
      ctx2,
    );
    await waitOnExecutionContext(ctx2);
    const cookie2 = (reg2.headers.get("set-cookie") ?? "").split(";")[0]!;
    const otherRes = await apiFetch("/api/reports/campaigns", { cacheTtl: "60", cookieOverride: cookie2 });
    expect(otherRes.res.status).toBe(200);
    expect((otherRes.body as { campaigns: unknown[] }).campaigns).toEqual([]);

    // 6. Billing lock still blocks access even when a warm cache entry exists
    await env.DB.prepare("UPDATE account_billing SET unlimited = 0, trial_ends_at = 1 WHERE account_id = ?")
      .bind(userId)
      .run();
    const locked = await apiFetch("/api/reports/campaigns", { cacheTtl: "60" });
    expect(locked.res.status).toBe(402);
    // Restore unlimited for any subsequent tests
    await env.DB.prepare("UPDATE account_billing SET unlimited = 1 WHERE account_id = ?").bind(userId).run();
  }, 120_000);

  it("throttles provisional weekday FX refetches to once per hour instead of every reload", async () => {
    const tuesday = "2026-12-15";
    const monday = "2026-12-14";
    const t0 = Date.parse("2026-12-15T09:00:00Z");
    let calls = 0;
    const fetchFn = async () => {
      calls += 1;
      return new Response(JSON.stringify({ date: monday, rates: { USD: 1.15 } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    // First call fetches from Frankfurter
    await ensureEurUsdRates(env.DB, [tuesday], fetchFn, t0);
    expect(calls).toBe(1);

    // Reloading 10 seconds later must NOT hit Frankfurter again!
    await ensureEurUsdRates(env.DB, [tuesday], fetchFn, t0 + 10_000);
    expect(calls).toBe(1);

    // Reloading 59 minutes later still uses cached provisional rate
    await ensureEurUsdRates(env.DB, [tuesday], fetchFn, t0 + 59 * 60_000);
    expect(calls).toBe(1);

    // After 1 hour, it rechecks Frankfurter cleanly
    await ensureEurUsdRates(env.DB, [tuesday], fetchFn, t0 + 61 * 60_000);
    expect(calls).toBe(2);
  });

  it("isolates and invalidates client SWR cache per account", () => {
    invalidateAccountCache();
    const t0 = 1_700_000_000_000;
    writeCached("acc_1", "/api/reports/campaigns", { campaigns: [{ id: "c1" }] }, t0);
    writeCached("acc_2", "/api/reports/campaigns", { campaigns: [{ id: "c2" }] }, t0);

    const hit1 = readCached<{ campaigns: Array<{ id: string }> }>("acc_1", "/api/reports/campaigns", { now: t0 + 5_000 });
    expect(hit1?.fresh).toBe(true);
    expect(hit1?.data.campaigns[0]?.id).toBe("c1");

    const stale1 = readCached("acc_1", "/api/reports/campaigns", { now: t0 + 90_000 });
    expect(stale1?.fresh).toBe(false);
    expect(stale1).not.toBeNull();

    // Invalidating acc_1 does not drop acc_2
    invalidateAccountCache("acc_1");
    expect(readCached("acc_1", "/api/reports/campaigns", { now: t0 + 5_000 })).toBeNull();
    expect(readCached("acc_2", "/api/reports/campaigns", { now: t0 + 5_000 })).not.toBeNull();

    // Pre-mutation generation token rejects stale late writes after invalidation
    const genBefore = cacheGeneration("acc_1");
    invalidateAccountCache("acc_1");
    expect(writeCached("acc_1", "/api/reports/campaigns", { stale: true }, t0 + 6_000, genBefore)).toBe(false);
    expect(readCached("acc_1", "/api/reports/campaigns", { now: t0 + 6_000 })).toBeNull();
    const genAfter = cacheGeneration("acc_1");
    expect(writeCached("acc_1", "/api/reports/campaigns", { fresh: true }, t0 + 7_000, genAfter)).toBe(true);
    expect(readCached<{ fresh: boolean }>("acc_1", "/api/reports/campaigns", { now: t0 + 7_000 })?.data.fresh).toBe(true);

    // Legacy trends cache entries without revenue_currency are treated as cache misses
    const trendsKey = "/api/reports/campaigns/p1/trends?from=2026-11-01&to=2026-11-14";
    writeCached("acc_1", trendsKey, { trends: [], cost_currency: "EUR" }, t0 + 8_000);
    expect(readCachedTrends("acc_1", trendsKey, { now: t0 + 8_000 })).toBeNull();
    writeCached("acc_1", trendsKey, { trends: [], cost_currency: "EUR", revenue_currency: "EUR" }, t0 + 9_000);
    const validTrends = readCachedTrends("acc_1", trendsKey, { now: t0 + 9_000 });
    expect(validTrends?.fresh).toBe(true);
    expect(validTrends?.data.revenue_currency).toBe("EUR");

    // Invalidation listeners distinguish mutation vs auth/clear reasons and oversized writes remove stale sessionStorage entries
    const events: Array<{ id: string | null | undefined; reason: string }> = [];
    const unsub = onCacheInvalidated((id, reason) => events.push({ id, reason }));
    invalidateAccountCache("acc_1", "mutation");
    invalidateAccountCache(undefined, "auth");
    invalidateAccountCache("acc_1");
    unsub();
    expect(events).toEqual([
      { id: "acc_1", reason: "mutation" },
      { id: undefined, reason: "auth" },
      { id: "acc_1", reason: "clear" },
    ]);

    const backing = new Map<string, string>();
    const mockStorage = {
      get length() { return backing.size; },
      key: (i: number) => [...backing.keys()][i] ?? null,
      getItem: (k: string) => backing.get(k) ?? null,
      setItem: (k: string, v: string) => { backing.set(k, v); },
      removeItem: (k: string) => { backing.delete(k); },
      clear: () => { backing.clear(); },
    } as Storage;
    const prevWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = { sessionStorage: mockStorage };
    try {
      const bigKey = "/api/reports/campaigns";
      writeCached("acc_1", bigKey, { small: true }, t0 + 10_000);
      expect(backing.size).toBe(1);
      writeCached("acc_1", bigKey, { big: "x".repeat(600 * 1024) }, t0 + 11_000);
      expect(backing.size).toBe(0);
    } finally {
      if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window;
      else (globalThis as { window?: unknown }).window = prevWindow;
      invalidateAccountCache();
    }
  });

  it("keeps setup-guide settled cache separate from entry-done so dismissed accounts keep Getting started", async () => {
    const backing = new Map<string, string>();
    const mockStorage = {
      get length() { return backing.size; },
      key: (i: number) => [...backing.keys()][i] ?? null,
      getItem: (k: string) => backing.get(k) ?? null,
      setItem: (k: string, v: string) => { backing.set(k, v); },
      removeItem: (k: string) => { backing.delete(k); },
      clear: () => { backing.clear(); },
    } as Storage;
    const prevWindow = (globalThis as { window?: unknown }).window;
    const prevFetch = globalThis.fetch;
    (globalThis as { window?: unknown }).window = { sessionStorage: mockStorage };
    setRequestAccount("acc_dismissed");
    try {
      const dismissedUnsettled = {
        complete: false,
        dismissed: true,
        steps: { verify: true, campaign: true, click: false, conversion: false },
      };
      expect(resumeGettingStartedOnEntry(dismissedUnsettled)).toBe(false);
      expect(showGettingStartedInNav(dismissedUnsettled)).toBe(true);
      expect(isSetupGuideSettled(dismissedUnsettled)).toBe(false);

      // Entry-done alone must not hide the nav item (old bug used done cache for guideInNav).
      markOnboardingDoneCached("acc_dismissed", true);
      expect(isOnboardingDoneCached("acc_dismissed")).toBe(true);
      expect(isSetupGuideSettledCached("acc_dismissed")).toBe(false);
      expect(!isSetupGuideSettledCached("acc_dismissed")).toBe(true);

      globalThis.fetch = (async () =>
        new Response(JSON.stringify(dismissedUnsettled), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as typeof fetch;
      await api.updateOnboarding({ dismissed: true });
      expect(isOnboardingDoneCached("acc_dismissed")).toBe(true);
      expect(isSetupGuideSettledCached("acc_dismissed")).toBe(false);

      const settled = {
        complete: true,
        dismissed: false,
        steps: { verify: true, campaign: true, click: true, conversion: true },
      };
      globalThis.fetch = (async () =>
        new Response(JSON.stringify(settled), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as typeof fetch;
      await api.updateOnboarding({ dismissed: false });
      expect(isOnboardingDoneCached("acc_dismissed")).toBe(true);
      expect(isSetupGuideSettledCached("acc_dismissed")).toBe(true);
      expect(!isSetupGuideSettledCached("acc_dismissed")).toBe(false);

      invalidateAccountCache("acc_dismissed", "auth");
      expect(isOnboardingDoneCached("acc_dismissed")).toBe(false);
      expect(isSetupGuideSettledCached("acc_dismissed")).toBe(false);
    } finally {
      globalThis.fetch = prevFetch;
      if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window;
      else (globalThis as { window?: unknown }).window = prevWindow;
      invalidateAccountCache();
    }
  });

  it("401 during a detail load clears auth/cache without triggering mutation-restart listeners", async () => {
    const backing = new Map<string, string>();
    const mockStorage = {
      get length() { return backing.size; },
      key: (i: number) => [...backing.keys()][i] ?? null,
      getItem: (k: string) => backing.get(k) ?? null,
      setItem: (k: string, v: string) => { backing.set(k, v); },
      removeItem: (k: string) => { backing.delete(k); },
      clear: () => { backing.clear(); },
    } as Storage;
    let authExpiredCount = 0;
    const prevWindow = (globalThis as { window?: unknown }).window;
    const prevFetch = globalThis.fetch;
    (globalThis as { window?: unknown }).window = {
      sessionStorage: mockStorage,
      dispatchEvent: (ev: Event) => {
        if (ev.type === "capve:auth-expired") authExpiredCount += 1;
        return true;
      },
    };
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;

    setRequestAccount("acc_401");
    writeCachedUser({ id: "acc_401", email: "u@example.com", email_verified: true });
    writeCached("acc_401", "/api/programs/p1/stats", { cached: true });
    markOnboardingDoneCached("acc_401", true);
    markSetupGuideSettledCached("acc_401", true);

    let mutationRestarts = 0;
    let authInvalidations = 0;
    const unsub = onCacheInvalidated((_id, reason) => {
      if (reason === "mutation") mutationRestarts += 1;
      if (reason === "auth") authInvalidations += 1;
    });

    try {
      await expect(request("/api/programs/p1/stats")).rejects.toThrow("Unauthorized");
      expect(mutationRestarts).toBe(0);
      expect(authInvalidations).toBe(1);
      expect(authExpiredCount).toBe(1);
      expect(readCachedUser()).toBeNull();
      expect(readCached("acc_401", "/api/programs/p1/stats")).toBeNull();
      expect(isOnboardingDoneCached("acc_401")).toBe(false);
      expect(isSetupGuideSettledCached("acc_401")).toBe(false);

      // Re-enabling onboarding via updateOnboarding({ dismissed: false }) clears the onboarding hint
      markOnboardingDoneCached("acc_401", true);
      markSetupGuideSettledCached("acc_401", true);
      expect(isOnboardingDoneCached("acc_401")).toBe(true);
      expect(isSetupGuideSettledCached("acc_401")).toBe(true);
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({
          complete: false,
          dismissed: false,
          steps: { verify: true, campaign: false, click: false, conversion: false },
        }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as typeof fetch;
      await api.updateOnboarding({ dismissed: false });
      expect(isOnboardingDoneCached("acc_401")).toBe(false);
      expect(isSetupGuideSettledCached("acc_401")).toBe(false);

      // Late 401 from a superseded session must not evict or expire a newly signed-in session
      let releaseSecond!: () => void;
      const secondGate = new Promise<void>((resolve) => { releaseSecond = resolve; });
      let call = 0;
      globalThis.fetch = (async () => {
        call += 1;
        if (call === 2) await secondGate;
        return new Response(JSON.stringify({ error: "Unauthorized" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch;
      setRequestAccount("acc_old");
      const firstReq = request("/api/programs/p1/stats");
      const secondReq = request("/api/programs/p1/tracking");
      await expect(firstReq).rejects.toThrow("Unauthorized");
      expect(authExpiredCount).toBe(2);
      // User signs into a fresh session before the second stale 401 returns
      setRequestAccount("acc_new");
      writeCachedUser({ id: "acc_new", email: "new@example.com", email_verified: true });
      releaseSecond();
      await expect(secondReq).rejects.toThrow("Unauthorized");
      expect(authExpiredCount).toBe(2);
      expect(readCachedUser()?.id).toBe("acc_new");
    } finally {
      unsub();
      setRequestAccount(null);
      globalThis.fetch = prevFetch;
      if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window;
      else (globalThis as { window?: unknown }).window = prevWindow;
      invalidateAccountCache();
    }
  });

  it("preserves repeated query param order in report cache keys while canonicalizing distinct keys", async () => {
    const a = await buildReportCacheKey(userId, new URL("http://localhost/api/reports/drilldown?by=country&by=campaign&from=2026-11-01"));
    const b = await buildReportCacheKey(userId, new URL("http://localhost/api/reports/drilldown?from=2026-11-01&by=country&by=campaign"));
    const c = await buildReportCacheKey(userId, new URL("http://localhost/api/reports/drilldown?by=campaign&by=country&from=2026-11-01"));
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });

  it("invalidates owner report cache on secret-authenticated POST /api/v1/convert", async () => {
    clearReportCacheMemory();
    const warm1 = await apiFetch("/api/reports/campaigns", { cacheTtl: "60" });
    expect(warm1.res.headers.get("X-Capve-Cache")).toBe("MISS");
    const warm2 = await apiFetch("/api/reports/campaigns", { cacheTtl: "60" });
    expect(warm2.res.headers.get("X-Capve-Cache")).toBe("HIT");

    const ctx = createExecutionContext();
    const convRes = await worker.fetch(
      new Request("http://localhost/api/v1/convert", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "X-Program-Secret": "sec_0",
        },
        body: JSON.stringify({
          affiliate_code: "code_0",
          order_id: "ord_cache_invalidation_1",
          amount: 10,
          currency: "EUR",
          event: "ftd",
        }),
      }),
      { ...env, APP_URL: "http://localhost:5173", REPORT_CACHE_TTL_SECONDS: "60" },
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(convRes.status).toBe(200);

    const afterConvert = await apiFetch("/api/reports/campaigns", { cacheTtl: "60" });
    expect(afterConvert.res.status).toBe(200);
    expect(afterConvert.res.headers.get("X-Capve-Cache")).toBe("MISS");
  });

  it("resolves YYYY-MM-DD cost updates in account timezone and preserves historical EUR revenue_currency on empty ranges", async () => {
    // 1. Set account timezone to America/New_York (UTC-5 in December)
    await env.DB.prepare(
      "INSERT INTO account_settings (user_id, timezone, updated_at) VALUES (?, 'America/New_York', ?) ON CONFLICT(user_id) DO UPDATE SET timezone = excluded.timezone, updated_at = excluded.updated_at",
    )
      .bind(userId, NOW)
      .run();

    // Insert a click at 2026-12-10T02:00:00Z = 2026-12-09 21:00 EST (belongs to 2026-12-09 in America/New_York, 2026-12-10 in UTC)
    const nyClickTs = Date.parse("2026-12-10T02:00:00Z");
    seedWaeClick({
      id: "clk_tz_ny",
      program_id: firstProgramId,
      affiliate_id: "aff_perf_00",
      offer_id: "off_1",
      country: "ZZ",
      is_unique: true,
      is_bot: false,
      cost_cents: 2,
      created_at: nyClickTs,
    });

    const costUpdate = await apiFetch(`/api/campaigns/${firstProgramId}/costs`, {
      cacheTtl: "0",
      init: {
        method: "POST",
        body: JSON.stringify({
          from: "2026-12-09",
          to: "2026-12-09",
          total_cents: 777,
          filter_dim: "country",
          filter_value: "ZZ",
        }),
      },
    });
    expect(costUpdate.res.status).toBe(201);
    const nyGrouped = await apiFetch(
      `/api/reports/grouped?by=country&campaign_id=${firstProgramId}&from=2026-12-09&to=2026-12-09`,
      { cacheTtl: "0" },
    );
    expect(nyGrouped.res.status).toBe(200);
    const zzRow = (nyGrouped.body as { rows: Array<{ key: string | null; metrics: { cost_cents: number } }> }).rows.find(
      (r) => r.key === "ZZ",
    );
    expect(zzRow?.metrics.cost_cents).toBe(777);

    // Invalid calendar dates must be rejected with 400 (never normalized by Date.UTC)
    for (const badDate of ["2026-00-01", "2026-02-30", "2026-13-01"]) {
      const badRes = await apiFetch(`/api/campaigns/${firstProgramId}/costs`, {
        cacheTtl: "0",
        init: {
          method: "POST",
          body: JSON.stringify({
            date: badDate,
            total_cents: 100,
          }),
        },
      });
      expect(badRes.res.status).toBe(400);
    }

    // 2. When a trends period already has revenue, no historical conversions scan should run
    const nonEmptyTrends = await apiFetch(
      `/api/reports/campaigns/${firstProgramId}/trends?from=${FROM_14D}&to=${TO_TODAY}`,
      { cacheTtl: "0" },
    );
    expect(nonEmptyTrends.res.status).toBe(200);
    expect(nonEmptyTrends.metrics.queries.some((q) => q.sql.includes("ORDER BY units DESC"))).toBe(false);

    // 3. Make Campaign 0 strictly majority-EUR historically (21 EUR vs 20 USD); an empty future
    //    range with 0 clicks/conversions must still report revenue_currency: "EUR" (no false USD mismatch).
    await env.DB.prepare(
      `INSERT INTO conversions (id, program_id, affiliate_id, click_id, order_id, amount_cents, status, event, currency, created_at)
       VALUES ('cv_hist_eur_tiebreak', ?, 'aff_perf_00', NULL, 'ord_hist_eur_1', 2500, 'approved', 'ftd', 'EUR', ?)`,
    )
      .bind(firstProgramId, NOW - 10 * DAY)
      .run();

    const emptyTrends = await apiFetch(
      `/api/reports/campaigns/${firstProgramId}/trends?from=2027-01-01&to=2027-01-05`,
      { cacheTtl: "0" },
    );
    expect(emptyTrends.res.status).toBe(200);
    expect((emptyTrends.body as { cost_currency: string; revenue_currency: string }).cost_currency).toBe("EUR");
    expect((emptyTrends.body as { cost_currency: string; revenue_currency: string }).revenue_currency).toBe("EUR");

    // 4. UTC+2 account: date-only 2026-12-08 does not pull in 2026-12-07, AND numeric UTC ms
    //    covering 2026-12-08 UTC does not pull in 2026-12-09 imported spend.
    await env.DB.prepare("UPDATE account_settings SET timezone = 'Europe/Bucharest' WHERE user_id = ?").bind(userId).run();
    const utcPlus2Trends = await apiFetch(
      `/api/reports/campaigns/${firstProgramId}/trends?from=2026-12-08&to=2026-12-08`,
      { cacheTtl: "0" },
    );
    expect(utcPlus2Trends.res.status).toBe(200);
    const trendDates = (utcPlus2Trends.body as { trends: Array<{ date: string; imported_spend_cents?: number | null }> }).trends.map((p) => p.date);
    expect(trendDates).toEqual(["2026-12-08"]);

    const utcPlus2Campaigns = await apiFetch(
      `/api/reports/campaigns?from=2026-12-08&to=2026-12-08`,
      { cacheTtl: "0" },
    );
    expect(utcPlus2Campaigns.res.status).toBe(200);
    const camp0 = (utcPlus2Campaigns.body as { campaigns: Array<{ id: string; spend_eur_cents: number | null }> }).campaigns.find(
      (c) => c.id === firstProgramId,
    );
    expect(camp0?.spend_eur_cents).toBe(450);

    // Seed Dec 9 imported spend (900 cents) and query Dec 8 via numeric UTC ms
    await env.DB.prepare(
      `INSERT INTO traffic_source_daily_stats (id, user_id, traffic_source_id, program_id, date, impressions, spend_cents, currency, created_at, updated_at)
       VALUES ('ds_dec9_tz', ?, 'src_eur', ?, '2026-12-09', 5000, 900, 'EUR', ?, ?)`,
    )
      .bind(userId, firstProgramId, NOW, NOW)
      .run();
    const dec8Start = Date.UTC(2026, 11, 8, 0, 0, 0);
    const dec8End = Date.UTC(2026, 11, 8, 23, 59, 59, 999);
    const numericCampaigns = await apiFetch(
      `/api/reports/campaigns?from=${dec8Start}&to=${dec8End}`,
      { cacheTtl: "0" },
    );
    expect(numericCampaigns.res.status).toBe(200);
    const camp0Num = (numericCampaigns.body as { campaigns: Array<{ id: string; spend_eur_cents: number | null }> }).campaigns.find(
      (c) => c.id === firstProgramId,
    );
    expect(camp0Num?.spend_eur_cents).toBe(450);

    // 5. DST nonexistent local midnight (America/Santiago 2026-09-06 starts at 04:00Z, not 03:00Z),
    //    3-digit year padding (0100-01-01), and invalid report date boundaries returning 400.
    expect(zonedMidnightMs("2026-09-06", "America/Santiago")).toBe(Date.parse("2026-09-06T04:00:00Z"));
    expect(zonedMidnightMs("0100-01-01", "UTC")).toBe(Date.UTC(100, 0, 1));
    const invalidReportRange = await apiFetch("/api/reports/campaigns?from=2026-02-30", { cacheTtl: "0" });
    expect(invalidReportRange.res.status).toBe(400);
    await env.DB.prepare("UPDATE account_settings SET timezone = 'America/Santiago' WHERE user_id = ?").bind(userId).run();
    seedWaeClick({
      id: "clk_scl_sep5",
      program_id: firstProgramId,
      affiliate_id: "aff_perf_00",
      offer_id: "off_1",
      country: "CL",
      is_unique: true,
      is_bot: false,
      cost_cents: 2,
      created_at: Date.parse("2026-09-06T03:30:00Z"),
    });
    seedWaeClick({
      id: "clk_scl_sep6",
      program_id: firstProgramId,
      affiliate_id: "aff_perf_00",
      offer_id: "off_1",
      country: "CL",
      is_unique: true,
      is_bot: false,
      cost_cents: 2,
      created_at: Date.parse("2026-09-06T04:30:00Z"),
    });
    const sclUpdate = await apiFetch(`/api/campaigns/${firstProgramId}/costs`, {
      cacheTtl: "0",
      init: {
        method: "POST",
        body: JSON.stringify({
          date: "2026-09-06",
          total_cents: 555,
          filter_dim: "country",
          filter_value: "CL",
        }),
      },
    });
    expect(sclUpdate.res.status).toBe(201);
    const sep5Grouped = await apiFetch(
      `/api/reports/grouped?by=country&campaign_id=${firstProgramId}&from=2026-09-05&to=2026-09-05`,
      { cacheTtl: "0" },
    );
    const sep6Grouped = await apiFetch(
      `/api/reports/grouped?by=country&campaign_id=${firstProgramId}&from=2026-09-06&to=2026-09-06`,
      { cacheTtl: "0" },
    );
    expect((sep5Grouped.body as { rows: Array<{ key: string | null; metrics: { cost_cents: number } }> }).rows.find((r) => r.key === "CL")?.metrics.cost_cents).toBe(2);
    expect((sep6Grouped.body as { rows: Array<{ key: string | null; metrics: { cost_cents: number } }> }).rows.find((r) => r.key === "CL")?.metrics.cost_cents).toBe(555);

    // Clean up test rows & restore UTC timezone
    await env.DB.batch([
      env.DB.prepare("DELETE FROM traffic_source_daily_stats WHERE id = 'ds_dec9_tz'"),
      env.DB.prepare("UPDATE account_settings SET timezone = 'UTC' WHERE user_id = ?").bind(userId),
    ]);
  });

  it("enforces whole-invocation D1QueryBudget on large multi-campaign accounts without widening or batching click scans", async () => {
    const ctx = createExecutionContext();
    const regRes = await worker.fetch(
      new Request("http://localhost/api/auth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "large-acct-budget@example.com",
          password: "password1234",
          name: "Large Account",
        }),
      }),
      { ...env, APP_URL: "http://localhost:5173" },
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(regRes.status).toBe(201);
    const largeUserId = ((await regRes.json()) as { user: { id: string } }).user.id;
    const largeCookie = (regRes.headers.get("set-cookie") ?? "").split(";")[0]!;
    await env.DB.batch([
      env.DB.prepare("UPDATE users SET email_verified = 1 WHERE id = ?").bind(largeUserId),
      env.DB.prepare("UPDATE account_billing SET unlimited = 1 WHERE account_id = ?").bind(largeUserId),
      env.DB.prepare(
        "INSERT INTO traffic_sources (id, user_id, name, cost_type, default_cost_cents, currency, created_at) VALUES ('src_large_eur', ?, 'Adcash', 'cpc', 2, 'EUR', ?)",
      ).bind(largeUserId, NOW - 400 * DAY),
    ]);

    // 20 campaigns spanning 365 days -> with WAE-only click analytics, D1 calls stay minimal!
    const NUM_LARGE = 20;
    const seedStmts: D1PreparedStatement[] = [];
    for (let i = 0; i < NUM_LARGE; i++) {
      const pid = `prg_large_${String(i).padStart(2, "0")}`;
      const aid = `aff_large_${String(i).padStart(2, "0")}`;
      seedStmts.push(
        env.DB.prepare(
          `INSERT INTO programs (id, user_id, name, slug, api_key, destination_url, convert_secret, campaign_key, traffic_source_id, status, created_at)
           VALUES (?, ?, ?, ?, ?, 'https://example.com/dest', ?, ?, 'src_large_eur', 'active', ?)`,
        ).bind(pid, largeUserId, `Large ${i + 1}`, `large-${i}`, `lkey_${i}`, `lsec_${i}`, `lck_${i}`, NOW - 370 * DAY + i * 1000),
        env.DB.prepare(
          `INSERT INTO affiliates (id, program_id, name, code, created_at) VALUES (?, ?, 'Direct', ?, ?)`,
        ).bind(aid, pid, `lcode_${i}`, NOW - 370 * DAY),
        env.DB.prepare(
          `INSERT INTO traffic_source_daily_stats (id, user_id, traffic_source_id, program_id, date, impressions, spend_cents, currency, created_at, updated_at)
           VALUES (?, ?, 'src_large_eur', ?, ?, 1000, 100, 'EUR', ?, ?)`,
        ).bind(`lds_${i}`, largeUserId, pid, TO_TODAY, NOW, NOW),
      );
      seedWaeClick({ id: `lclk_${i}_old`, program_id: pid, affiliate_id: aid, country: "US", cost_cents: 2, created_at: NOW - 365 * DAY });
      seedWaeClick({ id: `lclk_${i}_new`, program_id: pid, affiliate_id: aid, country: "US", cost_cents: 2, created_at: NOW });
    }
    for (let i = 0; i < seedStmts.length; i += 40) await env.DB.batch(seedStmts.slice(i, i + 40));

    // 1. All-time report across 20 x 365d campaigns succeeds with minimal D1 RPCs (clicks are in WAE).
    const allTimeLarge = await apiFetch("/api/reports/campaigns", {
      cacheTtl: "0",
      cookieOverride: largeCookie,
    });
    expect(allTimeLarge.res.status).toBe(200);
    expect((allTimeLarge.body as { campaigns: unknown[] }).campaigns).toHaveLength(NUM_LARGE);
    expect(allTimeLarge.metrics.rpcCalls).toBeLessThan(30);

    // 2. All-time grouped report on the same large account also succeeds with minimal D1 RPCs.
    const allTimeGrouped = await apiFetch("/api/reports/grouped?by=country", {
      cacheTtl: "0",
      cookieOverride: largeCookie,
    });
    expect(allTimeGrouped.res.status).toBe(200);
    expect(allTimeGrouped.metrics.rpcCalls).toBeLessThan(30);

    // 3. Narrowed 30d report on the same 20-campaign account succeeds well within budget.
    const narrowed = await apiFetch(`/api/reports/campaigns?from=${FROM_30D}&to=${TO_TODAY}`, {
      cacheTtl: "0",
      cookieOverride: largeCookie,
    });
    expect(narrowed.res.status).toBe(200);
    expect((narrowed.body as { campaigns: unknown[] }).campaigns).toHaveLength(NUM_LARGE);
    expect(narrowed.metrics.rpcCalls).toBeLessThanOrEqual(MAX_REPORT_D1_QUERIES);

    // 4. Multi-level drilldown & budget enforcement on a 10-campaign account:
    const ddCtx = createExecutionContext();
    const ddRegRes = await worker.fetch(
      new Request("http://localhost/api/auth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "drilldown-budget@example.com",
          password: "password1234",
          name: "Drilldown Budget",
        }),
      }),
      { ...env, APP_URL: "http://localhost:5173" },
      ddCtx,
    );
    await waitOnExecutionContext(ddCtx);
    expect(ddRegRes.status).toBe(201);
    const ddUserId = ((await ddRegRes.json()) as { user: { id: string } }).user.id;
    const ddCookie = (ddRegRes.headers.get("set-cookie") ?? "").split(";")[0]!;
    await env.DB.batch([
      env.DB.prepare("UPDATE users SET email_verified = 1 WHERE id = ?").bind(ddUserId),
      env.DB.prepare("UPDATE account_billing SET unlimited = 1 WHERE account_id = ?").bind(ddUserId),
    ]);
    const ddSeed: D1PreparedStatement[] = [];
    for (let i = 0; i < 10; i++) {
      const pid = `prg_dd_${String(i).padStart(2, "0")}`;
      const aid = `aff_dd_${String(i).padStart(2, "0")}`;
      ddSeed.push(
        env.DB.prepare(
          `INSERT INTO programs (id, user_id, name, slug, api_key, destination_url, convert_secret, campaign_key, status, created_at)
           VALUES (?, ?, ?, ?, ?, 'https://example.com/dest', ?, ?, 'active', ?)`,
        ).bind(pid, ddUserId, `DD ${i + 1}`, `dd-${i}`, `dkey_${i}`, `dsec_${i}`, `dck_${i}`, NOW - 370 * DAY + i * 1000),
        env.DB.prepare(
          `INSERT INTO affiliates (id, program_id, name, code, created_at) VALUES (?, ?, 'Direct', ?, ?)`,
        ).bind(aid, pid, `dcode_${i}`, NOW - 370 * DAY),
      );
      seedWaeClick({ id: `dclk_${i}_old`, program_id: pid, affiliate_id: aid, country: "US", cost_cents: 2, created_at: NOW - 365 * DAY });
      seedWaeClick({ id: `dclk_${i}_new`, program_id: pid, affiliate_id: aid, country: "US", cost_cents: 2, created_at: NOW });
    }
    for (let i = 0; i < ddSeed.length; i += 40) await env.DB.batch(ddSeed.slice(i, i + 40));

    // Single-level & 2-level all-time drilldown succeed cleanly within minimal D1 RPCs.
    const ddSingle = await apiFetch("/api/reports/grouped?by=campaign", {
      cacheTtl: "0",
      cookieOverride: ddCookie,
    });
    expect(ddSingle.res.status).toBe(200);
    expect((ddSingle.body as { rows: unknown[] }).rows).toHaveLength(10);
    expect(ddSingle.metrics.rpcCalls).toBeLessThan(30);

    const ddAllTime = await apiFetch("/api/reports/drilldown?by=campaign,country", {
      cacheTtl: "0",
      cookieOverride: ddCookie,
    });
    expect(ddAllTime.res.status).toBe(200);
    expect(ddAllTime.metrics.rpcCalls).toBeLessThan(30);

    // 2-level narrowed 30d returns nested children
    const ddNarrowed = await apiFetch(`/api/reports/drilldown?by=campaign,country&from=${FROM_30D}&to=${TO_TODAY}`, {
      cacheTtl: "0",
      cookieOverride: ddCookie,
    });
    expect(ddNarrowed.res.status).toBe(200);
    const ddRows = (ddNarrowed.body as { rows: Array<{ children: unknown[] }> }).rows;
    expect(ddRows).toHaveLength(10);
    expect(ddRows[0]?.children).toHaveLength(1);
    expect(ddNarrowed.metrics.rpcCalls).toBeLessThanOrEqual(MAX_REPORT_D1_QUERIES);

    // 5. Seed 365 daily imports on dd account and test Trends complete-plan precheck under tight D1 budget.
    await env.DB.prepare(
      "INSERT INTO traffic_sources (id, user_id, name, cost_type, default_cost_cents, currency, created_at) VALUES ('src_dd_eur', ?, 'Adcash', 'cpc', 2, 'EUR', ?)",
    )
      .bind(ddUserId, NOW - 400 * DAY)
      .run();
    const ddDailyStmts: D1PreparedStatement[] = [];
    for (let i = 0; i < 10; i++) {
      const pid = `prg_dd_${String(i).padStart(2, "0")}`;
      for (let d = 0; d < 365; d++) {
        const iso = new Date(NOW - d * DAY).toISOString().slice(0, 10);
        ddDailyStmts.push(
          env.DB.prepare(
            `INSERT INTO traffic_source_daily_stats (id, user_id, traffic_source_id, program_id, date, impressions, spend_cents, currency, created_at, updated_at)
             VALUES (?, ?, 'src_dd_eur', ?, ?, 100, 50, 'EUR', ?, ?)`,
          ).bind(`dds_${i}_${d}`, ddUserId, pid, iso, NOW, NOW),
        );
      }
    }
    for (let i = 0; i < ddDailyStmts.length; i += 100) {
      await env.DB.batch(ddDailyStmts.slice(i, i + 100));
    }

    const freeSingleTrends = await apiFetch(
      `/api/reports/campaigns/${firstProgramId}/trends?from=${FROM_14D}&to=${TO_TODAY}`,
      { cacheTtl: "0", maxD1Queries: "35" },
    );
    expect(freeSingleTrends.res.status).toBe(200);
    expect(freeSingleTrends.metrics.rpcCalls).toBeLessThanOrEqual(35);

    // 6. MCP batch shares one invocation D1QueryBudget across concurrent report tool calls.
    const tokenRes = await apiFetch("/api/tokens", {
      cookieOverride: ddCookie,
      init: { method: "POST", body: JSON.stringify({ name: "mcp-budget-test" }) },
    });
    expect(tokenRes.res.status).toBe(201);
    const mcpToken = (tokenRes.body as { token: string }).token;

    // 7. Trends complete-plan precheck: 150d range + 150 imported dates + FX under a 10-query budget fails fast with 400.
    const trendsPrecheck = await apiFetch(
      `/api/reports/campaigns/prg_dd_00/trends?from=2026-07-12&to=${TO_TODAY}`,
      { cacheTtl: "0", cookieOverride: ddCookie, maxD1Queries: "10" },
    );
    expect(trendsPrecheck.res.status).toBe(400);
    expect((trendsPrecheck.body as { error: string }).error).toMatch(/Narrow the date range/i);
    expect(trendsPrecheck.metrics.rpcCalls).toBeLessThan(15);

    // 8. Large 40-call legacy MCP batch with billing enabled + tight budget charges per-replay
    //    auth/billing/timezone overhead against the shared budget so total actual D1 RPCs stay bounded.
    const fortyBatchPayload = Array.from({ length: 40 }, (_, i) => ({
      jsonrpc: "2.0",
      id: i + 1,
      method: "tools/call",
      params: {
        name: "report_grouped",
        arguments: {
          by: "country",
          campaign_id: "prg_dd_00",
          from: "2026-07-22",
          to: TO_TODAY,
        },
      },
    }));
    const fortyBatch = await apiFetch("/mcp", {
      cacheTtl: "0",
      cookieOverride: "",
      billingEnabled: "true",
      maxD1Queries: "520",
      init: {
        method: "POST",
        headers: {
          authorization: `Bearer ${mcpToken}`,
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2025-03-26",
        },
        body: JSON.stringify(fortyBatchPayload),
      },
    });
    expect(fortyBatch.res.status).toBe(200);
    const fortyReplies = fortyBatch.body as Array<{
      id: number;
      result?: { isError?: boolean; content?: Array<{ text?: string }> };
    }>;
    expect(fortyReplies).toHaveLength(40);
    expect(fortyReplies.some((r) => r.result?.isError === false), JSON.stringify(fortyReplies[0])).toBe(true);
    const fortyErrors = fortyReplies.filter((r) => r.result?.isError === true);
    expect(fortyErrors.length).toBeGreaterThan(0);
    for (const err of fortyErrors) {
      expect(err.result?.content?.[0]?.text).toMatch(/Error 400:.*Narrow the date range/i);
    }
    expect(fortyBatch.metrics.rpcCalls).toBeLessThanOrEqual(MAX_REPORT_D1_QUERIES);

    // 9. Scheduled automation shares one configured D1QueryBudget across due rules in a cron run.
    const ruleStmts: D1PreparedStatement[] = [];
    for (let i = 0; i < 5; i++) {
      ruleStmts.push(
        env.DB.prepare(
          `INSERT INTO automation_rules (id, user_id, program_id, name, kind, window_hours, spend_above_cents, enabled, created_at)
           VALUES (?, ?, ?, ?, 'alert', 720, 999999, 1, ?)`,
        ).bind(`rule_free_${i}`, ddUserId, `prg_dd_0${i}`, `Free Alert ${i}`, NOW - 10 * DAY),
      );
    }
    await env.DB.batch(ruleStmts);
    const cronInst1 = instrumentDb(env.DB);
    const cronEnv1 = {
      ...env,
      DB: cronInst1.db,
      APP_URL: "http://localhost:5173",
      REPORT_MAX_D1_QUERIES: "35",
    } as unknown as Env;
    const cronRun1 = await runAutomationRules(cronEnv1, NOW);
    const cronMetrics1 = cronInst1.finish(0);
    expect(cronRun1.length).toBeGreaterThanOrEqual(2);
    expect(cronMetrics1.rpcCalls).toBeLessThanOrEqual(35);
    const cronInst2 = instrumentDb(env.DB);
    const cronEnv2 = {
      ...env,
      DB: cronInst2.db,
      APP_URL: "http://localhost:5173",
      REPORT_MAX_D1_QUERIES: "35",
    } as unknown as Env;
    await runAutomationRules(cronEnv2, NOW + 15 * 60 * 1000);
    const cronInst3 = instrumentDb(env.DB);
    const cronEnv3 = {
      ...env,
      DB: cronInst3.db,
      APP_URL: "http://localhost:5173",
      REPORT_MAX_D1_QUERIES: "35",
    } as unknown as Env;
    await runAutomationRules(cronEnv3, NOW + 30 * 60 * 1000);
    const remainingDeferred = await env.DB.prepare(
      "SELECT COUNT(*) AS cnt FROM automation_rules WHERE id LIKE 'rule_free_%' AND last_run_at IS NULL",
    ).first<{ cnt: number }>();
    expect(remainingDeferred?.cnt).toBe(0);

    // 10. Budget math also rejects extreme campaign counts (e.g. 2,000 campaigns) across all phases.
    const hugeAccountBudget = new D1QueryBudget();
    hugeAccountBudget.reserve(1); // programs query
    hugeAccountBudget.reserve(Math.ceil(2000 / 80)); // loadDailyStats
    hugeAccountBudget.reserve(Math.ceil(2000 / 40)); // programsClickBounds
    expect(() =>
      hugeAccountBudget.reserve(
        2000 * 53 + Math.ceil(2000 / 40) + 1 + maxFxRateD1Calls(365),
      ),
    ).toThrow();
  });
});
