-- Wallet currency of imported spend. spend_cents stays the raw network amount
-- (major units × 100). This labels Adcash rows as EUR and PropellerAds rows as USD.
-- It does not convert or rewrite those cents.

ALTER TABLE traffic_source_daily_stats ADD COLUMN currency TEXT;

UPDATE traffic_source_daily_stats
SET currency = 'EUR'
WHERE traffic_source_id IN (
  SELECT traffic_source_id FROM traffic_source_settings WHERE lower(api_provider) = 'adcash'
);

UPDATE traffic_source_daily_stats
SET currency = 'USD'
WHERE currency IS NULL
  AND traffic_source_id IN (
    SELECT traffic_source_id FROM traffic_source_settings WHERE lower(api_provider) = 'propellerads'
  );

UPDATE traffic_source_daily_stats
SET currency = (
  SELECT UPPER(COALESCE(t.currency, 'USD')) FROM traffic_sources t
  WHERE t.id = traffic_source_daily_stats.traffic_source_id
)
WHERE currency IS NULL;
