-- Track which (program_id, UTC day) partitions have been durably archived to R2
-- (both daily rollups for fast >90d queries and compressed raw NDJSON logs) and
-- whether their non-converted raw rows have been pruned from D1 `clicks`.
CREATE TABLE IF NOT EXISTS click_archive_days (
  program_id TEXT NOT NULL REFERENCES programs(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'd1' CHECK (source IN ('d1', 'wae')),
  clicks_count INTEGER NOT NULL DEFAULT 0,
  real_clicks_count INTEGER NOT NULL DEFAULT 0,
  rollup_key TEXT NOT NULL,
  raw_keys_json TEXT NOT NULL DEFAULT '[]',
  archived_at INTEGER NOT NULL,
  pruned_at INTEGER,
  needs_refresh INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (program_id, day)
);

-- A superseded spend job may no longer exist when its rollup needs retrying.
CREATE TABLE IF NOT EXISTS click_rollup_repairs (
  rollup_key TEXT NOT NULL,
  token TEXT PRIMARY KEY NOT NULL,
  retry_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_click_rollup_due ON click_rollup_repairs(retry_at);

CREATE INDEX IF NOT EXISTS idx_expired_wae_refresh ON click_archive_days(day, program_id)
  WHERE source = 'wae' AND needs_refresh = 1 AND pruned_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_click_archive_days_rollup ON click_archive_days(rollup_key);
CREATE INDEX IF NOT EXISTS idx_click_archive_days_program_pruned
  ON click_archive_days(program_id, pruned_at, day);

-- Singleton storage state: records the exact millisecond WAE-only click writes began
-- (`cutover_at`) so reports never double-count pre-cutover D1 clicks vs post-cutover WAE clicks,
-- plus WAE billing-usage sync watermark.
CREATE TABLE IF NOT EXISTS click_storage_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  cutover_at INTEGER,
  wae_billing_synced_at INTEGER,
  wae_billing_cursor_period TEXT,
  wae_billing_cursor_account_id TEXT
);
INSERT OR IGNORE INTO click_storage_state (id) VALUES (1);

-- Exclude server-generated test-funnel clicks ('clk_test_...'), materialized WAE
-- converted clicks ('clk_w_...'), and restored archived legacy clicks from the D1
-- billing_count_click trigger so WAE billing sync and delayed conversions never double-count.
CREATE TABLE IF NOT EXISTS d1_billing_subtotals (
  account_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  period TEXT NOT NULL,
  clicks INTEGER NOT NULL,
  PRIMARY KEY (account_id, period)
);
INSERT OR IGNORE INTO d1_billing_subtotals SELECT account_id, period, clicks FROM billing_usage;

CREATE TABLE IF NOT EXISTS wae_staged_locators (
  generation TEXT NOT NULL,
  click_id TEXT NOT NULL,
  part_key TEXT NOT NULL,
  PRIMARY KEY (generation, click_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS wae_generation_cleanup (
  rollup_key TEXT PRIMARY KEY,
  raw_keys_json TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_wae_cleanup_expiry ON wae_generation_cleanup(expires_at, rollup_key);

DROP TRIGGER IF EXISTS billing_count_click;
CREATE TRIGGER billing_count_click AFTER INSERT ON clicks
WHEN NEW.is_bot = 0
  AND substr(NEW.id, 1, 9) != 'clk_test_'
  AND substr(NEW.id, 1, 6) != 'clk_w_'
  AND COALESCE(NEW.user_agent, '') != 'Capve Funnel Test'
  AND NOT EXISTS (
    SELECT 1 FROM click_archive_days a
    WHERE a.program_id = NEW.program_id
      AND a.day = strftime('%Y-%m-%d', NEW.created_at / 1000, 'unixepoch')
  ) BEGIN
  INSERT INTO billing_usage (account_id, period, clicks)
  SELECT user_id, strftime('%Y-%m', NEW.created_at / 1000, 'unixepoch'), 1
  FROM programs WHERE id = NEW.program_id
  ON CONFLICT (account_id, period) DO UPDATE SET clicks = clicks + 1;
  INSERT INTO d1_billing_subtotals (account_id, period, clicks)
  SELECT user_id, strftime('%Y-%m', NEW.created_at / 1000, 'unixepoch'), 1
  FROM programs WHERE id = NEW.program_id
  ON CONFLICT (account_id, period) DO UPDATE SET clicks = clicks + 1;
END;

-- Discover archive work by campaign-day without scanning every retained click on each run.
CREATE TABLE IF NOT EXISTS d1_click_days (
  day TEXT NOT NULL,
  program_id TEXT NOT NULL REFERENCES programs(id) ON DELETE CASCADE,
  last_attempt INTEGER NOT NULL DEFAULT 0,
  export_token TEXT,
  PRIMARY KEY(day, program_id)
) WITHOUT ROWID;
-- Populate existing (day, program_id) pairs via idx_clicks_program_created(program_id, created_at)
-- instead of full-scanning the clicks table so multi-million-row D1 databases migrate in milliseconds.
WITH RECURSIVE
  progs(pid) AS (SELECT id FROM programs),
  days(pid, day_start) AS (
    SELECT p.pid, (SELECT (MIN(created_at) / 86400000) * 86400000 FROM clicks WHERE program_id = p.pid)
    FROM progs p
    WHERE EXISTS (SELECT 1 FROM clicks WHERE program_id = p.pid)
    UNION ALL
    SELECT d.pid, (
      SELECT (MIN(created_at) / 86400000) * 86400000
      FROM clicks
      WHERE program_id = d.pid AND created_at >= d.day_start + 86400000
    )
    FROM days d
    WHERE d.day_start IS NOT NULL
  )
INSERT OR IGNORE INTO d1_click_days(day, program_id)
SELECT strftime('%Y-%m-%d', day_start / 1000, 'unixepoch'), pid
FROM days
WHERE day_start IS NOT NULL;
CREATE TRIGGER IF NOT EXISTS d1_click_day_insert AFTER INSERT ON clicks
WHEN substr(NEW.id, 1, 6) != 'clk_w_' AND substr(NEW.id, 1, 9) != 'clk_test_'
  AND COALESCE(NEW.user_agent, '') != 'Capve Funnel Test'
BEGIN
  INSERT INTO d1_click_days(day, program_id)
  VALUES (strftime('%Y-%m-%d', NEW.created_at / 1000, 'unixepoch'), NEW.program_id)
  ON CONFLICT(day, program_id) DO UPDATE SET export_token = NULL WHERE export_token IS NOT NULL;
END;

CREATE INDEX IF NOT EXISTS idx_click_samples ON clicks(program_id, created_at)
  WHERE user_agent = 'Capve Funnel Test';

CREATE TABLE IF NOT EXISTS legacy_click_parts (
  click_id TEXT PRIMARY KEY,
  program_id TEXT NOT NULL REFERENCES programs(id) ON DELETE CASCADE,
  part_key TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS wae_snapshot_versions (
  program_id TEXT NOT NULL REFERENCES programs(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 0,
  last_attempt INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (program_id, day)
);

CREATE TABLE IF NOT EXISTS click_archive_guards (
  token TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  program_id TEXT,
  from_ms INTEGER NOT NULL,
  to_ms INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('archive', 'cost')),
  source_id TEXT,
  filters TEXT NOT NULL DEFAULT '[]',
  dirty INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_click_archive_guards_account ON click_archive_guards(account_id, expires_at);


CREATE TABLE IF NOT EXISTS source_cost_jobs (
  position INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  account_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source_id TEXT NOT NULL REFERENCES traffic_sources(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  filters TEXT NOT NULL,
  cents INTEGER NOT NULL,
  retry_at INTEGER NOT NULL DEFAULT 0,
  delayed INTEGER NOT NULL DEFAULT 0,
  UNIQUE(source_id, day, filters)
);
CREATE INDEX IF NOT EXISTS idx_source_cost_order ON source_cost_jobs(source_id, day);
CREATE INDEX IF NOT EXISTS idx_source_cost_due ON source_cost_jobs(retry_at);

CREATE TABLE IF NOT EXISTS wae_cost_leases (
  account_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  token TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

-- A stale owner must abort the whole D1 batch, including the ledger and cursor.
CREATE TABLE IF NOT EXISTS wae_cost_fence (
  stale INTEGER NOT NULL CHECK (stale = 0)
);

-- Frozen signed-click shares that outlived the final WAE snapshot.
CREATE TABLE IF NOT EXISTS wae_cost_archive_repairs (
  update_id TEXT NOT NULL REFERENCES cost_updates(id) ON DELETE CASCADE,
  program_id TEXT NOT NULL REFERENCES programs(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  filters TEXT NOT NULL,
  cents REAL NOT NULL,
  retry_at INTEGER NOT NULL DEFAULT 0,
  terminal_reason TEXT,
  PRIMARY KEY (update_id, program_id, day)
);
CREATE INDEX IF NOT EXISTS idx_cost_repair_due ON wae_cost_archive_repairs(retry_at);
CREATE INDEX IF NOT EXISTS idx_cost_repair_program ON wae_cost_archive_repairs(program_id, day);

CREATE TABLE IF NOT EXISTS wae_cost_plans (
  account_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  update_id TEXT NOT NULL UNIQUE,
  allocation TEXT NOT NULL,
  next_page INTEGER NOT NULL DEFAULT 0,
  retry_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS pending_lp_repairs (
  click_id TEXT PRIMARY KEY,
  program_id TEXT NOT NULL REFERENCES programs(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  visited_at INTEGER NOT NULL,
  retry_at INTEGER NOT NULL,
  snapshot_day TEXT,
  attribution TEXT
);
CREATE INDEX IF NOT EXISTS idx_lp_repair_retry ON pending_lp_repairs(retry_at) WHERE snapshot_day IS NULL;
CREATE INDEX IF NOT EXISTS idx_lp_repair_day ON pending_lp_repairs(snapshot_day, program_id, click_id);

-- One cumulative amount per observed cohort, independent of import frequency.
CREATE TABLE IF NOT EXISTS wae_cost_ledger (
  program_id TEXT NOT NULL REFERENCES programs(id) ON DELETE CASCADE,
  anchor INTEGER NOT NULL,
  metadata TEXT NOT NULL,
  cents REAL NOT NULL,
  resolved REAL NOT NULL,
  PRIMARY KEY (program_id, anchor, metadata)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_wae_cost_expiry ON wae_cost_ledger(anchor);

CREATE TABLE IF NOT EXISTS wae_cost_batches (
  id TEXT PRIMARY KEY,
  update_id TEXT,
  account_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  from_ms INTEGER NOT NULL,
  to_ms INTEGER NOT NULL,
  filters TEXT NOT NULL,
  payload TEXT NOT NULL,
  points INTEGER NOT NULL,
  attempted_at INTEGER,
  sent_at INTEGER
);
CREATE TABLE IF NOT EXISTS wae_cost_owners (
  batch_id TEXT NOT NULL REFERENCES wae_cost_batches(id) ON DELETE CASCADE,
  update_id TEXT NOT NULL,
  points INTEGER NOT NULL,
  PRIMARY KEY (batch_id, update_id)
);
CREATE INDEX IF NOT EXISTS idx_wae_owner_update ON wae_cost_owners(update_id);
CREATE INDEX IF NOT EXISTS idx_wae_pending_update ON wae_cost_batches(update_id) WHERE sent_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_wae_cost_batches_account ON wae_cost_batches(account_id, to_ms);
CREATE INDEX IF NOT EXISTS idx_wae_cost_batches_pending ON wae_cost_batches(sent_at);

-- Candidate lookup only. Folding still compares the full attribution key.
CREATE TABLE IF NOT EXISTS wae_pending_groups (
  fingerprint INTEGER NOT NULL,
  batch_id TEXT NOT NULL REFERENCES wae_cost_batches(id) ON DELETE CASCADE,
  PRIMARY KEY (fingerprint, batch_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_wae_pending_batch ON wae_pending_groups(batch_id);

CREATE TABLE IF NOT EXISTS wae_cost_batch_days (
  program_id TEXT NOT NULL REFERENCES programs(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  batch_id TEXT NOT NULL REFERENCES wae_cost_batches(id) ON DELETE CASCADE,
  PRIMARY KEY (program_id, day, batch_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_wae_cost_batch_days_batch ON wae_cost_batch_days(batch_id);

-- Any edit between bounded export passes invalidates the checkpoint.
CREATE TRIGGER IF NOT EXISTS invalidate_d1_export AFTER UPDATE OF cost_cents, lp_clicked_at ON clicks
BEGIN
  UPDATE d1_click_days SET export_token = NULL
  WHERE day = strftime('%Y-%m-%d', NEW.created_at / 1000, 'unixepoch')
    AND program_id = NEW.program_id AND export_token IS NOT NULL;
END;

CREATE TABLE IF NOT EXISTS archived_click_refs (
  program_id TEXT NOT NULL REFERENCES programs(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  PRIMARY KEY (program_id, kind, entity_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_archived_entity ON archived_click_refs(kind, entity_id, program_id);
