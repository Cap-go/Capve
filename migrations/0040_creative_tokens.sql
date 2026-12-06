-- Add the Creative token to existing Adcash and PropellerAds sources.
-- Numbered 0040 because 0038_traffic_source_currency.sql and 0039_fx_rates.sql
-- belong to the traffic-source currency PR. This statement only updates
-- traffic_source_settings.tokens. It does not read traffic_sources.currency
-- or fx_rates, so it applies when those migrations are not present yet.
-- Appends one object. Does not rewrite existing params, slots, or click rows.
-- Adcash macro [ban] prefers sub4. PropellerAds macro {bannerid} prefers sub3.
-- A taken preferred slot uses the first free sub1–sub10. Rows that already track a
-- creative (creativeid, creative, bannerid, [ban], {bannerid}) are left unchanged.
-- updated_at is left as stored so this is not recorded as a user edit.

UPDATE traffic_source_settings
SET tokens = json_insert(
  tokens,
  '$[#]',
  json_object(
    'param', 'creativeid',
    'name', 'Creative',
    'slot',
    CASE
      WHEN template = 'adcash' AND NOT EXISTS (
        SELECT 1 FROM json_each(traffic_source_settings.tokens) AS s
        WHERE json_extract(s.value, '$.slot') = 'sub4'
      ) THEN 'sub4'
      WHEN template = 'propellerads' AND NOT EXISTS (
        SELECT 1 FROM json_each(traffic_source_settings.tokens) AS s
        WHERE json_extract(s.value, '$.slot') = 'sub3'
      ) THEN 'sub3'
      WHEN NOT EXISTS (
        SELECT 1 FROM json_each(traffic_source_settings.tokens) AS s
        WHERE json_extract(s.value, '$.slot') = 'sub1'
      ) THEN 'sub1'
      WHEN NOT EXISTS (
        SELECT 1 FROM json_each(traffic_source_settings.tokens) AS s
        WHERE json_extract(s.value, '$.slot') = 'sub2'
      ) THEN 'sub2'
      WHEN NOT EXISTS (
        SELECT 1 FROM json_each(traffic_source_settings.tokens) AS s
        WHERE json_extract(s.value, '$.slot') = 'sub3'
      ) THEN 'sub3'
      WHEN NOT EXISTS (
        SELECT 1 FROM json_each(traffic_source_settings.tokens) AS s
        WHERE json_extract(s.value, '$.slot') = 'sub4'
      ) THEN 'sub4'
      WHEN NOT EXISTS (
        SELECT 1 FROM json_each(traffic_source_settings.tokens) AS s
        WHERE json_extract(s.value, '$.slot') = 'sub5'
      ) THEN 'sub5'
      WHEN NOT EXISTS (
        SELECT 1 FROM json_each(traffic_source_settings.tokens) AS s
        WHERE json_extract(s.value, '$.slot') = 'sub6'
      ) THEN 'sub6'
      WHEN NOT EXISTS (
        SELECT 1 FROM json_each(traffic_source_settings.tokens) AS s
        WHERE json_extract(s.value, '$.slot') = 'sub7'
      ) THEN 'sub7'
      WHEN NOT EXISTS (
        SELECT 1 FROM json_each(traffic_source_settings.tokens) AS s
        WHERE json_extract(s.value, '$.slot') = 'sub8'
      ) THEN 'sub8'
      WHEN NOT EXISTS (
        SELECT 1 FROM json_each(traffic_source_settings.tokens) AS s
        WHERE json_extract(s.value, '$.slot') = 'sub9'
      ) THEN 'sub9'
      WHEN NOT EXISTS (
        SELECT 1 FROM json_each(traffic_source_settings.tokens) AS s
        WHERE json_extract(s.value, '$.slot') = 'sub10'
      ) THEN 'sub10'
      ELSE NULL
    END,
    'macro', CASE template WHEN 'adcash' THEN '[ban]' ELSE '{bannerid}' END
  )
)
WHERE template IN ('adcash', 'propellerads')
  AND json_valid(tokens)
  AND json_type(tokens) = 'array'
  AND NOT EXISTS (
    SELECT 1 FROM json_each(tokens) AS j
    WHERE lower(IFNULL(json_extract(j.value, '$.param'), '')) IN ('creativeid', 'creative', 'bannerid')
       OR lower(IFNULL(json_extract(j.value, '$.macro'), '')) IN ('[ban]', '{bannerid}')
  )
  AND CASE
    WHEN template = 'adcash' AND NOT EXISTS (
      SELECT 1 FROM json_each(traffic_source_settings.tokens) AS s
      WHERE json_extract(s.value, '$.slot') = 'sub4'
    ) THEN 'sub4'
    WHEN template = 'propellerads' AND NOT EXISTS (
      SELECT 1 FROM json_each(traffic_source_settings.tokens) AS s
      WHERE json_extract(s.value, '$.slot') = 'sub3'
    ) THEN 'sub3'
    WHEN NOT EXISTS (
      SELECT 1 FROM json_each(traffic_source_settings.tokens) AS s
      WHERE json_extract(s.value, '$.slot') = 'sub1'
    ) THEN 'sub1'
    WHEN NOT EXISTS (
      SELECT 1 FROM json_each(traffic_source_settings.tokens) AS s
      WHERE json_extract(s.value, '$.slot') = 'sub2'
    ) THEN 'sub2'
    WHEN NOT EXISTS (
      SELECT 1 FROM json_each(traffic_source_settings.tokens) AS s
      WHERE json_extract(s.value, '$.slot') = 'sub3'
    ) THEN 'sub3'
    WHEN NOT EXISTS (
      SELECT 1 FROM json_each(traffic_source_settings.tokens) AS s
      WHERE json_extract(s.value, '$.slot') = 'sub4'
    ) THEN 'sub4'
    WHEN NOT EXISTS (
      SELECT 1 FROM json_each(traffic_source_settings.tokens) AS s
      WHERE json_extract(s.value, '$.slot') = 'sub5'
    ) THEN 'sub5'
    WHEN NOT EXISTS (
      SELECT 1 FROM json_each(traffic_source_settings.tokens) AS s
      WHERE json_extract(s.value, '$.slot') = 'sub6'
    ) THEN 'sub6'
    WHEN NOT EXISTS (
      SELECT 1 FROM json_each(traffic_source_settings.tokens) AS s
      WHERE json_extract(s.value, '$.slot') = 'sub7'
    ) THEN 'sub7'
    WHEN NOT EXISTS (
      SELECT 1 FROM json_each(traffic_source_settings.tokens) AS s
      WHERE json_extract(s.value, '$.slot') = 'sub8'
    ) THEN 'sub8'
    WHEN NOT EXISTS (
      SELECT 1 FROM json_each(traffic_source_settings.tokens) AS s
      WHERE json_extract(s.value, '$.slot') = 'sub9'
    ) THEN 'sub9'
    WHEN NOT EXISTS (
      SELECT 1 FROM json_each(traffic_source_settings.tokens) AS s
      WHERE json_extract(s.value, '$.slot') = 'sub10'
    ) THEN 'sub10'
    ELSE NULL
  END IS NOT NULL;
