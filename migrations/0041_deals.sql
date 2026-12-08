-- Offer deals: agreed payout per event, with history.
-- A change closes the open row (effective_to) and inserts a new one.
-- Amounts are never updated in place and rows are not deleted while the offer exists.
-- revshare is reserved and not accepted by the API yet.

CREATE TABLE deals (
  id TEXT PRIMARY KEY,
  offer_id TEXT NOT NULL REFERENCES offers(id),
  event_type TEXT NOT NULL CHECK (event_type IN ('ftd', 'registration', 'revshare')),
  amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
  currency TEXT NOT NULL CHECK (currency IN ('USD', 'EUR')),
  effective_from TEXT NOT NULL,
  effective_to TEXT,
  note TEXT,
  created_at INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  CHECK (effective_to IS NULL OR effective_to >= effective_from)
);

CREATE INDEX idx_deals_offer_event ON deals(offer_id, event_type, effective_from);
