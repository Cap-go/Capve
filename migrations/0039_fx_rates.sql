CREATE TABLE IF NOT EXISTS fx_rates (
  rate_date TEXT NOT NULL,
  pair TEXT NOT NULL,
  rate REAL NOT NULL,
  source_date TEXT NOT NULL,
  fetched_at INTEGER NOT NULL,
  PRIMARY KEY (rate_date, pair)
);
