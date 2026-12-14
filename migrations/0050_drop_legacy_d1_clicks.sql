-- Remove legacy D1 raw click analytics (`clicks` and `d1_click_days`) now that click
-- ingestion and analytics run strictly on Workers Analytics Engine (hot 90d) + R2 (archive).
-- Preserves all converted clicks (and any active Capve Funnel Test samples) in a compact
-- `converted_clicks` table so conversion attribution joins, brand deals, and FKs stay intact.

-- Safety gate: abort migration atomically if:
--   1. Any non-synthetic legacy D1 click (other than `Capve Funnel Test` rows, which the legacy
--      archiver never exports and which are preserved directly into `converted_clicks` below)
--      lacks a clean (`needs_refresh = 0`) verified `click_archive_days` manifest + matching
--      committed `legacy_click_parts` locator, or still has an unapplied row in `pending_lp_repairs`.
--   2. Pre-migration R2 object verification (`scripts/verify-r2-archives.mjs`) published an active
--      verification marker in `_m0050_verified_meta`, and any row in `click_archive_days` does not
--      match `_m0050_verified_archives` for that `active_run_id` (closing both the TOCTOU window
--      and the empty-snapshot / concurrent-deploy races between R2 verification and `DROP TABLE clicks`).
CREATE TABLE IF NOT EXISTS _m0050_verified_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  active_run_id TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS _m0050_verified_archives (
  run_id TEXT NOT NULL,
  program_id TEXT NOT NULL,
  day TEXT NOT NULL,
  rollup_key TEXT NOT NULL,
  raw_keys_json TEXT NOT NULL,
  archived_at INTEGER NOT NULL,
  staged_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (run_id, program_id, day)
);
CREATE TABLE IF NOT EXISTS _m0050_archive_gate (
  unarchived_clicks INTEGER NOT NULL CHECK (unarchived_clicks = 0),
  unverified_manifests INTEGER NOT NULL CHECK (unverified_manifests = 0)
);
INSERT INTO _m0050_archive_gate (unarchived_clicks, unverified_manifests)
SELECT
  (
    SELECT COUNT(*)
    FROM clicks c
    WHERE substr(c.id, 1, 6) != 'clk_w_'
      AND substr(c.id, 1, 9) != 'clk_test_'
      AND COALESCE(c.user_agent, '') != 'Capve Funnel Test'
      AND NOT EXISTS (
        SELECT 1
        FROM click_archive_days a
        JOIN legacy_click_parts lp
          ON lp.click_id = c.id
         AND lp.program_id = a.program_id
        WHERE a.program_id = COALESCE(c.program_id, (SELECT af.program_id FROM affiliates af WHERE af.id = c.affiliate_id))
          AND a.day = strftime('%Y-%m-%d', c.created_at / 1000, 'unixepoch')
          AND a.archived_at IS NOT NULL
          AND a.needs_refresh = 0
          AND EXISTS (SELECT 1 FROM json_each(a.raw_keys_json) je WHERE je.value = lp.part_key)
          AND NOT EXISTS (SELECT 1 FROM pending_lp_repairs r WHERE r.click_id = c.id)
      )
  ),
  CASE
    WHEN EXISTS (SELECT 1 FROM _m0050_verified_meta WHERE id = 1) THEN (
      SELECT COUNT(*)
      FROM click_archive_days a
      WHERE NOT EXISTS (
        SELECT 1
        FROM _m0050_verified_archives v
        WHERE v.run_id = (SELECT active_run_id FROM _m0050_verified_meta WHERE id = 1)
          AND v.program_id = a.program_id
          AND v.day = a.day
          AND v.rollup_key = a.rollup_key
          AND v.raw_keys_json = a.raw_keys_json
          AND v.archived_at = a.archived_at
      )
    )
    ELSE 0
  END;
DROP TABLE _m0050_archive_gate;
DROP TABLE IF EXISTS _m0050_verified_archives;
DROP TABLE IF EXISTS _m0050_verified_meta;

CREATE TABLE IF NOT EXISTS converted_clicks (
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
  is_sample INTEGER NOT NULL DEFAULT 0,
  local_only INTEGER NOT NULL DEFAULT 0,
  lp_clicked_at INTEGER,
  created_at INTEGER NOT NULL
);

INSERT OR IGNORE INTO converted_clicks (
  id, program_id, affiliate_id, ip, user_agent,
  path_id, lander_id, offer_id, creative_id,
  country, continent, region, city, device_type, os, browser,
  isp, asn, language, connection, referrer_domain, external_id,
  sub1, sub2, sub3, sub4, sub5, sub6, sub7, sub8, sub9, sub10,
  cost_cents, traffic_source_id, cpa_cost_cents,
  is_unique, is_bot, is_sample, local_only, lp_clicked_at, created_at
)
SELECT
  c.id,
  COALESCE(c.program_id, (SELECT a.program_id FROM affiliates a WHERE a.id = c.affiliate_id)),
  c.affiliate_id,
  c.ip,
  c.user_agent,
  (SELECT id FROM paths WHERE id = c.path_id),
  (SELECT id FROM landers WHERE id = c.lander_id),
  (SELECT id FROM offers WHERE id = c.offer_id),
  c.creative_id,
  c.country,
  c.continent,
  c.region,
  c.city,
  c.device_type,
  c.os,
  c.browser,
  c.isp,
  c.asn,
  c.language,
  c.connection,
  c.referrer_domain,
  c.external_id,
  c.sub1,
  c.sub2,
  c.sub3,
  c.sub4,
  c.sub5,
  c.sub6,
  c.sub7,
  c.sub8,
  c.sub9,
  c.sub10,
  c.cost_cents,
  c.traffic_source_id,
  c.cpa_cost_cents,
  c.is_unique,
  c.is_bot,
  CASE
    WHEN substr(c.id, 1, 9) = 'clk_test_'
      OR (
        COALESCE(c.user_agent, '') = 'Capve Funnel Test'
        AND substr(c.id, 1, 6) != 'clk_w_'
        AND c.ip IS NULL
        AND c.offer_id IS NULL
        AND c.lander_id IS NULL
        AND c.path_id IS NULL
        AND EXISTS (
          SELECT 1
          FROM conversions cv
          WHERE cv.click_id = c.id
            AND cv.order_id = 'test_' || c.id
            AND cv.event = 'test'
            AND cv.amount_cents = 0
        )
      )
    THEN 1
    ELSE 0
  END,
  CASE
    WHEN substr(c.id, 1, 9) = 'clk_test_'
      OR (
        COALESCE(c.user_agent, '') = 'Capve Funnel Test'
        AND substr(c.id, 1, 6) != 'clk_w_'
        AND NOT EXISTS (
          SELECT 1
          FROM click_archive_days a
          JOIN legacy_click_parts lp
            ON lp.click_id = c.id
           AND lp.program_id = a.program_id
          WHERE a.program_id = COALESCE(c.program_id, (SELECT af.program_id FROM affiliates af WHERE af.id = c.affiliate_id))
            AND a.day = strftime('%Y-%m-%d', c.created_at / 1000, 'unixepoch')
            AND a.archived_at IS NOT NULL
            AND EXISTS (SELECT 1 FROM json_each(a.raw_keys_json) je WHERE je.value = lp.part_key)
        )
      )
    THEN 1
    ELSE 0
  END,
  c.lp_clicked_at,
  c.created_at
FROM clicks c
WHERE c.id IN (SELECT click_id FROM conversions WHERE click_id IS NOT NULL)
   OR substr(c.id, 1, 9) = 'clk_test_'
   OR (COALESCE(c.user_agent, '') = 'Capve Funnel Test' AND substr(c.id, 1, 6) != 'clk_w_');

CREATE INDEX IF NOT EXISTS idx_converted_clicks_program_created
  ON converted_clicks(program_id, created_at);
CREATE INDEX IF NOT EXISTS idx_converted_clicks_program_creative
  ON converted_clicks(program_id, creative_id) WHERE creative_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_converted_clicks_offer
  ON converted_clicks(offer_id) WHERE offer_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_converted_clicks_lander
  ON converted_clicks(lander_id) WHERE lander_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_converted_clicks_samples
  ON converted_clicks(program_id, created_at) WHERE is_sample = 1;
CREATE INDEX IF NOT EXISTS idx_converted_clicks_local_only
  ON converted_clicks(program_id, created_at) WHERE local_only = 1;

-- Re-point conversions.click_id FK from `clicks` to `converted_clicks`.
CREATE TABLE conversions_new (
  id TEXT PRIMARY KEY,
  program_id TEXT NOT NULL REFERENCES programs(id),
  affiliate_id TEXT NOT NULL REFERENCES affiliates(id),
  order_id TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  click_id TEXT REFERENCES converted_clicks(id),
  status TEXT NOT NULL DEFAULT 'lead',
  status2 TEXT,
  currency TEXT NOT NULL DEFAULT 'USD',
  updated_at INTEGER,
  event TEXT,
  warning_flags TEXT,
  UNIQUE(program_id, order_id)
);

INSERT INTO conversions_new (
  id, program_id, affiliate_id, order_id, amount_cents, created_at,
  click_id, status, status2, currency, updated_at, event, warning_flags
)
SELECT
  id, program_id, affiliate_id, order_id, amount_cents, created_at,
  click_id, status, status2, currency, updated_at, event, warning_flags
FROM conversions;

DROP TABLE conversions;
ALTER TABLE conversions_new RENAME TO conversions;

CREATE INDEX IF NOT EXISTS idx_conversions_affiliate ON conversions(affiliate_id);
CREATE INDEX IF NOT EXISTS idx_conversions_program ON conversions(program_id);
CREATE INDEX IF NOT EXISTS idx_conversions_click ON conversions(click_id);
CREATE INDEX IF NOT EXISTS idx_conversions_program_event ON conversions(program_id, event);
CREATE INDEX IF NOT EXISTS idx_conversions_program_created ON conversions(program_id, created_at);
CREATE INDEX IF NOT EXISTS idx_conversions_warning
  ON conversions(program_id, warning_flags) WHERE warning_flags IS NOT NULL;

-- Track which archived campaign-days contain legacy/fallback non-`clk_w_` D1 clicks so
-- hot WAE reads keep serving those archived ordinary clicks from R2 without double-counting
-- signed WAE clicks, even on post-cutover days that recorded D1 fallback traffic.
ALTER TABLE click_archive_days ADD COLUMN has_legacy_clicks INTEGER NOT NULL DEFAULT 0;
UPDATE click_archive_days
SET has_legacy_clicks = 1
WHERE source = 'd1'
   OR (program_id, day) IN (SELECT program_id, day FROM d1_click_days)
   OR (program_id, day) IN (
     SELECT DISTINCT
       COALESCE(c.program_id, (SELECT af.program_id FROM affiliates af WHERE af.id = c.affiliate_id)),
       strftime('%Y-%m-%d', c.created_at / 1000, 'unixepoch')
     FROM clicks c
     WHERE substr(c.id, 1, 6) != 'clk_w_'
       AND substr(c.id, 1, 9) != 'clk_test_'
       AND COALESCE(c.user_agent, '') != 'Capve Funnel Test'
   );

-- Drop legacy D1 click triggers, raw `clicks` table, and `d1_click_days`.
DROP TRIGGER IF EXISTS billing_count_click;
DROP TRIGGER IF EXISTS d1_click_day_insert;
DROP TRIGGER IF EXISTS invalidate_d1_export;
DROP TABLE IF EXISTS clicks;
DROP TABLE IF EXISTS d1_click_days;
