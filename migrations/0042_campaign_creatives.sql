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

-- Redirect reads one creative by primary key. This index serves the rare fallback
-- (oldest active creative) and the campaign list.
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

CREATE INDEX idx_clicks_program_creative ON clicks(program_id, creative_id);
