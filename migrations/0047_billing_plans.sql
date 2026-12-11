-- Widen account_billing.plan to test, starter, and pro.
-- SQLite cannot alter a CHECK in place. Rebuild the table and copy every row.
-- 0046_billing_exclude_bots.sql does not add account_billing columns.
CREATE TABLE account_billing_new (
  account_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  plan TEXT NOT NULL DEFAULT 'starter' CHECK (plan IN ('test', 'starter', 'pro')),
  trial_started_at INTEGER NOT NULL,
  trial_ends_at INTEGER NOT NULL,
  stripe_customer_id TEXT UNIQUE,
  stripe_subscription_id TEXT UNIQUE,
  subscription_status TEXT,
  subscription_ends_at INTEGER,
  stripe_event_created INTEGER NOT NULL DEFAULT 0,
  reconciliation_revision INTEGER NOT NULL DEFAULT 0,
  unlimited INTEGER NOT NULL DEFAULT 0 CHECK (unlimited IN (0, 1)),
  stripe_sync_attempted_at INTEGER NOT NULL DEFAULT 0
);

INSERT INTO account_billing_new (
  account_id, plan, trial_started_at, trial_ends_at, stripe_customer_id, stripe_subscription_id,
  subscription_status, subscription_ends_at, stripe_event_created, reconciliation_revision,
  unlimited, stripe_sync_attempted_at
)
SELECT
  account_id, plan, trial_started_at, trial_ends_at, stripe_customer_id, stripe_subscription_id,
  subscription_status, subscription_ends_at, stripe_event_created, reconciliation_revision,
  unlimited, stripe_sync_attempted_at
FROM account_billing;

DROP TABLE account_billing;
ALTER TABLE account_billing_new RENAME TO account_billing;
