-- Visits that arrive while a Capve campaign is Paused. Paused is an
-- organisational label: redirects, clicks and conversions still work; these
-- counters only feed the dashboard warning and once-a-day traffic alert.
CREATE TABLE paused_hits (
  program_id TEXT NOT NULL REFERENCES programs(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  hits INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (program_id, day)
);

-- One paused-traffic alert per campaign per UTC day.
CREATE TABLE paused_hit_alerts (
  program_id TEXT NOT NULL REFERENCES programs(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  notified_at INTEGER NOT NULL,
  PRIMARY KEY (program_id, day)
);

-- Durable in-app notifications (team invites stay derived from team_members).
CREATE TABLE account_notifications (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  href TEXT NOT NULL,
  program_id TEXT REFERENCES programs(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  read_at INTEGER
);
CREATE INDEX idx_account_notifications_user
  ON account_notifications(user_id, created_at DESC);

-- Suggested Capve campaign links for unmapped external spend IDs.
-- match_kind:
--   landing_url / unmatched = Capve /c/ creatives (warn)
--   unread = landing URLs could not be read (warn)
--   name_guess = unread + unique name guess (warn)
--   external = creatives do not point at Capve (no warn)
CREATE TABLE traffic_source_mapping_suggestions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  traffic_source_id TEXT NOT NULL REFERENCES traffic_sources(id) ON DELETE CASCADE,
  external_campaign_id TEXT NOT NULL,
  suggested_program_id TEXT REFERENCES programs(id) ON DELETE SET NULL,
  match_kind TEXT NOT NULL CHECK (match_kind IN ('landing_url', 'name_guess', 'unmatched', 'external', 'unread')),
  match_detail TEXT,
  external_name TEXT,
  spend_cents INTEGER NOT NULL DEFAULT 0,
  ignored INTEGER NOT NULL DEFAULT 0 CHECK (ignored IN (0, 1)),
  updated_at INTEGER NOT NULL,
  UNIQUE(traffic_source_id, external_campaign_id)
);
CREATE INDEX idx_mapping_suggestions_source
  ON traffic_source_mapping_suggestions(traffic_source_id, updated_at DESC);
CREATE INDEX idx_mapping_suggestions_user
  ON traffic_source_mapping_suggestions(user_id, updated_at DESC);
