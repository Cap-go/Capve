-- Record which rollup dimensions exceeded MAX_ROLLUP_KEYS_PER_DIM for each archived day so
-- read planners can keep intact unpruned D1 days on grouped D1 SQL instead of scanning raw R2 parts.
ALTER TABLE click_archive_days ADD COLUMN overflow_dims_json TEXT;
