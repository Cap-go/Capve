-- Campaign creatives: a name and destination URL, with its own tracking link.
-- 0041 is offer deals on PR #101. This file is 0042 so the two migrations do not share a number.
-- Clicks keep the creative id they arrived with. History is append-only.

CREATE TABLE campaign_creatives (
  id TEXT PRIMARY KEY,
  program_id TEXT NOT NULL REFERENCES programs(id),
  name TEXT NOT NULL,
  destination_url TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'off', 'archived')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Campaign list. The redirect reads one creative by primary key.
CREATE INDEX idx_campaign_creatives_program_status
  ON campaign_creatives(program_id, status, created_at);

CREATE TABLE campaign_creative_history (
  id TEXT PRIMARY KEY,
  creative_id TEXT NOT NULL,
  program_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('created', 'name', 'url', 'status')),
  name TEXT NOT NULL,
  destination_url TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX idx_campaign_creative_history_creative
  ON campaign_creative_history(creative_id, created_at);

ALTER TABLE clicks ADD COLUMN creative_id TEXT;

-- Both indexes are partial. Every click that already exists has creative_id NULL,
-- so creating them does not walk the production clicks table, and a click without
-- cr does not write them. Wrangler applies a later 0041_deals.sql by filename
-- (d1_migrations.name), not by the numeric prefix, so this file does not skip it.
-- Lookup by creative id (has-clicks, per-creative counts).
CREATE INDEX idx_clicks_program_creative
  ON clicks(program_id, creative_id)
  WHERE creative_id IS NOT NULL;

-- Covering range for the creative report. One statement reads at most seven days
-- and only these columns, for rows that stored a creative id.
CREATE INDEX idx_clicks_creative_stats
  ON clicks(
    program_id, created_at, creative_id, is_bot, cost_cents,
    sub1, sub2, sub3, sub4, sub5, sub6, sub7, sub8, sub9, sub10
  )
  WHERE creative_id IS NOT NULL;
