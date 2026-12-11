-- Reconcile existing billing_usage counters by subtracting retained flagged bot clicks
-- that were counted under the previous migration 0024 trigger, preserving durable
-- real-click counts for pruned raw clicks or deleted campaigns.
UPDATE billing_usage
SET clicks = MAX(0, clicks - COALESCE((
  SELECT COUNT(*)
  FROM clicks c
  JOIN programs p ON p.id = c.program_id
  WHERE p.user_id = billing_usage.account_id
    AND c.is_bot = 1
    AND strftime('%Y-%m', c.created_at / 1000, 'unixepoch') = billing_usage.period
), 0));

-- Flagged bot clicks (is_bot = 1) and server-generated report-preview sample clicks
-- (id prefix 'clk_test_', impossible from live id("clk") hex IDs) stay visible for
-- inspection without consuming the account's monthly real-click allowance.
DROP TRIGGER IF EXISTS billing_count_click;
CREATE TRIGGER billing_count_click AFTER INSERT ON clicks
WHEN NEW.is_bot = 0 AND substr(NEW.id, 1, 9) != 'clk_test_' BEGIN
  INSERT INTO billing_usage (account_id, period, clicks)
  SELECT user_id, strftime('%Y-%m', NEW.created_at / 1000, 'unixepoch'), 1
  FROM programs WHERE id = NEW.program_id
  ON CONFLICT (account_id, period) DO UPDATE SET clicks = clicks + 1;
END;

-- Persist analytics metadata with the checkout attempt so retries with the same
-- Stripe idempotency key always send identical parameters even if cookies change.
ALTER TABLE billing_checkouts ADD COLUMN metadata_json TEXT;
