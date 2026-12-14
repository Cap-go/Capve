-- Phase 2a (zero-downtime expand) of removing legacy D1 click analytics.
-- Creates the compact `converted_clicks` table, backfills all converted clicks, synthetic
-- `Capve Funnel Test` samples, and any unarchived unsigned legacy clicks (`local_only = 1`),
-- re-points `conversions.click_id` to `converted_clicks(id)`, and adds `click_archive_days.has_legacy_clicks`.
--
-- Legacy `clicks` and `d1_click_days` tables intentionally remain intact through this migration
-- alongside compatibility triggers so the previous Worker revision can continue handling click-ID
-- postbacks, LP updates, and D1/hybrid fallback writes with zero errors until the new Worker is
-- live and verified. A subsequent contract migration (`0051_drop_legacy_d1_clicks.sql`) verifies
-- R2 archive objects and drops `clicks`, `d1_click_days`, and all legacy/compatibility triggers
-- once no live Worker references them.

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
        substr(c.id, 1, 6) != 'clk_w_'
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
   OR (
     substr(c.id, 1, 6) != 'clk_w_'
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
   );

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

CREATE INDEX IF NOT EXISTS idx_conversions_program_created
  ON conversions(program_id, created_at);
CREATE INDEX IF NOT EXISTS idx_conversions_click
  ON conversions(click_id) WHERE click_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_conversions_affiliate
  ON conversions(affiliate_id);
CREATE INDEX IF NOT EXISTS idx_conversions_program_event
  ON conversions(program_id, event);
CREATE INDEX IF NOT EXISTS idx_conversions_warning
  ON conversions(program_id, warning_flags) WHERE warning_flags IS NOT NULL;

-- Remember which archived campaign-days contain ordinary legacy D1 clicks (pre-cutover or
-- historical D1 fallback days) so hot-window reads keep serving them from R2 alongside live WAE
-- even after `clicks` and `d1_click_days` are dropped in the subsequent contract migration.
ALTER TABLE click_archive_days ADD COLUMN has_legacy_clicks INTEGER NOT NULL DEFAULT 0;
UPDATE click_archive_days
SET has_legacy_clicks = 1
WHERE source = 'd1'
   OR EXISTS (
     SELECT 1
     FROM d1_click_days d
     WHERE d.program_id = click_archive_days.program_id
       AND d.day = click_archive_days.day
   )
   OR EXISTS (
     SELECT 1
     FROM clicks c
     WHERE COALESCE(c.program_id, (SELECT af.program_id FROM affiliates af WHERE af.id = c.affiliate_id)) = click_archive_days.program_id
       AND strftime('%Y-%m-%d', c.created_at / 1000, 'unixepoch') = click_archive_days.day
       AND substr(c.id, 1, 6) != 'clk_w_'
       AND substr(c.id, 1, 9) != 'clk_test_'
   );

-- Rollout compatibility triggers: while the previous Worker revision is still serving traffic
-- (before the new Worker deploys, or if Worker upload is retried):
--   1. Any new unsigned click written into `clicks` (e.g., D1/hybrid fallback click during rollout)
--      is immediately mirrored into `converted_clicks` with `local_only = 1` so the new Worker can
--      both resolve delayed postbacks (`getClickById`) and count it in analytics without consulting
--      `clicks`. If the old Worker's archive cron later commits that day to `click_archive_days`,
--      `local_only` is cleared to `0` to prevent double-counting against R2.
--   2. Any conversion inserted or updated against a click that lives only in `clicks` (such as a
--      pre-existing unconverted click or a signed `clk_w_` click materialized by the old Worker)
--      automatically materializes that click into `converted_clicks` BEFORE SQLite checks
--      `conversions.click_id REFERENCES converted_clicks(id)`.
CREATE TRIGGER IF NOT EXISTS compat_mirror_clicks_insert_to_converted
AFTER INSERT ON clicks
WHEN substr(NEW.id, 1, 6) != 'clk_w_'
BEGIN
  INSERT OR IGNORE INTO converted_clicks (
    id, program_id, affiliate_id, ip, user_agent,
    path_id, lander_id, offer_id, creative_id,
    country, continent, region, city, device_type, os, browser,
    isp, asn, language, connection, referrer_domain, external_id,
    sub1, sub2, sub3, sub4, sub5, sub6, sub7, sub8, sub9, sub10,
    cost_cents, traffic_source_id, cpa_cost_cents,
    is_unique, is_bot, is_sample, local_only, lp_clicked_at, created_at
  )
  VALUES (
    NEW.id,
    COALESCE(NEW.program_id, (SELECT a.program_id FROM affiliates a WHERE a.id = NEW.affiliate_id)),
    NEW.affiliate_id,
    NEW.ip,
    NEW.user_agent,
    (SELECT id FROM paths WHERE id = NEW.path_id),
    (SELECT id FROM landers WHERE id = NEW.lander_id),
    (SELECT id FROM offers WHERE id = NEW.offer_id),
    NEW.creative_id,
    NEW.country,
    NEW.continent,
    NEW.region,
    NEW.city,
    NEW.device_type,
    NEW.os,
    NEW.browser,
    NEW.isp,
    NEW.asn,
    NEW.language,
    NEW.connection,
    NEW.referrer_domain,
    NEW.external_id,
    NEW.sub1,
    NEW.sub2,
    NEW.sub3,
    NEW.sub4,
    NEW.sub5,
    NEW.sub6,
    NEW.sub7,
    NEW.sub8,
    NEW.sub9,
    NEW.sub10,
    NEW.cost_cents,
    NEW.traffic_source_id,
    NEW.cpa_cost_cents,
    NEW.is_unique,
    NEW.is_bot,
    CASE WHEN substr(NEW.id, 1, 9) = 'clk_test_' THEN 1 ELSE 0 END,
    CASE
      WHEN substr(NEW.id, 1, 9) = 'clk_test_'
        OR NOT EXISTS (
          SELECT 1
          FROM click_archive_days a
          JOIN legacy_click_parts lp
            ON lp.click_id = NEW.id
           AND lp.program_id = a.program_id
          WHERE a.program_id = COALESCE(NEW.program_id, (SELECT af.program_id FROM affiliates af WHERE af.id = NEW.affiliate_id))
            AND a.day = strftime('%Y-%m-%d', NEW.created_at / 1000, 'unixepoch')
            AND a.archived_at IS NOT NULL
            AND EXISTS (SELECT 1 FROM json_each(a.raw_keys_json) je WHERE je.value = lp.part_key)
        )
      THEN 1
      ELSE 0
    END,
    NEW.lp_clicked_at,
    NEW.created_at
  );
END;

CREATE TRIGGER IF NOT EXISTS compat_mark_funnel_sample_on_conv_insert
AFTER INSERT ON conversions
WHEN NEW.click_id IS NOT NULL
  AND NEW.event = 'test'
  AND NEW.amount_cents = 0
  AND NEW.order_id = 'test_' || NEW.click_id
BEGIN
  UPDATE converted_clicks
  SET is_sample = 1, local_only = 1
  WHERE id = NEW.click_id
    AND is_sample = 0
    AND COALESCE(user_agent, '') = 'Capve Funnel Test'
    AND substr(id, 1, 6) != 'clk_w_'
    AND ip IS NULL
    AND offer_id IS NULL
    AND lander_id IS NULL
    AND path_id IS NULL;
END;

CREATE TRIGGER IF NOT EXISTS compat_clear_local_only_on_archive_insert
AFTER INSERT ON click_archive_days
WHEN NEW.archived_at IS NOT NULL
  AND (
    (NEW.source = 'd1' AND NEW.has_legacy_clicks = 0)
    OR EXISTS (
      SELECT 1 FROM converted_clicks
      WHERE program_id = NEW.program_id AND local_only = 1 AND is_sample = 0
    )
  )
BEGIN
  UPDATE converted_clicks
  SET local_only = 0
  WHERE program_id = NEW.program_id
    AND local_only = 1
    AND is_sample = 0
    AND EXISTS (
      SELECT 1
      FROM legacy_click_parts lp
      WHERE lp.click_id = converted_clicks.id
        AND lp.program_id = NEW.program_id
        AND EXISTS (SELECT 1 FROM json_each(NEW.raw_keys_json) je WHERE je.value = lp.part_key)
    );
  UPDATE click_archive_days
  SET has_legacy_clicks = 1
  WHERE program_id = NEW.program_id
    AND day = NEW.day
    AND has_legacy_clicks = 0
    AND NEW.source = 'd1';
END;

CREATE TRIGGER IF NOT EXISTS compat_clear_local_only_on_archive_update
AFTER UPDATE OF archived_at, raw_keys_json ON click_archive_days
WHEN NEW.archived_at IS NOT NULL
  AND (
    (NEW.source = 'd1' AND NEW.has_legacy_clicks = 0)
    OR EXISTS (
      SELECT 1 FROM converted_clicks
      WHERE program_id = NEW.program_id AND local_only = 1 AND is_sample = 0
    )
  )
BEGIN
  UPDATE converted_clicks
  SET local_only = 0
  WHERE program_id = NEW.program_id
    AND local_only = 1
    AND is_sample = 0
    AND EXISTS (
      SELECT 1
      FROM legacy_click_parts lp
      WHERE lp.click_id = converted_clicks.id
        AND lp.program_id = NEW.program_id
        AND EXISTS (SELECT 1 FROM json_each(NEW.raw_keys_json) je WHERE je.value = lp.part_key)
    );
  UPDATE click_archive_days
  SET has_legacy_clicks = 1
  WHERE program_id = NEW.program_id
    AND day = NEW.day
    AND has_legacy_clicks = 0
    AND NEW.source = 'd1';
END;

-- `archiveWaeDaysToR2` writes `click_archive_days` BEFORE inserting/updating `legacy_click_parts`
-- in the same batch; these triggers cover that reverse order (both initial publish and refreshes)
-- using the UTC day embedded in `part_key` (`raw/v1/{program_id}/{YYYY-MM-DD}/...`) for an O(1)
-- primary-key lookup on `click_archive_days(program_id, day)`.
CREATE TRIGGER IF NOT EXISTS compat_sync_legacy_part_insert
AFTER INSERT ON legacy_click_parts
WHEN EXISTS (
  SELECT 1
  FROM click_archive_days a
  WHERE a.program_id = NEW.program_id
    AND a.day = substr(NEW.part_key, length('raw/v1/' || NEW.program_id || '/') + 1, 10)
    AND a.archived_at IS NOT NULL
    AND EXISTS (SELECT 1 FROM json_each(a.raw_keys_json) je WHERE je.value = NEW.part_key)
)
BEGIN
  UPDATE converted_clicks
  SET local_only = 0
  WHERE id = NEW.click_id
    AND is_sample = 0
    AND local_only = 1;
  UPDATE click_archive_days
  SET has_legacy_clicks = 1
  WHERE program_id = NEW.program_id
    AND day = substr(NEW.part_key, length('raw/v1/' || NEW.program_id || '/') + 1, 10)
    AND archived_at IS NOT NULL
    AND has_legacy_clicks = 0;
END;

CREATE TRIGGER IF NOT EXISTS compat_sync_legacy_part_update
AFTER UPDATE OF part_key ON legacy_click_parts
WHEN EXISTS (
  SELECT 1
  FROM click_archive_days a
  WHERE a.program_id = NEW.program_id
    AND a.day = substr(NEW.part_key, length('raw/v1/' || NEW.program_id || '/') + 1, 10)
    AND a.archived_at IS NOT NULL
    AND EXISTS (SELECT 1 FROM json_each(a.raw_keys_json) je WHERE je.value = NEW.part_key)
)
BEGIN
  UPDATE converted_clicks
  SET local_only = 0
  WHERE id = NEW.click_id
    AND is_sample = 0
    AND local_only = 1;
  UPDATE click_archive_days
  SET has_legacy_clicks = 1
  WHERE program_id = NEW.program_id
    AND day = substr(NEW.part_key, length('raw/v1/' || NEW.program_id || '/') + 1, 10)
    AND archived_at IS NOT NULL
    AND has_legacy_clicks = 0;
END;

CREATE TRIGGER IF NOT EXISTS compat_mirror_converted_click_before_conv_insert
BEFORE INSERT ON conversions
WHEN NEW.click_id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM converted_clicks WHERE id = NEW.click_id)
  AND EXISTS (SELECT 1 FROM clicks WHERE id = NEW.click_id)
BEGIN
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
          AND NEW.order_id = 'test_' || c.id
          AND NEW.event = 'test'
          AND NEW.amount_cents = 0
        )
      THEN 1
      ELSE 0
    END,
    CASE
      WHEN substr(c.id, 1, 9) = 'clk_test_'
        OR (
          substr(c.id, 1, 6) != 'clk_w_'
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
  WHERE c.id = NEW.click_id;
END;

CREATE TRIGGER IF NOT EXISTS compat_mirror_converted_click_before_conv_update
BEFORE UPDATE OF click_id ON conversions
WHEN NEW.click_id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM converted_clicks WHERE id = NEW.click_id)
  AND EXISTS (SELECT 1 FROM clicks WHERE id = NEW.click_id)
BEGIN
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
    CASE WHEN substr(c.id, 1, 9) = 'clk_test_' THEN 1 ELSE 0 END,
    CASE
      WHEN substr(c.id, 1, 9) = 'clk_test_'
        OR (
          substr(c.id, 1, 6) != 'clk_w_'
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
  WHERE c.id = NEW.click_id;
END;

CREATE TRIGGER IF NOT EXISTS compat_sync_clicks_update_to_converted
AFTER UPDATE OF lp_clicked_at, cost_cents, cpa_cost_cents ON clicks
WHEN EXISTS (SELECT 1 FROM converted_clicks WHERE id = NEW.id)
BEGIN
  UPDATE converted_clicks
  SET lp_clicked_at = COALESCE(NEW.lp_clicked_at, lp_clicked_at),
      cost_cents = NEW.cost_cents,
      cpa_cost_cents = NEW.cpa_cost_cents
  WHERE id = NEW.id;
END;

CREATE TRIGGER IF NOT EXISTS compat_sync_sample_delete_to_converted
AFTER DELETE ON clicks
WHEN EXISTS (SELECT 1 FROM converted_clicks WHERE id = OLD.id AND is_sample = 1)
BEGIN
  DELETE FROM converted_clicks WHERE id = OLD.id AND is_sample = 1;
END;
