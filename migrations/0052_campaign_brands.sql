-- Persist a brand on each campaign so the campaigns list can show and filter by brand
-- without putting the brand in the campaign name. brand_locked = 1 means the user set it;
-- auto-link never overwrites those rows.

ALTER TABLE programs ADD COLUMN brand_id TEXT REFERENCES brands(id);
ALTER TABLE programs ADD COLUMN brand_locked INTEGER NOT NULL DEFAULT 0;

CREATE INDEX idx_programs_brand ON programs(brand_id);
CREATE INDEX idx_programs_user_brand ON programs(user_id, brand_id);

-- 1) Offer brand: selected offer, else unlocked destination-token match (one brand only).
UPDATE programs
SET brand_id = COALESCE(
  (SELECT o.brand_id FROM offers o WHERE o.id = programs.offer_id AND o.brand_id IS NOT NULL),
  CASE
    WHEN programs.offer_locked = 0 AND programs.destination_token IS NOT NULL THEN (
      SELECT CASE WHEN COUNT(DISTINCT o.brand_id) = 1 THEN MIN(o.brand_id) END
      FROM offers o
      WHERE o.user_id = programs.user_id
        AND o.brand_id IS NOT NULL
        AND o.url_token IS NOT NULL
        AND o.url_token = programs.destination_token
    )
    ELSE NULL
  END
)
WHERE brand_id IS NULL AND brand_locked = 0;

-- 2) Campaign name prefix: same rules as brandIdFromCampaignName (prefix + end/separator).
-- Do not use LIKE with '_' / '%' — those are wildcards. Prefer the longest brand name.
UPDATE programs
SET brand_id = (
  SELECT b.id
  FROM brands b
  WHERE b.user_id = programs.user_id
    AND length(b.name) >= 2
    AND lower(substr(programs.name, 1, length(b.name))) = lower(b.name)
    AND (
      length(programs.name) = length(b.name)
      OR substr(programs.name, length(b.name) + 1, 1) IN (' ', '_', '-', ':', '/', '|', '.', ',', '(')
    )
  ORDER BY length(b.name) DESC, b.name ASC
  LIMIT 1
)
WHERE brand_id IS NULL
  AND brand_locked = 0
  AND EXISTS (
    SELECT 1 FROM brands b
    WHERE b.user_id = programs.user_id
      AND length(b.name) >= 2
      AND lower(substr(programs.name, 1, length(b.name))) = lower(b.name)
      AND (
        length(programs.name) = length(b.name)
        OR substr(programs.name, length(b.name) + 1, 1) IN (' ', '_', '-', ':', '/', '|', '.', ',', '(')
      )
  );
