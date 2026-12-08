ALTER TABLE account_billing ADD COLUMN stripe_sync_attempted_at INTEGER NOT NULL DEFAULT 0;
