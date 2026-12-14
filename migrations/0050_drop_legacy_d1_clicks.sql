-- Remove legacy D1 raw click analytics (`clicks` and `d1_click_days`) now that click
-- ingestion and analytics run strictly on Workers Analytics Engine (hot 90d) + R2 (archive).
-- Preserves all converted clicks (and any active Capve Funnel Test samples) in a compact
-- `converted_clicks` table so conversion attribution joins, brand deals, and FKs stay intact.

-- Safety gate: abort migration atomically if any legacy D1 click has not yet been archived
-- to R2 (verified in both `click_archive_days` and `legacy_click_parts` with its `part_key`
-- present in the committed `raw_keys_json` manifest). Prevents accidental data loss if
-- applied before the prior WAE archive-drain release finishes sealing all legacy D1 days.
CREATE TABLE IF NOT EXISTS _m0050_archive_gate (
  unarchived_clicks INTEGER NOT NULL CHECK (unarchived_clicks = 0)
);
INSERT INTO _m0050_archive_gate (unarchived_clicks)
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
  );
DROP TABLE _m0050_archive_gate;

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
  is_unique, is_bot, is_sample, lp_clicked_at, created_at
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
  CASE WHEN c.user_agent = 'Capve Funnel Test' AND substr(c.id, 1, 6) != 'clk_w_' THEN 1 ELSE 0 END,
  c.lp_clicked_at,
  c.created_at
FROM clicks c
WHERE c.id IN (SELECT click_id FROM conversions WHERE click_id IS NOT NULL)
   OR (c.user_agent = 'Capve Funnel Test' AND substr(c.id, 1, 6) != 'clk_w_');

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
