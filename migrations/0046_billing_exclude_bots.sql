-- Flagged bot clicks (is_bot = 1) stay visible in reports/logs for zone blocking
-- without consuming the account's monthly click allowance.
DROP TRIGGER IF EXISTS billing_count_click;
CREATE TRIGGER billing_count_click AFTER INSERT ON clicks WHEN NEW.is_bot = 0 BEGIN
  INSERT INTO billing_usage (account_id, period, clicks)
  SELECT user_id, strftime('%Y-%m', NEW.created_at / 1000, 'unixepoch'), 1
  FROM programs WHERE id = NEW.program_id
  ON CONFLICT (account_id, period) DO UPDATE SET clicks = clicks + 1;
END;
