import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import dropLegacyMigration from "../migrations/0050_drop_legacy_d1_clicks.sql?raw";
import {
  retryDelayMs,
  runVerifyR2Archives,
  VERIFIED_ARCHIVE_CHUNK_SIZE,
} from "../scripts/verify-r2-archives.mjs";

const PRE_0050_SCHEMA = `
CREATE TABLE users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);
CREATE TABLE programs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE affiliates (
  id TEXT PRIMARY KEY,
  program_id TEXT NOT NULL REFERENCES programs(id),
  name TEXT NOT NULL,
  code TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);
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
  path_id TEXT,
  lander_id TEXT,
  offer_id TEXT,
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
  cost_cents REAL,
  traffic_source_id TEXT,
  cpa_cost_cents REAL,
  is_unique INTEGER NOT NULL DEFAULT 1,
  is_bot INTEGER NOT NULL DEFAULT 0,
  lp_clicked_at INTEGER,
  visitor_hash TEXT,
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
  return sql
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n")
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
}

describe("migration 0050_drop_legacy_d1_clicks", () => {
  it("migrates converted and funnel-test clicks into converted_clicks, preserves conversions FK, and drops clicks + d1_click_days + legacy triggers", async () => {
    for (const stmt of PRE_0050_SCHEMA.split(";").map((s) => s.trim()).filter(Boolean)) {
      await env.DB.prepare(stmt).run();
    }
    for (const trig of PRE_0050_TRIGGERS) {
      await env.DB.prepare(trig).run();
    }

    const now = Date.UTC(2026, 11, 14, 12, 0, 0);
    await env.DB.batch([
      env.DB.prepare("INSERT INTO users (id, email, created_at) VALUES ('u1', 'u1@example.com', ?)").bind(now),
      env.DB.prepare("INSERT INTO programs (id, user_id, name, created_at) VALUES ('p1', 'u1', 'Camp 1', ?)").bind(now),
      env.DB.prepare("INSERT INTO affiliates (id, program_id, name, code, created_at) VALUES ('a1', 'p1', 'Aff 1', 'aff1', ?)").bind(now),
      env.DB.prepare("INSERT INTO offers (id, user_id) VALUES ('o1', 'u1')"),
      // 1. Converted click (with a dangling path_id that must be nulled cleanly to satisfy FK)
      env.DB.prepare(
        `INSERT INTO clicks (id, program_id, affiliate_id, path_id, offer_id, country, sub1, cost_cents, cpa_cost_cents, created_at)
         VALUES ('clk_conv_1', 'p1', 'a1', 'deleted_path', 'o1', 'FR', 'zone_a', 15, 40, ?)`,
      ).bind(now - 3_600_000),
      // 2. Unconverted regular click (must be dropped)
      env.DB.prepare(
        `INSERT INTO clicks (id, program_id, affiliate_id, country, sub1, cost_cents, created_at)
         VALUES ('clk_raw_1', 'p1', 'a1', 'US', 'zone_b', 10, ?)`,
      ).bind(now - 1_800_000),
      // 3. Synthetic clk_test_ sample click (must be kept in converted_clicks with is_sample = 1)
      env.DB.prepare(
        `INSERT INTO clicks (id, program_id, affiliate_id, user_agent, country, created_at)
         VALUES ('clk_test_1', 'p1', 'a1', 'Capve Funnel Test', 'DE', ?)`,
      ).bind(now - 900_000),
      // 4. Genuine historical POST /:id/test-funnel sample (ordinary clk_ ID + null IP/targets + test_<id> conversion)
      env.DB.prepare(
        `INSERT INTO clicks (id, program_id, affiliate_id, user_agent, cost_cents, created_at)
         VALUES ('clk_funnel_1', 'p1', 'a1', 'Capve Funnel Test', 0, ?)`,
      ).bind(now - 800_000),
      // 5. Real ordinary unsigned click that happens to carry `User-Agent: Capve Funnel Test`
      //    (the legacy archiver never archived this UA, so it must NOT deadlock migration 0050,
      //    and must be preserved in converted_clicks with is_sample = 0 so clearing samples never drops it).
      env.DB.prepare(
        `INSERT INTO clicks (id, program_id, affiliate_id, ip, user_agent, country, created_at)
         VALUES ('clk_spoof_ua_1', 'p1', 'a1', '203.0.113.42', 'Capve Funnel Test', 'GB', ?)`,
      ).bind(now - 700_000),
      // 6. Ordinary unsigned click with NULL user_agent, NULL IP/targets, and a matching zero-amount
      //    `test_<id>` conversion: MUST still require archive coverage (no SQL NULL 3-valued bypass!)
      //    and migrate with is_sample = 0.
      env.DB.prepare(
        `INSERT INTO clicks (id, program_id, affiliate_id, user_agent, cost_cents, created_at)
         VALUES ('clk_null_ua_1', 'p1', 'a1', NULL, 0, ?)`,
      ).bind(now - 600_000),
      // 7. Conversions
      env.DB.prepare(
        `INSERT INTO conversions (id, program_id, affiliate_id, order_id, amount_cents, created_at, click_id, status, currency, event)
         VALUES ('cv1', 'p1', 'a1', 'ord1', 5000, ?, 'clk_conv_1', 'approved', 'USD', 'ftd'),
                ('cv2', 'p1', 'a1', 'ord2', 1000, ?, NULL, 'approved', 'EUR', 'registration'),
                ('cv3', 'p1', 'a1', 'test_clk_funnel_1', 0, ?, 'clk_funnel_1', 'approved', 'USD', 'test'),
                ('cv4', 'p1', 'a1', 'ord4', 2500, ?, 'clk_spoof_ua_1', 'approved', 'USD', 'ftd'),
                ('cv5', 'p1', 'a1', 'test_clk_null_ua_1', 0, ?, 'clk_null_ua_1', 'approved', 'USD', 'test')`,
      ).bind(now - 1_000, now, now - 800_000, now - 500, now - 400),
    ]);

    // Execute the exact production migration SQL statement by statement (strip SQL line comments first).
    const runMigration = async () => {
      const stripped = dropLegacyMigration
        .split("\n")
        .filter((line) => !line.trim().startsWith("--"))
        .join("\n");
      for (const stmt of stripped.split(";").map((s) => s.trim()).filter(Boolean)) {
        await env.DB.prepare(stmt).run();
      }
    };

    // 1. Before archival: migration MUST abort at _m0050_archive_gate without dropping `clicks`.
    await expect(runMigration()).rejects.toThrow(/CHECK constraint failed|unarchived_clicks/i);
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM clicks").first<number>("n"),
    ).toBe(6);

    // 2. Partial archival (click_archive_days exists, but legacy_click_parts locator points to an
    //    uncommitted part key or misses a click): migration MUST still abort.
    const day = "2026-12-14";
    const partKey = `raw/v1/p1/${day}/part-0000.ndjson.gz`;
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO click_archive_days
         (program_id, day, source, clicks_count, real_clicks_count, rollup_key, raw_keys_json, archived_at, pruned_at)
         VALUES ('p1', ?, 'wae', 2, 2, ?, ?, ?, ?)`,
      ).bind(day, `rollups/v1/p1/${day}.json.gz`, JSON.stringify([partKey]), now, now),
      env.DB.prepare(
        "INSERT INTO legacy_click_parts (click_id, program_id, part_key) VALUES ('clk_conv_1', 'p1', ?)",
      ).bind(partKey),
      // Wrong part key for clk_raw_1 (not in raw_keys_json) -> still rejected.
      env.DB.prepare(
        "INSERT INTO legacy_click_parts (click_id, program_id, part_key) VALUES ('clk_raw_1', 'p1', 'raw/v1/p1/stale.ndjson.gz')",
      ),
    ]);
    await expect(runMigration()).rejects.toThrow(/CHECK constraint failed|unarchived_clicks/i);

    // 3. Stale archive (`needs_refresh = 1`) or pending LP repair for a legacy click MUST abort.
    await env.DB.batch([
      env.DB.prepare("UPDATE legacy_click_parts SET part_key = ? WHERE click_id = 'clk_raw_1'").bind(partKey),
      env.DB.prepare("UPDATE click_archive_days SET needs_refresh = 1 WHERE program_id = 'p1' AND day = ?").bind(day),
    ]);
    await expect(runMigration()).rejects.toThrow(/CHECK constraint failed|unarchived_clicks/i);

    await env.DB.batch([
      env.DB.prepare("UPDATE click_archive_days SET needs_refresh = 0 WHERE program_id = 'p1' AND day = ?").bind(day),
      env.DB.prepare(
        "INSERT INTO pending_lp_repairs (click_id, program_id, created_at, visited_at, retry_at) VALUES ('clk_raw_1', 'p1', ?, ?, ?)",
      ).bind(now - 1_800_000, now, now),
    ]);
    await expect(runMigration()).rejects.toThrow(/CHECK constraint failed|unarchived_clicks/i);

    // 4. Ordinary unsigned click with NULL user_agent + matching test_<id> conversion MUST still
    //    require archive coverage (no SQL three-valued logic bypass!).
    await env.DB.prepare("DELETE FROM pending_lp_repairs WHERE click_id = 'clk_raw_1'").run();
    await expect(runMigration()).rejects.toThrow(/CHECK constraint failed|unarchived_clicks/i);

    // 5. Add locator for clk_null_ua_1 (note: clk_spoof_ua_1 intentionally has NO archive locator,
    //    matching the legacy archiver which skipped `Capve Funnel Test` rows, so it must not deadlock).
    //    Also test empty-snapshot verification marker and concurrent-deploy run_id isolation!
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO legacy_click_parts (click_id, program_id, part_key) VALUES ('clk_null_ua_1', 'p1', ?)",
      ).bind(partKey),
      env.DB.prepare("INSERT INTO d1_click_days (program_id, day) VALUES ('p1', '2026-12-15')"),
      env.DB.prepare(
        `INSERT INTO click_archive_days
         (program_id, day, source, clicks_count, real_clicks_count, rollup_key, raw_keys_json, archived_at, pruned_at)
         VALUES ('p1', '2026-12-15', 'wae', 5, 5, 'rollups/v1/p1/2026-12-15.json.gz', '["raw/v1/p1/2026-12-15/part-0000.ndjson.gz"]', ?, ?),
                ('p1', '2026-12-16', 'wae', 3, 3, 'rollups/v1/p1/2026-12-16.json.gz', '["raw/v1/p1/2026-12-16/part-0000.ndjson.gz"]', ?, ?)`,
      ).bind(now, now, now, now),
      // 5a. Empty verified snapshot (active_run_id exists with 0 verified rows while manifests exist) -> MUST abort!
      env.DB.prepare("INSERT OR REPLACE INTO _m0050_verified_meta (id, active_run_id) VALUES (1, 'run_empty')"),
    ]);
    await expect(runMigration()).rejects.toThrow(/CHECK constraint failed|unverified_manifests/i);

    // 5b. Concurrent-deploy interleaving:
    //     - An abandoned run (`run_old`, staged > 1h ago) exists alongside an in-progress run
    //       (`run_in_progress`, staged now).
    //     - Another deploy (`run_good`, staged now) publishes `active_run_id = 'run_good'` and runs
    //       the same stale-run cleanup as `scripts/verify-r2-archives.mjs` (`staged_at < now - 1h`).
    //     - Verify `run_old` is pruned while `run_in_progress` is NOT deleted mid-staging, so when
    //       `run_in_progress` finishes staging and publishes `active_run_id`, migration 0050 succeeds!
    const oldStagedAt = now - 2 * 60 * 60 * 1000;
    const staleBefore = now - 60 * 60 * 1000;
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO _m0050_verified_archives (run_id, program_id, day, rollup_key, raw_keys_json, archived_at, staged_at)
         SELECT 'run_old', program_id, day, rollup_key, raw_keys_json, archived_at, ? FROM click_archive_days WHERE day = '2026-12-14'`,
      ).bind(oldStagedAt),
      env.DB.prepare(
        `INSERT INTO _m0050_verified_archives (run_id, program_id, day, rollup_key, raw_keys_json, archived_at, staged_at)
         SELECT 'run_in_progress', program_id, day, rollup_key, raw_keys_json, archived_at, ? FROM click_archive_days WHERE day = '2026-12-14'`,
      ).bind(now),
      env.DB.prepare(
        `INSERT INTO _m0050_verified_archives (run_id, program_id, day, rollup_key, raw_keys_json, archived_at, staged_at)
         SELECT 'run_good', program_id, day, rollup_key, raw_keys_json, archived_at, ? FROM click_archive_days`,
      ).bind(now),
      env.DB.prepare("UPDATE _m0050_verified_meta SET active_run_id = 'run_good' WHERE id = 1"),
      env.DB.prepare(
        `DELETE FROM _m0050_verified_archives
         WHERE run_id != (SELECT active_run_id FROM _m0050_verified_meta WHERE id = 1)
           AND staged_at < ?`,
      ).bind(staleBefore),
    ]);
    const remainingRuns = await env.DB.prepare(
      "SELECT DISTINCT run_id FROM _m0050_verified_archives ORDER BY run_id",
    ).all<{ run_id: string }>();
    expect(remainingRuns.results.map((r) => r.run_id)).toEqual(["run_good", "run_in_progress"]);
    // Now `run_in_progress` finishes staging the remaining manifest rows and switches `active_run_id`.
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO _m0050_verified_archives (run_id, program_id, day, rollup_key, raw_keys_json, archived_at, staged_at)
         SELECT 'run_in_progress', program_id, day, rollup_key, raw_keys_json, archived_at, ? FROM click_archive_days WHERE day != '2026-12-14'`,
      ).bind(now),
      env.DB.prepare("UPDATE _m0050_verified_meta SET active_run_id = 'run_in_progress' WHERE id = 1"),
    ]);
    await runMigration();

    const archiveFlags = await env.DB.prepare(
      "SELECT day, has_legacy_clicks FROM click_archive_days WHERE program_id = 'p1' ORDER BY day",
    ).all();
    expect(archiveFlags.results).toEqual([
      { day: "2026-12-14", has_legacy_clicks: 1 },
      { day: "2026-12-15", has_legacy_clicks: 1 },
      { day: "2026-12-16", has_legacy_clicks: 0 },
    ]);

    // Legacy tables, triggers, and temporary safety gate tables must be completely removed.
    const legacyObjects = await env.DB.prepare(
      `SELECT type, name FROM sqlite_master
       WHERE name IN ('clicks', 'd1_click_days', '_m0050_archive_gate', '_m0050_verified_archives', '_m0050_verified_meta', 'billing_count_click', 'd1_click_day_insert', 'invalidate_d1_export')`,
    ).all();
    expect(legacyObjects.results).toEqual([]);

    // converted_clicks preserves:
    // - archived converted clicks with is_sample = 0, local_only = 0 (counted from R2, never duplicated),
    // - unarchived legacy spoofed-UA clicks (clk_spoof_ua_1) with is_sample = 0, local_only = 1
    //   (disjoint local analytics source, never deleted by DELETE /test-funnel), and
    // - genuine funnel-test samples (clk_funnel_1, clk_test_1) with is_sample = 1, local_only = 1.
    const migratedClicks = await env.DB.prepare(
      "SELECT id, path_id, offer_id, country, sub1, cost_cents, cpa_cost_cents, user_agent, is_sample, local_only FROM converted_clicks ORDER BY id",
    ).all();
    expect(migratedClicks.results).toEqual([
      {
        id: "clk_conv_1",
        path_id: null,
        offer_id: "o1",
        country: "FR",
        sub1: "zone_a",
        cost_cents: 15,
        cpa_cost_cents: 40,
        user_agent: null,
        is_sample: 0,
        local_only: 0,
      },
      {
        id: "clk_funnel_1",
        path_id: null,
        offer_id: null,
        country: null,
        sub1: null,
        cost_cents: 0,
        cpa_cost_cents: null,
        user_agent: "Capve Funnel Test",
        is_sample: 1,
        local_only: 1,
      },
      {
        id: "clk_null_ua_1",
        path_id: null,
        offer_id: null,
        country: null,
        sub1: null,
        cost_cents: 0,
        cpa_cost_cents: null,
        user_agent: null,
        is_sample: 0,
        local_only: 0,
      },
      {
        id: "clk_spoof_ua_1",
        path_id: null,
        offer_id: null,
        country: "GB",
        sub1: null,
        cost_cents: null,
        cpa_cost_cents: null,
        user_agent: "Capve Funnel Test",
        is_sample: 0,
        local_only: 1,
      },
      {
        id: "clk_test_1",
        path_id: null,
        offer_id: null,
        country: "DE",
        sub1: null,
        cost_cents: null,
        cpa_cost_cents: null,
        user_agent: "Capve Funnel Test",
        is_sample: 1,
        local_only: 1,
      },
    ]);

    // All conversions are preserved and conversions.click_id FK now references converted_clicks(id).
    const conversions = await env.DB.prepare(
      "SELECT id, click_id, amount_cents, currency, event FROM conversions ORDER BY id",
    ).all();
    expect(conversions.results).toEqual([
      { id: "cv1", click_id: "clk_conv_1", amount_cents: 5000, currency: "USD", event: "ftd" },
      { id: "cv2", click_id: null, amount_cents: 1000, currency: "EUR", event: "registration" },
      { id: "cv3", click_id: "clk_funnel_1", amount_cents: 0, currency: "USD", event: "test" },
      { id: "cv4", click_id: "clk_spoof_ua_1", amount_cents: 2500, currency: "USD", event: "ftd" },
      { id: "cv5", click_id: "clk_null_ua_1", amount_cents: 0, currency: "USD", event: "test" },
    ]);

    const fkCheck = await env.DB.prepare("PRAGMA foreign_key_check").all();
    expect(fkCheck.results).toEqual([]);
    const convFks = await env.DB.prepare("PRAGMA foreign_key_list(conversions)").all<{ table: string; from: string }>();
    expect(convFks.results.find((f) => f.from === "click_id")?.table).toBe("converted_clicks");
  });

  it("verify-r2-archives handles >14 campaign-days under D1's 100-bind limit without retrying permanent errors", async () => {
    expect(VERIFIED_ARCHIVE_CHUNK_SIZE).toBe(14);
    expect(VERIFIED_ARCHIVE_CHUNK_SIZE * 7).toBeLessThanOrEqual(100);

    // Build a fresh pre-0050 schema with 20 archived campaign-days (20 * 7 = 140 params total,
    // exercising multi-chunk staging against real workerd D1).
    const tables = await env.DB.prepare(
      "SELECT type, name FROM sqlite_master WHERE type IN ('table', 'trigger') AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'",
    ).all<{ type: string; name: string }>();
    await env.DB.prepare("PRAGMA foreign_keys = OFF").run();
    for (const row of tables.results) {
      await env.DB.prepare(`DROP ${row.type === "trigger" ? "TRIGGER" : "TABLE"} IF EXISTS "${row.name}"`).run();
    }
    await env.DB.prepare("PRAGMA foreign_keys = ON").run();
    for (const stmt of splitStatements(PRE_0050_SCHEMA)) {
      await env.DB.prepare(stmt).run();
    }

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

    const sleeps: number[] = [];
    let d1Calls = 0;
    let maxBoundParams = 0;
    let firstKey429Pending = true;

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
            return new Response(
              JSON.stringify({ success: true, result: [{ success: true, results: res.results }] }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          } catch (err) {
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
          if (existingKeys.has(key)) {
            return new Response("x", { status: 206 });
          }
          return new Response("not found", { status: 404 });
        }
        return new Response("unexpected url", { status: 500 });
      }) as typeof fetch;

    // 1. Permanent D1 400 error MUST fail immediately on attempt 1 with ZERO sleeps/retries.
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

    // 2. Real 20-day run on a fresh staging table succeeds cleanly, respects Retry-After (3000ms),
    //    stays strictly under D1's 100-bind limit, and makes zero failing ALTER TABLE retries!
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
    expect(maxBoundParams).toBe(98); // 14 rows * 7 columns = 98 <= 100
    expect(sleeps).toEqual([3000]); // only the single injected 429 Retry-After: 3
    expect(retryDelayMs({ headers: { get: () => "120" } }, 1)).toBe(60_000);

    // 3. Migration 0050 accepts the script-published snapshot and drops the staging tables.
    for (const stmt of splitStatements(dropLegacyMigration)) {
      await env.DB.prepare(stmt).run();
    }
    const leftStaging = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE name IN ('clicks', '_m0050_verified_archives', '_m0050_verified_meta')",
    ).all();
    expect(leftStaging.results).toEqual([]);
  });
});
