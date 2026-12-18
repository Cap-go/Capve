-- Optional query-parameter name Capve appends on redirect for this brand's destinations
-- (e.g. payload for MyAffiliates, afp, aff_click_id). Null = only velo_ref / click_id,
-- unless the destination URL matches a known affiliate platform pattern.
ALTER TABLE brands ADD COLUMN click_id_param TEXT;
