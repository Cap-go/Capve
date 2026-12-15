import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import expandMigration from "../migrations/0050_create_converted_clicks.sql?raw";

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

/** Splits SQL statements while keeping `CREATE TRIGGER ... BEGIN ... END;` blocks intact. */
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

describe("migration 0050_create_converted_clicks (zero-downtime expand)", () => {
  it("creates converted_clicks, classifies is_sample/local_only, repoints conversions FK, and keeps old-Worker compatibility triggers working", async () => {
    for (const stmt of splitStatements(PRE_0050_SCHEMA)) {
      await env.DB.prepare(stmt).run();
    }
    for (const trig of PRE_0050_TRIGGERS) {
      await env.DB.prepare(trig).run();
    }

    const now = Date.UTC(2026, 11, 14, 12, 0, 0);
    const day = "2026-12-14";
    const partKey = `raw/v1/p1/${day}/part-0000.ndjson.gz`;

    await env.DB.batch([
      env.DB.prepare("INSERT INTO users (id, email, created_at) VALUES ('u1', 'a@example.com', ?)").bind(now),
      env.DB.prepare("INSERT INTO programs (id, user_id, name, created_at) VALUES ('p1', 'u1', 'Camp 1', ?)").bind(now),
      env.DB.prepare("INSERT INTO affiliates (id, program_id, name, code, created_at) VALUES ('a1', 'p1', 'Aff 1', 'aff1', ?)").bind(now),
      env.DB.prepare("INSERT INTO offers (id, user_id) VALUES ('o1', 'u1')"),
      // 1. Converted real click with a deleted path_id (nullified cleanly) and archived locator -> is_sample = 0, local_only = 0
      env.DB.prepare(
        `INSERT INTO clicks (id, program_id, affiliate_id, path_id, offer_id, country, sub1, cost_cents, cpa_cost_cents, created_at)
         VALUES ('clk_conv_1', 'p1', 'a1', NULL, 'o1', 'FR', 'zone_a', 15, 40, ?)`,
      ).bind(now - 3_600_000),
      // 2. Unconverted ordinary click in `clicks` (stays in `clicks`, NOT backfilled into `converted_clicks` until converted)
      env.DB.prepare(
        `INSERT INTO clicks (id, program_id, affiliate_id, country, cost_cents, created_at)
         VALUES ('clk_raw_1', 'p1', 'a1', 'US', 10, ?)`,
      ).bind(now - 1_800_000),
      // 3. Synthetic clk_test_ sample click -> is_sample = 1, local_only = 1
      env.DB.prepare(
        `INSERT INTO clicks (id, program_id, affiliate_id, user_agent, country, created_at)
         VALUES ('clk_test_1', 'p1', 'a1', 'Capve Funnel Test', 'DE', ?)`,
      ).bind(now - 900_000),
      // 4. Genuine historical POST /:id/test-funnel sample -> is_sample = 1, local_only = 1
      env.DB.prepare(
        `INSERT INTO clicks (id, program_id, affiliate_id, user_agent, cost_cents, created_at)
         VALUES ('clk_funnel_1', 'p1', 'a1', 'Capve Funnel Test', 0, ?)`,
      ).bind(now - 800_000),
      // 5. Real unsigned legacy click with spoofed `Capve Funnel Test` UA and NO R2 locator -> is_sample = 0, local_only = 1
      env.DB.prepare(
        `INSERT INTO clicks (id, program_id, affiliate_id, ip, user_agent, country, created_at)
         VALUES ('clk_spoof_ua_1', 'p1', 'a1', '203.0.113.9', 'Capve Funnel Test', 'GB', ?)`,
      ).bind(now - 700_000),
      // 6. Ordinary unsigned click with NULL UA and matching test_<id> conversion -> is_sample = 0, local_only = 0
      env.DB.prepare(
        `INSERT INTO clicks (id, program_id, affiliate_id, user_agent, cost_cents, created_at)
         VALUES ('clk_null_ua_1', 'p1', 'a1', NULL, 0, ?)`,
      ).bind(now - 650_000),
      // 7. Unarchived unconverted ordinary legacy click -> MUST backfill with is_sample = 0, local_only = 1!
      env.DB.prepare(
        `INSERT INTO clicks (id, program_id, affiliate_id, country, cost_cents, created_at)
         VALUES ('clk_unarchived_pre', 'p1', 'a1', 'JP', 12, ?)`,
      ).bind(now - 620_000),
      // 8. Unarchived converted ordinary legacy click -> MUST backfill with is_sample = 0, local_only = 1!
      env.DB.prepare(
        `INSERT INTO clicks (id, program_id, affiliate_id, country, cost_cents, created_at)
         VALUES ('clk_unarchived_conv', 'p1', 'a1', 'ES', 18, ?)`,
      ).bind(now - 610_000),
      // Conversions
      env.DB.prepare(
        `INSERT INTO conversions (id, program_id, affiliate_id, order_id, amount_cents, created_at, click_id, status, currency, event)
         VALUES ('cv1', 'p1', 'a1', 'ord1', 5000, ?, 'clk_conv_1', 'approved', 'USD', 'ftd')`,
      ).bind(now - 600_000),
      env.DB.prepare(
        `INSERT INTO conversions (id, program_id, affiliate_id, order_id, amount_cents, created_at, click_id, status, currency, event)
         VALUES ('cv2', 'p1', 'a1', 'ord2', 1000, ?, NULL, 'approved', 'EUR', 'registration')`,
      ).bind(now - 300_000),
      env.DB.prepare(
        `INSERT INTO conversions (id, program_id, affiliate_id, order_id, amount_cents, created_at, click_id, status, currency, event)
         VALUES ('cv3', 'p1', 'a1', 'test_clk_funnel_1', 0, ?, 'clk_funnel_1', 'approved', 'USD', 'test')`,
      ).bind(now - 799_000),
      env.DB.prepare(
        `INSERT INTO conversions (id, program_id, affiliate_id, order_id, amount_cents, created_at, click_id, status, currency, event)
         VALUES ('cv4', 'p1', 'a1', 'ord4', 2500, ?, 'clk_spoof_ua_1', 'approved', 'USD', 'ftd')`,
      ).bind(now - 699_000),
      env.DB.prepare(
        `INSERT INTO conversions (id, program_id, affiliate_id, order_id, amount_cents, created_at, click_id, status, currency, event)
         VALUES ('cv5', 'p1', 'a1', 'test_clk_null_ua_1', 0, ?, 'clk_null_ua_1', 'approved', 'USD', 'test')`,
      ).bind(now - 649_000),
      env.DB.prepare(
        `INSERT INTO conversions (id, program_id, affiliate_id, order_id, amount_cents, created_at, click_id, status, currency, event)
         VALUES ('cv6', 'p1', 'a1', 'ord6', 900, ?, 'clk_unarchived_conv', 'approved', 'USD', 'lead')`,
      ).bind(now - 609_000),
      // Archive metadata for has_legacy_clicks backfill
      env.DB.prepare("INSERT INTO d1_click_days (program_id, day) VALUES ('p1', '2026-12-15')"),
      env.DB.prepare(
        `INSERT INTO click_archive_days
         (program_id, day, source, clicks_count, real_clicks_count, rollup_key, raw_keys_json, archived_at, pruned_at)
         VALUES ('p1', ?, 'wae', 2, 2, ?, ?, ?, ?),
                ('p1', '2026-12-15', 'wae', 5, 5, 'rollups/v1/p1/2026-12-15.json.gz', '["raw/v1/p1/2026-12-15/part-0000.ndjson.gz"]', ?, ?),
                ('p1', '2026-12-16', 'wae', 3, 3, 'rollups/v1/p1/2026-12-16.json.gz', '["raw/v1/p1/2026-12-16/part-0000.ndjson.gz"]', ?, ?)`,
      ).bind(day, `rollups/v1/p1/${day}.json.gz`, JSON.stringify([partKey]), now, now, now, now, now, now),
      env.DB.prepare(
        "INSERT INTO legacy_click_parts (click_id, program_id, part_key) VALUES ('clk_conv_1', 'p1', ?), ('clk_raw_1', 'p1', ?), ('clk_null_ua_1', 'p1', ?)",
      ).bind(partKey, partKey, partKey),
    ]);

    for (const stmt of splitStatements(expandMigration)) {
      await env.DB.prepare(stmt).run();
    }

    // 1. Legacy tables intentionally remain intact so the live Worker stays 100% compatible during rollout.
    const keptTables = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('clicks', 'd1_click_days', 'converted_clicks') ORDER BY name",
    ).all<{ name: string }>();
    expect(keptTables.results.map((r) => r.name)).toEqual(["clicks", "converted_clicks", "d1_click_days"]);

    // 2. click_archive_days.has_legacy_clicks is backfilled accurately.
    const archiveFlags = await env.DB.prepare(
      "SELECT day, has_legacy_clicks FROM click_archive_days WHERE program_id = 'p1' ORDER BY day",
    ).all();
    expect(archiveFlags.results).toEqual([
      { day: "2026-12-14", has_legacy_clicks: 1 },
      { day: "2026-12-15", has_legacy_clicks: 1 },
      { day: "2026-12-16", has_legacy_clicks: 0 },
    ]);

    // 3. converted_clicks preserves converted clicks + samples + ALL unarchived legacy clicks with exact flags.
    const migratedClicks = await env.DB.prepare(
      "SELECT id, offer_id, country, sub1, cost_cents, cpa_cost_cents, user_agent, is_sample, local_only FROM converted_clicks ORDER BY id",
    ).all();
    expect(migratedClicks.results).toEqual([
      { id: "clk_conv_1", offer_id: "o1", country: "FR", sub1: "zone_a", cost_cents: 15, cpa_cost_cents: 40, user_agent: null, is_sample: 0, local_only: 0 },
      { id: "clk_funnel_1", offer_id: null, country: null, sub1: null, cost_cents: 0, cpa_cost_cents: null, user_agent: "Capve Funnel Test", is_sample: 1, local_only: 1 },
      { id: "clk_null_ua_1", offer_id: null, country: null, sub1: null, cost_cents: 0, cpa_cost_cents: null, user_agent: null, is_sample: 0, local_only: 0 },
      { id: "clk_spoof_ua_1", offer_id: null, country: "GB", sub1: null, cost_cents: null, cpa_cost_cents: null, user_agent: "Capve Funnel Test", is_sample: 0, local_only: 1 },
      { id: "clk_test_1", offer_id: null, country: "DE", sub1: null, cost_cents: null, cpa_cost_cents: null, user_agent: "Capve Funnel Test", is_sample: 1, local_only: 1 },
      { id: "clk_unarchived_conv", offer_id: null, country: "ES", sub1: null, cost_cents: 18, cpa_cost_cents: null, user_agent: null, is_sample: 0, local_only: 1 },
      { id: "clk_unarchived_pre", offer_id: null, country: "JP", sub1: null, cost_cents: 12, cpa_cost_cents: null, user_agent: null, is_sample: 0, local_only: 1 },
    ]);

    // 4. conversions.click_id FK now references converted_clicks(id) cleanly and preserves all 5 indexes.
    expect((await env.DB.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
    const convFks = await env.DB.prepare("PRAGMA foreign_key_list(conversions)").all<{ table: string; from: string }>();
    expect(convFks.results.find((f) => f.from === "click_id")?.table).toBe("converted_clicks");
    const convIndexes = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'conversions' AND name LIKE 'idx_conversions_%' ORDER BY name",
    ).all<{ name: string }>();
    expect(convIndexes.results.map((r) => r.name)).toEqual([
      "idx_conversions_affiliate",
      "idx_conversions_click",
      "idx_conversions_program_created",
      "idx_conversions_program_event",
      "idx_conversions_warning",
    ]);

    // 5. Old-Worker rollout compatibility checks (with PRAGMA foreign_keys = ON!):
    // 5a. Pre-existing unconverted click in `clicks` (`clk_raw_1`) receives a postback conversion
    //     from the old Worker -> trigger materializes it into `converted_clicks` BEFORE FK check!
    await env.DB.prepare(
      `INSERT INTO conversions (id, program_id, affiliate_id, order_id, amount_cents, created_at, click_id, status, currency, event)
       VALUES ('cv_late_raw', 'p1', 'a1', 'ord_late_raw', 3000, ?, 'clk_raw_1', 'approved', 'USD', 'ftd')`,
    ).bind(now + 1000).run();
    expect(
      await env.DB.prepare("SELECT id, country, is_sample, local_only FROM converted_clicks WHERE id = 'clk_raw_1'").first(),
    ).toEqual({ id: "clk_raw_1", country: "US", is_sample: 0, local_only: 0 });

    // 5b. Old Worker inserts an intervening unsigned click into `clicks` (D1/hybrid fallback)
    //     BEFORE the new Worker goes live -> IMMEDIATELY mirrored into `converted_clicks` with
    //     `is_sample = 0, local_only = 1` so the new Worker can resolve postbacks and count it
    //     in analytics even before any conversion arrives!
    await env.DB.prepare(
      `INSERT INTO clicks (id, program_id, affiliate_id, country, cost_cents, created_at)
       VALUES ('clk_old_worker_new', 'p1', 'a1', 'CA', 20, ?)`,
    ).bind(now + 2000).run();
    expect(
      await env.DB.prepare("SELECT id, country, cost_cents, is_sample, local_only FROM converted_clicks WHERE id = 'clk_old_worker_new'").first(),
    ).toEqual({ id: "clk_old_worker_new", country: "CA", cost_cents: 20, is_sample: 0, local_only: 1 });
    await env.DB.prepare(
      `INSERT INTO conversions (id, program_id, affiliate_id, order_id, amount_cents, created_at, click_id, status, currency, event)
       VALUES ('cv_old_worker', 'p1', 'a1', 'ord_old_worker', 1200, ?, 'clk_old_worker_new', 'approved', 'USD', 'lead')`,
    ).bind(now + 2500).run();

    // If the old Worker's archive cron later commits that intervening day to `click_archive_days`,
    // `local_only` clears automatically to `0` so the click is never double-counted against R2.
    const latePartKey = "raw/v1/p1/2026-12-17/part-0000.ndjson.gz";
    await env.DB.batch([
      env.DB.prepare("INSERT INTO legacy_click_parts (click_id, program_id, part_key) VALUES ('clk_old_worker_new', 'p1', ?)").bind(latePartKey),
      env.DB.prepare(
        `INSERT INTO click_archive_days
         (program_id, day, source, clicks_count, real_clicks_count, rollup_key, raw_keys_json, archived_at)
         VALUES ('p1', '2026-12-17', 'd1', 1, 1, 'rollups/v1/p1/2026-12-17.json.gz', ?, ?)`,
      ).bind(JSON.stringify([latePartKey]), now + 2600),
    ]);
    expect(
      await env.DB.prepare("SELECT id, is_sample, local_only FROM converted_clicks WHERE id = 'clk_old_worker_new'").first(),
    ).toEqual({ id: "clk_old_worker_new", is_sample: 0, local_only: 0 });

    // Also test `archiveWaeDaysToR2`'s exact reverse batch order (`source = 'wae'`, manifest FIRST,
    // locators SECOND) for both initial publish and generation refresh: both MUST clear `local_only = 0`
    // AND set `has_legacy_clicks = 1` on `click_archive_days`!
    await env.DB.prepare(
      `INSERT INTO clicks (id, program_id, affiliate_id, country, cost_cents, created_at)
       VALUES ('clk_wae_batch_1', 'p1', 'a1', 'AU', 25, ?)`,
    ).bind(now + 2610).run();
    expect(
      await env.DB.prepare("SELECT id, local_only FROM converted_clicks WHERE id = 'clk_wae_batch_1'").first(),
    ).toEqual({ id: "clk_wae_batch_1", local_only: 1 });
    const waePartV1 = "raw/v1/p1/2026-12-18/gen1-part-0000.ndjson.gz";
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO click_archive_days
         (program_id, day, source, clicks_count, real_clicks_count, rollup_key, raw_keys_json, archived_at)
         VALUES ('p1', '2026-12-18', 'wae', 2, 2, 'rollups/v1/p1/2026-12-18/gen1.json.gz', ?, ?)`,
      ).bind(JSON.stringify([waePartV1]), now + 2620),
      env.DB.prepare("INSERT INTO legacy_click_parts (click_id, program_id, part_key) VALUES ('clk_wae_batch_1', 'p1', ?)").bind(waePartV1),
    ]);
    expect(
      await env.DB.prepare("SELECT id, local_only FROM converted_clicks WHERE id = 'clk_wae_batch_1'").first(),
    ).toEqual({ id: "clk_wae_batch_1", local_only: 0 });
    expect(
      await env.DB.prepare("SELECT has_legacy_clicks FROM click_archive_days WHERE program_id = 'p1' AND day = '2026-12-18'").first(),
    ).toEqual({ has_legacy_clicks: 1 });

    // Generation refresh on `source = 'wae'` (manifest updated FIRST, new locator upserted SECOND):
    await env.DB.prepare(
      `INSERT INTO clicks (id, program_id, affiliate_id, country, cost_cents, created_at)
       VALUES ('clk_wae_batch_2', 'p1', 'a1', 'AU', 25, ?)`,
    ).bind(now + 2630).run();
    const waePartV2 = "raw/v1/p1/2026-12-18/gen2-part-0000.ndjson.gz";
    await env.DB.batch([
      env.DB.prepare(
        `UPDATE click_archive_days
         SET rollup_key = 'rollups/v1/p1/2026-12-18/gen2.json.gz', raw_keys_json = ?, archived_at = ?, has_legacy_clicks = 0
         WHERE program_id = 'p1' AND day = '2026-12-18'`,
      ).bind(JSON.stringify([waePartV2]), now + 2640),
      env.DB.prepare(
        `INSERT INTO legacy_click_parts (click_id, program_id, part_key) VALUES ('clk_wae_batch_1', 'p1', ?), ('clk_wae_batch_2', 'p1', ?)
         ON CONFLICT(click_id) DO UPDATE SET part_key = excluded.part_key`,
      ).bind(waePartV2, waePartV2),
    ]);
    expect(
      await env.DB.prepare("SELECT id, local_only FROM converted_clicks WHERE id = 'clk_wae_batch_2'").first(),
    ).toEqual({ id: "clk_wae_batch_2", local_only: 0 });
    expect(
      await env.DB.prepare("SELECT has_legacy_clicks FROM click_archive_days WHERE program_id = 'p1' AND day = '2026-12-18'").first(),
    ).toEqual({ has_legacy_clicks: 1 });

    // A pruned archived unsigned click restored into `clicks` by the old Worker on a delayed postback
    // already has a committed R2 manifest + locator, so it MUST mirror with `local_only = 0` (no double-counting).
    await env.DB.prepare(
      "INSERT INTO legacy_click_parts (click_id, program_id, part_key) VALUES ('clk_pruned_restored', 'p1', ?)",
    ).bind(partKey).run();
    await env.DB.prepare(
      `INSERT INTO clicks (id, program_id, affiliate_id, country, cost_cents, created_at)
       VALUES ('clk_pruned_restored', 'p1', 'a1', 'FR', 15, ?)`,
    ).bind(now - 500_000).run();
    expect(
      await env.DB.prepare("SELECT id, is_sample, local_only FROM converted_clicks WHERE id = 'clk_pruned_restored'").first(),
    ).toEqual({ id: "clk_pruned_restored", is_sample: 0, local_only: 0 });

    // A signed WAE click inserted into `clicks` by the old Worker during conversion materialization
    // must NOT be marked `local_only = 1` (preventing double-counting against WAE).
    await env.DB.prepare(
      `INSERT INTO clicks (id, program_id, affiliate_id, country, cost_cents, created_at)
       VALUES ('clk_w_old_worker_1', 'p1', 'a1', 'DE', 10, ?)`,
    ).bind(now + 2700).run();
    expect(
      await env.DB.prepare("SELECT id FROM converted_clicks WHERE id = 'clk_w_old_worker_1'").first(),
    ).toBeNull();
    await env.DB.prepare(
      `INSERT INTO conversions (id, program_id, affiliate_id, order_id, amount_cents, created_at, click_id, status, currency, event)
       VALUES ('cv_old_worker_wae', 'p1', 'a1', 'ord_old_worker_wae', 1500, ?, 'clk_w_old_worker_1', 'approved', 'USD', 'lead')`,
    ).bind(now + 2800).run();
    expect(
      await env.DB.prepare("SELECT id, is_sample, local_only FROM converted_clicks WHERE id = 'clk_w_old_worker_1'").first(),
    ).toEqual({ id: "clk_w_old_worker_1", is_sample: 0, local_only: 0 });

    // 5c. Old Worker updates `lp_clicked_at` on `clicks` -> synced to `converted_clicks`.
    await env.DB.prepare("UPDATE clicks SET lp_clicked_at = ? WHERE id = 'clk_old_worker_new'").bind(now + 3000).run();
    expect(
      await env.DB.prepare("SELECT lp_clicked_at FROM converted_clicks WHERE id = 'clk_old_worker_new'").first<{ lp_clicked_at: number }>(),
    ).toEqual({ lp_clicked_at: now + 3000 });

    // 5d. Old Worker runs `POST /:id/test-funnel` (insert click + test_ conversion) and later `DELETE /:id/test-funnel`.
    await env.DB.prepare(
      `INSERT INTO clicks (id, program_id, affiliate_id, user_agent, cost_cents, created_at)
       VALUES ('clk_old_funnel', 'p1', 'a1', 'Capve Funnel Test', 0, ?)`,
    ).bind(now + 4000).run();
    await env.DB.prepare(
      `INSERT INTO conversions (id, program_id, affiliate_id, order_id, amount_cents, created_at, click_id, status, currency, event)
       VALUES ('cv_old_funnel', 'p1', 'a1', 'test_clk_old_funnel', 0, ?, 'clk_old_funnel', 'approved', 'USD', 'test')`,
    ).bind(now + 4100).run();
    expect(
      await env.DB.prepare("SELECT id, is_sample, local_only FROM converted_clicks WHERE id = 'clk_old_funnel'").first(),
    ).toEqual({ id: "clk_old_funnel", is_sample: 1, local_only: 1 });
    await env.DB.prepare("DELETE FROM conversions WHERE click_id = 'clk_old_funnel'").run();
    await env.DB.prepare("DELETE FROM clicks WHERE id = 'clk_old_funnel'").run();
    expect(
      await env.DB.prepare("SELECT id FROM converted_clicks WHERE id = 'clk_old_funnel'").first(),
    ).toBeNull();

    expect((await env.DB.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
  });
});
