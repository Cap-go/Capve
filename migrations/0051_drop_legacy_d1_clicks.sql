-- Phase 2b (zero-downtime contract) of removing legacy D1 click analytics.
-- Applied only AFTER Phase 2a (`0050_create_converted_clicks.sql` + the WAE/R2-only Worker) is
-- live in production so no active Worker reads or writes `clicks` or `d1_click_days`.
--
-- Built-in atomic safety gate (`_m0051_archive_gate`):
--   1. Aborts if any non-synthetic legacy D1 click lacks BOTH a clean (`needs_refresh = 0`)
--      verified `click_archive_days` manifest + matching committed `legacy_click_parts` locator
--      (with no pending row in `pending_lp_repairs`) AND is not already preserved in
--      `converted_clicks` with `local_only = 1`.
--   2. Whenever remaining non-`local_only` legacy clicks in `clicks` depend on archived manifests
--      in `click_archive_days`, requires a fresh (<= 1 hour old) published R2 verification snapshot
--      in `_m0051_verified_meta` / `_m0051_verified_archives` (produced by
--      `scripts/verify-r2-archives.mjs`) matching every dependent manifest row with zero drift.
--      WAE-only days with no remaining legacy rows in `clicks` are excluded so live archive cron
--      ticks cannot flake deploys, and fresh installs with empty `clicks` skip R2 verification.

CREATE TABLE IF NOT EXISTS _m0051_verified_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  active_run_id TEXT NOT NULL,
  published_at INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS _m0051_verified_archives (
  run_id TEXT NOT NULL,
  program_id TEXT NOT NULL,
  day TEXT NOT NULL,
  rollup_key TEXT NOT NULL,
  raw_keys_json TEXT NOT NULL,
  archived_at INTEGER NOT NULL,
  staged_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (run_id, program_id, day)
);
CREATE TABLE IF NOT EXISTS _m0051_archive_gate (
  unarchived_clicks INTEGER NOT NULL CHECK (unarchived_clicks = 0),
  unverified_manifests INTEGER NOT NULL CHECK (unverified_manifests = 0)
);

WITH dependent_manifests AS (
  SELECT a.program_id, a.day, a.rollup_key, a.raw_keys_json, a.archived_at
  FROM click_archive_days a
  JOIN (
    SELECT DISTINCT
      lp.program_id,
      strftime('%Y-%m-%d', c.created_at / 1000, 'unixepoch') AS day
    FROM clicks c
    JOIN legacy_click_parts lp ON lp.click_id = c.id
    WHERE substr(c.id, 1, 6) != 'clk_w_'
      AND substr(c.id, 1, 9) != 'clk_test_'
      AND lp.program_id = COALESCE(c.program_id, (SELECT af.program_id FROM affiliates af WHERE af.id = c.affiliate_id))
      AND NOT EXISTS (
        SELECT 1
        FROM converted_clicks cc
        WHERE cc.id = c.id
          AND cc.local_only = 1
      )
  ) dep
    ON dep.program_id = a.program_id
   AND dep.day = a.day
)
INSERT INTO _m0051_archive_gate (unarchived_clicks, unverified_manifests)
SELECT
  (
    SELECT COUNT(*)
    FROM clicks c
    WHERE substr(c.id, 1, 6) != 'clk_w_'
      AND substr(c.id, 1, 9) != 'clk_test_'
      AND NOT EXISTS (
        SELECT 1
        FROM converted_clicks cc
        WHERE cc.id = c.id
          AND cc.local_only = 1
      )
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
    WHEN EXISTS (SELECT 1 FROM dependent_manifests) THEN
      CASE
        WHEN NOT EXISTS (
          SELECT 1
          FROM _m0051_verified_meta
          WHERE id = 1
            AND published_at >= CAST(strftime('%s', 'now') AS INTEGER) * 1000 - 3600000
        ) THEN 1
        ELSE (
          SELECT COUNT(*)
          FROM dependent_manifests a
          WHERE NOT EXISTS (
            SELECT 1
            FROM _m0051_verified_archives v
            WHERE v.run_id = (SELECT active_run_id FROM _m0051_verified_meta WHERE id = 1)
              AND v.program_id = a.program_id
              AND v.day = a.day
              AND v.rollup_key = a.rollup_key
              AND v.raw_keys_json = a.raw_keys_json
              AND v.archived_at = a.archived_at
          )
        )
      END
    ELSE 0
  END;

DROP TABLE _m0051_archive_gate;
DROP TABLE IF EXISTS _m0051_verified_archives;
DROP TABLE IF EXISTS _m0051_verified_meta;

-- Final defensive sweep: ensure any converted click, synthetic sample, or unarchived
-- `Capve Funnel Test` row remaining in `clicks` is materialized in `converted_clicks`.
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
            AND a.needs_refresh = 0
            AND EXISTS (SELECT 1 FROM json_each(a.raw_keys_json) je WHERE je.value = lp.part_key)
            AND NOT EXISTS (SELECT 1 FROM pending_lp_repairs r WHERE r.click_id = c.id)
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

-- Drop rollout compatibility triggers installed by 0050 and original legacy click triggers.
DROP TRIGGER IF EXISTS compat_mirror_clicks_insert_to_converted;
DROP TRIGGER IF EXISTS compat_mark_funnel_sample_on_conv_insert;
DROP TRIGGER IF EXISTS compat_clear_local_only_on_archive_insert;
DROP TRIGGER IF EXISTS compat_clear_local_only_on_archive_update;
DROP TRIGGER IF EXISTS compat_sync_legacy_part_insert;
DROP TRIGGER IF EXISTS compat_sync_legacy_part_update;
DROP TRIGGER IF EXISTS compat_mirror_converted_click_before_conv_insert;
DROP TRIGGER IF EXISTS compat_mirror_converted_click_before_conv_update;
DROP TRIGGER IF EXISTS compat_sync_clicks_update_to_converted;
DROP TRIGGER IF EXISTS compat_sync_sample_delete_to_converted;
DROP TRIGGER IF EXISTS billing_count_click;
DROP TRIGGER IF EXISTS d1_click_day_insert;
DROP TRIGGER IF EXISTS invalidate_d1_export;

-- Permanently drop legacy D1 raw click analytics tables.
DROP TABLE IF EXISTS clicks;
DROP TABLE IF EXISTS d1_click_days;
