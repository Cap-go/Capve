import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import expandMigration from "../migrations/0050_create_converted_clicks.sql?raw";
import dropMigration from "../migrations/0051_drop_legacy_d1_clicks.sql?raw";
import {
  isCliEntrypoint,
  parsePositiveInt,
  retryDelayMs,
  runVerifyR2Archives,
  VERIFIED_ARCHIVE_CHUNK_SIZE,
} from "../scripts/verify-r2-archives.mjs";

const PRE_0050_SCHEMA = `
CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL);
CREATE TABLE programs (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), name TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE affiliates (id TEXT PRIMARY KEY, program_id TEXT NOT NULL REFERENCES programs(id), name TEXT NOT NULL, code TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL);
CREATE TABLE paths (id TEXT PRIMARY KEY, program_id TEXT NOT NULL);
CREATE TABLE landers (id TEXT PRIMARY KEY, user_id TEXT NOT NULL);
CREATE TABLE offers (id TEXT PRIMARY KEY, user_id TEXT NOT NULL);
CREATE TABLE billing_usage (account_id TEXT NOT NULL, period TEXT NOT NULL, clicks INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (account_id, period));
CREATE TABLE d1_click_days (program_id TEXT NOT NULL, day TEXT NOT NULL, PRIMARY KEY (program_id, day));
CREATE TABLE click_archive_days (
  program_id TEXT NOT NULL REFERENCES programs(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'd1',
  clicks_count INTEGER NOT NULL DEFAULT 0,
  real_clicks_count INTEGER NOT NULL DEFAULT 0,
  rollup_key TEXT NOT NULL,
  raw_keys_json TEXT NOT NULL DEFAULT '[]',
  archived_at INTEGER NOT NULL,
  pruned_at INTEGER,
  needs_refresh INTEGER NOT NULL DEFAULT 0,
  overflow_dims_json TEXT,
  PRIMARY KEY (program_id, day)
);
CREATE TABLE legacy_click_parts (
  click_id TEXT PRIMARY KEY,
  program_id TEXT NOT NULL REFERENCES programs(id) ON DELETE CASCADE,
  part_key TEXT NOT NULL
) WITHOUT ROWID;
CREATE TABLE pending_lp_repairs (
  click_id TEXT PRIMARY KEY,
  program_id TEXT NOT NULL REFERENCES programs(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  visited_at INTEGER NOT NULL,
  retry_at INTEGER NOT NULL,
  snapshot_day TEXT,
  attribution TEXT
);
CREATE TABLE clicks (
  id TEXT PRIMARY KEY,
  program_id TEXT NOT NULL REFERENCES programs(id),
  affiliate_id TEXT NOT NULL REFERENCES affiliates(id),
  ip TEXT,
  user_agent TEXT,
  path_id TEXT REFERENCES paths(id),
  lander_id TEXT REFERENCES landers(id),
  offer_id TEXT REFERENCES offers(id),
  creative_id TEXT,
  country TEXT,
  continent TEXT,
  region TEXT,
  city TEXT,
  device_type TEXT,
  os TEXT,
  browser TEXT,
  isp TEXT,
  asn INTEGER,
  language TEXT,
  connection TEXT,
  referrer_domain TEXT,
  external_id TEXT,
  sub1 TEXT,
  sub2 TEXT,
  sub3 TEXT,
  sub4 TEXT,
  sub5 TEXT,
  sub6 TEXT,
  sub7 TEXT,
  sub8 TEXT,
  sub9 TEXT,
  sub10 TEXT,
  cost_cents INTEGER,
  traffic_source_id TEXT,
  cpa_cost_cents INTEGER,
  is_unique INTEGER NOT NULL DEFAULT 1,
  is_bot INTEGER NOT NULL DEFAULT 0,
  lp_clicked_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE conversions (
  id TEXT PRIMARY KEY,
  program_id TEXT NOT NULL REFERENCES programs(id),
  affiliate_id TEXT NOT NULL REFERENCES affiliates(id),
  order_id TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  click_id TEXT REFERENCES clicks(id),
  status TEXT NOT NULL DEFAULT 'lead',
  status2 TEXT,
  currency TEXT NOT NULL DEFAULT 'USD',
  updated_at INTEGER,
  event TEXT NOT NULL DEFAULT 'conversion',
  warning_flags TEXT,
  UNIQUE(program_id, order_id)
);
`;

const PRE_0050_TRIGGERS = [
  `CREATE TRIGGER billing_count_click AFTER INSERT ON clicks BEGIN SELECT 1; END`,
  `CREATE TRIGGER d1_click_day_insert AFTER INSERT ON clicks BEGIN INSERT OR IGNORE INTO d1_click_days (program_id, day) VALUES (NEW.program_id, strftime('%Y-%m-%d', NEW.created_at / 1000, 'unixepoch')); END`,
  `CREATE TRIGGER invalidate_d1_export AFTER UPDATE ON clicks BEGIN SELECT 1; END`,
];

function splitStatements(sql: string): string[] {
  const stripped = sql
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n");
  const stmts: string[] = [];
  let buf = "";
  let inTrigger = false;
  for (const part of stripped.split(";")) {
    const chunk = part.trim();
    if (!chunk) continue;
    if (inTrigger) {
      buf += `;\n${chunk}`;
      if (/\bEND\s*$/i.test(chunk)) {
        stmts.push(buf);
        buf = "";
        inTrigger = false;
      }
    } else if (/^CREATE\s+TRIGGER\b/i.test(chunk) && /\bBEGIN\b/i.test(chunk) && !/\bEND\s*$/i.test(chunk)) {
      buf = chunk;
      inTrigger = true;
    } else {
      stmts.push(chunk);
    }
  }
  if (buf.trim()) stmts.push(buf.trim());
  return stmts;
}

async function resetPre0050Schema() {
  const objs = await env.DB.prepare(
    "SELECT type, name FROM sqlite_master WHERE type IN ('table', 'trigger') AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'",
  ).all<{ type: string; name: string }>();
  await env.DB.prepare("PRAGMA foreign_keys = OFF").run();
  for (const row of objs.results) {
    await env.DB.prepare(`DROP ${row.type === "trigger" ? "TRIGGER" : "TABLE"} IF EXISTS "${row.name}"`).run();
  }
  await env.DB.prepare("PRAGMA foreign_keys = ON").run();
  for (const stmt of splitStatements(PRE_0050_SCHEMA)) {
    await env.DB.prepare(stmt).run();
  }
  for (const trig of PRE_0050_TRIGGERS) {
    await env.DB.prepare(trig).run();
  }
}

async function runSql(sql: string) {
  for (const stmt of splitStatements(sql)) {
    await env.DB.prepare(stmt).run();
  }
}

describe("migration 0051_drop_legacy_d1_clicks (contract) + verify-r2-archives", () => {
  it("enforces single-cause archive and R2 verification gates, handles concurrent staging, and drops legacy tables + all 13 triggers", async () => {
    await resetPre0050Schema();
    const now = Date.UTC(2026, 11, 14, 12, 0, 0);
    const day = "2026-12-14";
    const partKey = `raw/v1/p1/${day}/part-0000.ndjson.gz`;

    // Seed archived clicks + valid manifest + locators for ALL ordinary clicks first so every
    // gate test below isolates ONE exact failure condition.
    await env.DB.batch([
      env.DB.prepare("INSERT INTO users (id, email, created_at) VALUES ('u1', 'a@example.com', ?)").bind(now),
      env.DB.prepare("INSERT INTO programs (id, user_id, name, created_at) VALUES ('p1', 'u1', 'Camp 1', ?)").bind(now),
      env.DB.prepare("INSERT INTO affiliates (id, program_id, name, code, created_at) VALUES ('a1', 'p1', 'Aff 1', 'aff1', ?)").bind(now),
      env.DB.prepare(
        `INSERT INTO click_archive_days
         (program_id, day, source, clicks_count, real_clicks_count, rollup_key, raw_keys_json, archived_at, pruned_at)
         VALUES ('p1', ?, 'wae', 3, 3, ?, ?, ?, ?)`,
      ).bind(day, `rollups/v1/p1/${day}.json.gz`, JSON.stringify([partKey]), now, now),
      env.DB.prepare(
        `INSERT INTO clicks (id, program_id, affiliate_id, country, cost_cents, created_at)
         VALUES ('clk_conv_1', 'p1', 'a1', 'FR', 15, ?),
                ('clk_raw_1', 'p1', 'a1', 'US', 10, ?),
                ('clk_null_ua_1', 'p1', 'a1', NULL, 0, ?)`,
      ).bind(now - 3_600_000, now - 1_800_000, now - 650_000),
      env.DB.prepare(
        `INSERT INTO clicks (id, program_id, affiliate_id, user_agent, country, created_at)
         VALUES ('clk_test_1', 'p1', 'a1', 'Capve Funnel Test', 'DE', ?),
                ('clk_spoof_ua_1', 'p1', 'a1', 'Capve Funnel Test', 'GB', ?)`,
      ).bind(now - 900_000, now - 700_000),
      env.DB.prepare(
        `INSERT INTO conversions (id, program_id, affiliate_id, order_id, amount_cents, created_at, click_id, status, currency, event)
         VALUES ('cv1', 'p1', 'a1', 'ord1', 5000, ?, 'clk_conv_1', 'approved', 'USD', 'ftd'),
                ('cv2', 'p1', 'a1', 'test_clk_null_ua_1', 0, ?, 'clk_null_ua_1', 'approved', 'USD', 'test')`,
      ).bind(now - 600_000, now - 649_000),
      env.DB.prepare(
        "INSERT INTO legacy_click_parts (click_id, program_id, part_key) VALUES ('clk_conv_1', 'p1', ?), ('clk_raw_1', 'p1', ?), ('clk_null_ua_1', 'p1', ?)",
      ).bind(partKey, partKey, partKey),
    ]);

    // Apply Phase 2a expand migration first.
    await runSql(expandMigration);

    // Gate check 1 (single cause): missing _m0051_verified_meta while click_archive_days is non-empty -> MUST abort!
    await expect(runSql(dropMigration)).rejects.toThrow(/CHECK constraint failed|unverified_manifests/i);

    // Publish valid verified snapshot for subsequent single-cause unarchived_clicks tests.
    await env.DB.batch([
      env.DB.prepare("INSERT OR REPLACE INTO _m0051_verified_meta (id, active_run_id) VALUES (1, 'run_valid')"),
      env.DB.prepare(
        `INSERT INTO _m0051_verified_archives (run_id, program_id, day, rollup_key, raw_keys_json, archived_at, staged_at)
         SELECT 'run_valid', program_id, day, rollup_key, raw_keys_json, archived_at, ? FROM click_archive_days`,
      ).bind(now),
    ]);

    // Gate check 2 (single cause): wrong part_key for clk_raw_1 -> MUST abort!
    await env.DB.prepare("UPDATE legacy_click_parts SET part_key = 'raw/v1/p1/2026-12-14/uncommitted.ndjson.gz' WHERE click_id = 'clk_raw_1'").run();
    await expect(runSql(dropMigration)).rejects.toThrow(/CHECK constraint failed|unarchived_clicks/i);
    await env.DB.prepare("UPDATE legacy_click_parts SET part_key = ? WHERE click_id = 'clk_raw_1'").bind(partKey).run();

    // Gate check 3 (single cause): needs_refresh = 1 -> MUST abort!
    await env.DB.prepare("UPDATE click_archive_days SET needs_refresh = 1 WHERE program_id = 'p1' AND day = ?").bind(day).run();
    await expect(runSql(dropMigration)).rejects.toThrow(/CHECK constraint failed|unarchived_clicks/i);
    await env.DB.prepare("UPDATE click_archive_days SET needs_refresh = 0 WHERE program_id = 'p1' AND day = ?").bind(day).run();

    // Gate check 4 (single cause): pending_lp_repairs entry -> MUST abort!
    await env.DB.prepare(
      "INSERT INTO pending_lp_repairs (click_id, program_id, created_at, visited_at, retry_at) VALUES ('clk_raw_1', 'p1', ?, ?, ?)",
    ).bind(now - 1_800_000, now, now).run();
    await expect(runSql(dropMigration)).rejects.toThrow(/CHECK constraint failed|unarchived_clicks/i);
    await env.DB.prepare("DELETE FROM pending_lp_repairs WHERE click_id = 'clk_raw_1'").run();

    // Gate check 5 (single cause): NULL user_agent click missing locator -> MUST abort (no SQL 3-valued NULL bypass)!
    await env.DB.prepare("DELETE FROM legacy_click_parts WHERE click_id = 'clk_null_ua_1'").run();
    await expect(runSql(dropMigration)).rejects.toThrow(/CHECK constraint failed|unarchived_clicks/i);
    await env.DB.prepare("INSERT INTO legacy_click_parts (click_id, program_id, part_key) VALUES ('clk_null_ua_1', 'p1', ?)").bind(partKey).run();

    // Gate check 6 (single cause): empty verified snapshot while manifests exist -> MUST abort!
    await env.DB.prepare("UPDATE _m0051_verified_meta SET active_run_id = 'run_empty' WHERE id = 1").run();
    await expect(runSql(dropMigration)).rejects.toThrow(/CHECK constraint failed|unverified_manifests/i);

    // Gate check 7: interleaved concurrent staging run (abandoned >1h run pruned, in-progress run preserved & published) -> SUCCEEDS!
    const oldStagedAt = now - 2 * 60 * 60 * 1000;
    const staleBefore = now - 60 * 60 * 1000;
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO _m0051_verified_archives (run_id, program_id, day, rollup_key, raw_keys_json, archived_at, staged_at)
         SELECT 'run_old', program_id, day, rollup_key, raw_keys_json, archived_at, ? FROM click_archive_days`,
      ).bind(oldStagedAt),
      env.DB.prepare(
        `INSERT INTO _m0051_verified_archives (run_id, program_id, day, rollup_key, raw_keys_json, archived_at, staged_at)
         SELECT 'run_in_progress', program_id, day, rollup_key, raw_keys_json, archived_at, ? FROM click_archive_days`,
      ).bind(now),
      env.DB.prepare("UPDATE _m0051_verified_meta SET active_run_id = 'run_valid' WHERE id = 1"),
      env.DB.prepare(
        "DELETE FROM _m0051_verified_archives WHERE run_id != (SELECT active_run_id FROM _m0051_verified_meta WHERE id = 1) AND staged_at < ?",
      ).bind(staleBefore),
    ]);
    const remainingRuns = await env.DB.prepare("SELECT DISTINCT run_id FROM _m0051_verified_archives ORDER BY run_id").all<{ run_id: string }>();
    expect(remainingRuns.results.map((r) => r.run_id)).toEqual(["run_in_progress", "run_valid"]);

    await env.DB.prepare("UPDATE _m0051_verified_meta SET active_run_id = 'run_in_progress' WHERE id = 1").run();
    await runSql(dropMigration);

    // Every legacy table, staging table, and all 13 compatibility + legacy triggers must be gone!
    const leftovers = await env.DB.prepare(
      `SELECT type, name FROM sqlite_master
       WHERE name IN (
         'clicks', 'd1_click_days', '_m0051_archive_gate', '_m0051_verified_archives', '_m0051_verified_meta',
         'billing_count_click', 'd1_click_day_insert', 'invalidate_d1_export',
         'compat_mirror_clicks_insert_to_converted', 'compat_mark_funnel_sample_on_conv_insert',
         'compat_clear_local_only_on_archive_insert', 'compat_clear_local_only_on_archive_update',
         'compat_sync_legacy_part_insert', 'compat_sync_legacy_part_update',
         'compat_mirror_converted_click_before_conv_insert', 'compat_mirror_converted_click_before_conv_update',
         'compat_sync_clicks_update_to_converted', 'compat_sync_sample_delete_to_converted'
       )`,
    ).all();
    expect(leftovers.results).toEqual([]);
    expect((await env.DB.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM conversions").first<number>("n")).toBe(2);
  });

  it("allows fresh installs with no legacy data or R2 verification metadata to apply 0050 + 0051 cleanly", async () => {
    await resetPre0050Schema();
    await runSql(expandMigration);
    await runSql(dropMigration);
    const tables = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('clicks', 'd1_click_days', 'converted_clicks') ORDER BY name",
    ).all<{ name: string }>();
    expect(tables.results.map((r) => r.name)).toEqual(["converted_clicks"]);
    expect((await env.DB.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
  });

  it("verify-r2-archives validates limits, matches space-containing CLI paths, retries committed chunks idempotently, and stays under D1's 100-bind limit", async () => {
    expect(VERIFIED_ARCHIVE_CHUNK_SIZE).toBe(14);
    expect(VERIFIED_ARCHIVE_CHUNK_SIZE * 7).toBeLessThanOrEqual(100);

    // 1. CLI entry path comparison works with spaces and relative paths.
    expect(
      isCliEntrypoint(
        "file:///tmp/my%20repo/scripts/verify-r2-archives.mjs",
        "/tmp/my repo/scripts/verify-r2-archives.mjs",
        "/tmp/my repo",
      ),
    ).toBe(true);
    expect(
      isCliEntrypoint(
        "file:///tmp/my%20repo/scripts/verify-r2-archives.mjs",
        "scripts/verify-r2-archives.mjs",
        "/tmp/my repo",
      ),
    ).toBe(true);
    expect(
      isCliEntrypoint(
        "file:///tmp/my%20repo/scripts/verify-r2-archives.mjs",
        "/tmp/other/vitest.mjs",
        "/tmp/my repo",
      ),
    ).toBe(false);

    // 2. Invalid concurrency / maxRetries MUST throw BEFORE any fetch call.
    let fetchCalled = 0;
    const guardFetch = (async () => {
      fetchCalled++;
      return new Response("unexpected", { status: 500 });
    }) as typeof fetch;
    for (const bad of ["abc", "", 0, -1, 1.5, Infinity, NaN]) {
      expect(() => parsePositiveInt(bad, 12, "R2_VERIFY_CONCURRENCY")).toThrow(/Invalid R2_VERIFY_CONCURRENCY/);
      await expect(
        runVerifyR2Archives({ accountId: "acc", apiToken: "tok", concurrency: bad as never, fetchImpl: guardFetch }),
      ).rejects.toThrow(/Invalid R2_VERIFY_CONCURRENCY/);
      await expect(
        runVerifyR2Archives({ accountId: "acc", apiToken: "tok", maxRetries: bad as never, fetchImpl: guardFetch }),
      ).rejects.toThrow(/Invalid R2_VERIFY_RETRIES/);
    }
    expect(fetchCalled).toBe(0);

    // 3. Real 20-campaign-day run against workerd D1 after 0050:
    await resetPre0050Schema();
    const now = Date.UTC(2026, 11, 20, 12, 0, 0);
    await env.DB.batch([
      env.DB.prepare("INSERT INTO users (id, email, created_at) VALUES ('u1', 'v@example.com', ?)").bind(now),
      env.DB.prepare("INSERT INTO programs (id, user_id, name, created_at) VALUES ('p1', 'u1', 'Verify Camp', ?)").bind(now),
      env.DB.prepare("INSERT INTO affiliates (id, program_id, name, code, created_at) VALUES ('a1', 'p1', 'Aff', 'aff1', ?)").bind(now),
    ]);
    const existingKeys = new Set<string>();
    const manifestInserts = [];
    for (let i = 1; i <= 20; i++) {
      const day = `2026-11-${String(i).padStart(2, "0")}`;
      const rollupKey = `rollups/v1/p1/${day}.json.gz`;
      const rawKey = `raw/v1/p1/${day}/part-0000.ndjson.gz`;
      existingKeys.add(rollupKey);
      existingKeys.add(rawKey);
      manifestInserts.push(
        env.DB.prepare(
          `INSERT INTO click_archive_days
           (program_id, day, source, clicks_count, real_clicks_count, rollup_key, raw_keys_json, archived_at, pruned_at)
           VALUES ('p1', ?, 'd1', 10, 10, ?, ?, ?, ?)`,
        ).bind(day, rollupKey, JSON.stringify([rawKey]), now, now),
      );
    }
    await env.DB.batch(manifestInserts);
    await runSql(expandMigration);

    const sleeps: number[] = [];
    let d1Calls = 0;
    let maxBoundParams = 0;
    let firstKey429Pending = true;
    let dropFirstStageResponse = true;

    const makeFetch = (opts?: { forcePermanentD1Error?: boolean }): typeof fetch =>
      (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("/d1/database/") && url.endsWith("/query")) {
          d1Calls++;
          if (opts?.forcePermanentD1Error) {
            return new Response(JSON.stringify({ success: false, errors: [{ message: "syntax error" }] }), {
              status: 400,
              headers: { "Content-Type": "application/json" },
            });
          }
          const body = JSON.parse(String(init?.body ?? "{}")) as { sql: string; params?: unknown[] };
          const params = body.params ?? [];
          if (params.length > maxBoundParams) maxBoundParams = params.length;
          try {
            const stmt = params.length ? env.DB.prepare(body.sql).bind(...params) : env.DB.prepare(body.sql);
            const res = await stmt.all();
            // Simulate a dropped connection AFTER D1 commits the first staging chunk:
            // retrying the same chunk MUST succeed idempotently via ON CONFLICT DO NOTHING!
            if (dropFirstStageResponse && body.sql.includes("INSERT INTO _m0051_verified_archives")) {
              dropFirstStageResponse = false;
              throw new Error("simulated socket hang up after D1 commit");
            }
            return new Response(
              JSON.stringify({ success: true, result: [{ success: true, results: res.results }] }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          } catch (err) {
            if (String(err).includes("simulated socket hang up")) throw err;
            return new Response(
              JSON.stringify({ success: false, errors: [{ message: String(err) }] }),
              { status: 400, headers: { "Content-Type": "application/json" } },
            );
          }
        }
        const match = url.match(/\/r2\/buckets\/[^/]+\/objects\/(.+)$/);
        if (match) {
          const key = match[1].split("/").map(decodeURIComponent).join("/");
          if (firstKey429Pending) {
            firstKey429Pending = false;
            return new Response("rate limited", { status: 429, headers: { "Retry-After": "3" } });
          }
          return existingKeys.has(key) ? new Response("x", { status: 206 }) : new Response("not found", { status: 404 });
        }
        return new Response("unexpected url", { status: 500 });
      }) as typeof fetch;

    // Permanent 400 fails immediately on attempt 1 with ZERO sleeps.
    await expect(
      runVerifyR2Archives({
        accountId: "acc",
        apiToken: "tok",
        fetchImpl: makeFetch({ forcePermanentD1Error: true }),
        sleepImpl: async (ms) => { sleeps.push(ms); },
        log: () => {},
        warn: () => {},
      }),
    ).rejects.toThrow(/D1 query failed \(400\)/);
    expect(d1Calls).toBe(1);
    expect(sleeps).toEqual([]);

    // Full 20-day run succeeds despite 429 Retry-After: 3 AND simulated dropped response after committed chunk!
    d1Calls = 0;
    const result = await runVerifyR2Archives({
      accountId: "acc",
      apiToken: "tok",
      fetchImpl: makeFetch(),
      sleepImpl: async (ms) => { sleeps.push(ms); },
      nowFn: () => now,
      log: () => {},
      warn: () => {},
    });
    expect(result.skipped).toBe(false);
    expect(result.verifiedDays).toBe(20);
    expect(result.verifiedKeys).toBe(40);
    expect(result.runId).toBeTruthy();
    expect(maxBoundParams).toBe(98);
    expect(sleeps).toEqual([3000, 1000]); // 429 Retry-After: 3 + retry after dropped chunk response
    expect(retryDelayMs({ headers: { get: () => "120" } }, 1)).toBe(60_000);

    // Migration 0051 accepts the script-published snapshot and drops clicks + staging tables cleanly!
    await runSql(dropMigration);
    const leftTables = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE name IN ('clicks', 'd1_click_days', '_m0051_verified_archives', '_m0051_verified_meta')",
    ).all();
    expect(leftTables.results).toEqual([]);
  });
});
