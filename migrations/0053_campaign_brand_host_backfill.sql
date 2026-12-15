-- One-shot flag: Worker host-label brand backfill (SQL cannot parse URLs) runs once per account.
ALTER TABLE account_settings ADD COLUMN campaign_brands_host_backfilled INTEGER NOT NULL DEFAULT 0;
