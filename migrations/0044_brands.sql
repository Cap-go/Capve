-- Brands share one payout deal across every offer of that advertiser.
-- Deals keep the dated history from 0041. event_type 'revshare' and revshare_bps
-- store revenue-share percent (basis points); hybrid FTD + RS % sets revshare_bps on ftd.
-- This migration links YesPlay offers to a YesPlay brand. It does not insert a payout.

CREATE TABLE brands (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX idx_brands_user_name ON brands(user_id, name COLLATE NOCASE);
CREATE INDEX idx_brands_user ON brands(user_id);

ALTER TABLE offers ADD COLUMN brand_id TEXT REFERENCES brands(id);
ALTER TABLE offers ADD COLUMN url_token TEXT;

ALTER TABLE programs ADD COLUMN offer_id TEXT REFERENCES offers(id);
ALTER TABLE programs ADD COLUMN offer_locked INTEGER NOT NULL DEFAULT 0;
ALTER TABLE programs ADD COLUMN destination_token TEXT;

CREATE INDEX idx_offers_brand ON offers(brand_id);
CREATE INDEX idx_offers_user_token ON offers(user_id, url_token);
CREATE INDEX idx_programs_offer ON programs(offer_id);

-- Last path segment, matching worker/lib/url-token.ts. Host-only URLs stay null.
UPDATE offers SET url_token = (
  WITH RECURSIVE peel(rest) AS (
    SELECT rtrim(
      CASE
        WHEN instr(url, '?') > 0 THEN substr(url, 1, instr(url, '?') - 1)
        WHEN instr(url, '#') > 0 THEN substr(url, 1, instr(url, '#') - 1)
        ELSE url
      END, '/')
    UNION ALL
    SELECT substr(rest, instr(rest, '/') + 1) FROM peel WHERE instr(rest, '/') > 0
  )
  SELECT CASE
    WHEN length(tok) BETWEEN 4 AND 64 AND tok NOT GLOB '*[^0-9a-z]*' THEN tok
    ELSE NULL
  END
  FROM (SELECT lower(rest) AS tok FROM peel WHERE instr(rest, '/') = 0 LIMIT 1)
);

UPDATE programs SET destination_token = (
  WITH RECURSIVE peel(rest) AS (
    SELECT rtrim(
      CASE
        WHEN destination_url IS NULL THEN ''
        WHEN instr(destination_url, '?') > 0 THEN substr(destination_url, 1, instr(destination_url, '?') - 1)
        WHEN instr(destination_url, '#') > 0 THEN substr(destination_url, 1, instr(destination_url, '#') - 1)
        ELSE destination_url
      END, '/')
    UNION ALL
    SELECT substr(rest, instr(rest, '/') + 1) FROM peel WHERE instr(rest, '/') > 0
  )
  SELECT CASE
    WHEN length(tok) BETWEEN 4 AND 64 AND tok NOT GLOB '*[^0-9a-z]*' THEN tok
    ELSE NULL
  END
  FROM (SELECT lower(rest) AS tok FROM peel WHERE instr(rest, '/') = 0 LIMIT 1)
)
WHERE destination_url IS NOT NULL;

-- One YesPlay brand per account that already has a YesPlay offer or network.
INSERT INTO brands (id, user_id, name, created_at)
SELECT 'brd_yesplay_' || accounts.user_id, accounts.user_id, 'YesPlay', CAST(strftime('%s', 'now') AS INTEGER) * 1000
FROM (
  SELECT DISTINCT o.user_id AS user_id
  FROM offers o
  LEFT JOIN affiliate_networks n ON n.id = o.network_id
  WHERE lower(o.name) LIKE 'yesplay%'
     OR lower(COALESCE(n.name, '')) LIKE '%yesplay%'
) accounts
WHERE NOT EXISTS (
  SELECT 1 FROM brands b WHERE b.user_id = accounts.user_id AND lower(b.name) = 'yesplay'
);

UPDATE offers SET brand_id = (
  SELECT b.id FROM brands b WHERE b.user_id = offers.user_id AND lower(b.name) = 'yesplay'
)
WHERE brand_id IS NULL
  AND (
    lower(name) LIKE 'yesplay%'
    OR EXISTS (
      SELECT 1 FROM affiliate_networks n
      WHERE n.id = offers.network_id AND lower(n.name) LIKE '%yesplay%'
    )
  );

-- Offers that already have a deal, and are not YesPlay, keep that history on their own brand.
INSERT INTO brands (id, user_id, name, created_at)
SELECT 'brd_offer_' || o.id, o.user_id,
  CASE
    WHEN (
      SELECT COUNT(*) FROM offers o2
      WHERE o2.user_id = o.user_id AND lower(o2.name) = lower(o.name)
        AND o2.brand_id IS NULL
        AND EXISTS (SELECT 1 FROM deals d WHERE d.offer_id = o2.id)
    ) > 1 THEN o.name || ' ' || substr(o.id, -4)
    ELSE o.name
  END,
  o.created_at
FROM offers o
WHERE o.brand_id IS NULL
  AND EXISTS (SELECT 1 FROM deals d WHERE d.offer_id = o.id);

UPDATE offers SET brand_id = 'brd_offer_' || id
WHERE brand_id IS NULL
  AND EXISTS (SELECT 1 FROM deals d WHERE d.offer_id = offers.id);

CREATE TABLE deals_v2 (
  id TEXT PRIMARY KEY,
  brand_id TEXT NOT NULL REFERENCES brands(id),
  event_type TEXT NOT NULL CHECK (event_type IN ('ftd', 'registration', 'revshare')),
  amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
  currency TEXT NOT NULL CHECK (currency IN ('USD', 'EUR')),
  effective_from TEXT NOT NULL,
  effective_to TEXT,
  note TEXT,
  created_at INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  revshare_bps INTEGER CHECK (revshare_bps IS NULL OR (revshare_bps >= 0 AND revshare_bps <= 10000)),
  CHECK (effective_to IS NULL OR effective_to >= effective_from)
);

INSERT INTO deals_v2 (
  id, brand_id, event_type, amount_cents, currency, effective_from, effective_to, note, created_at, created_by, revshare_bps
)
SELECT d.id, o.brand_id, d.event_type, d.amount_cents, d.currency, d.effective_from, d.effective_to, d.note, d.created_at, d.created_by, NULL
FROM deals d
JOIN offers o ON o.id = d.offer_id
WHERE o.brand_id IS NOT NULL;

DROP TABLE deals;
ALTER TABLE deals_v2 RENAME TO deals;

CREATE INDEX idx_deals_brand_event ON deals(brand_id, event_type, effective_from);

-- Direct campaigns whose destination matches one brand's offer URL pick that offer.
-- A token shared by two brands is left unset. Locked choices are not used yet.
UPDATE programs SET offer_id = (
  SELECT o.id FROM offers o
  WHERE o.user_id = programs.user_id
    AND programs.destination_token IS NOT NULL
    AND o.url_token = programs.destination_token
    AND (
      SELECT COUNT(DISTINCT o2.brand_id) FROM offers o2
      WHERE o2.user_id = programs.user_id
        AND o2.url_token = programs.destination_token
        AND o2.brand_id IS NOT NULL
    ) <= 1
  ORDER BY (o.brand_id IS NULL), o.created_at, o.id
  LIMIT 1
)
WHERE offer_id IS NULL AND offer_locked = 0 AND destination_token IS NOT NULL;
