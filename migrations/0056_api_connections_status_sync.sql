-- Per-source last status-sync attempt (daily Active/Paused read). Distinct from spend sync.
ALTER TABLE traffic_source_settings ADD COLUMN last_status_sync_at INTEGER;
ALTER TABLE traffic_source_settings ADD COLUMN last_status_sync_error TEXT;
