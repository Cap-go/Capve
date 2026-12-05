-- Account currency of a traffic source. Click {cost} values and imported API spend
-- are amounts in this currency. Existing rows stay USD so current labels do not change
-- until a source is set to the currency its network actually charges.
ALTER TABLE traffic_sources ADD COLUMN currency TEXT NOT NULL DEFAULT 'USD';
