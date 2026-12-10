-- Optional long-lived Adcash Client API token for the daily status sync.
-- The Reporting API token cannot read campaign status. PropellerAds reuses api_key_sealed.
ALTER TABLE traffic_source_settings ADD COLUMN status_api_key_sealed TEXT;

-- Cursor is the last Capve campaign's earliest mapping id handled in a full page.
-- A short page resets it so the next day starts from the beginning.
CREATE TABLE status_sync_progress (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  cursor TEXT NOT NULL DEFAULT ''
);
INSERT INTO status_sync_progress (id) VALUES (1);
