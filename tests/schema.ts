import onboardingMigration from "../migrations/0033_onboarding.sql?raw";

export const initSql = onboardingMigration + `
CREATE TABLE platform_connections (
  traffic_source_id TEXT PRIMARY KEY REFERENCES traffic_sources(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('adcash','propellerads','richads','trafficstars')),
  credential_sealed TEXT,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0,1)),
  allow_writes INTEGER NOT NULL DEFAULT 0 CHECK (allow_writes IN (0,1)),
  revision INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE platform_operations (
  traffic_source_id TEXT NOT NULL REFERENCES traffic_sources(id) ON DELETE CASCADE,
  operation_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  action TEXT NOT NULL,
  request_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  result_json TEXT,
  PRIMARY KEY (traffic_source_id, operation_id)
);
CREATE INDEX idx_platform_operations_source ON platform_operations(traffic_source_id, created_at DESC);

CREATE TABLE oauth_clients (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  redirect_uris TEXT NOT NULL,
  auth_method TEXT NOT NULL,
  secret_hash TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE oauth_grants (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_version INTEGER NOT NULL,
  resource TEXT NOT NULL,
  scope TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE INDEX idx_oauth_grants_user ON oauth_grants(user_id);
CREATE INDEX idx_oauth_grants_client ON oauth_grants(client_id);
CREATE TABLE oauth_codes (
  hash TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
  redirect_uri TEXT NOT NULL,
  challenge TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE INDEX idx_oauth_codes_grant ON oauth_codes(grant_id);
CREATE TABLE oauth_tokens (
  hash TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE INDEX idx_oauth_tokens_grant ON oauth_tokens(grant_id);

CREATE TABLE bidding_settings (
  program_id TEXT PRIMARY KEY REFERENCES programs(id) ON DELETE CASCADE,
  config TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  next_run_at INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE bidding_runs (
  id TEXT PRIMARY KEY,
  program_id TEXT NOT NULL REFERENCES programs(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  result TEXT NOT NULL
);
CREATE INDEX idx_bidding_runs_campaign ON bidding_runs(program_id, created_at DESC);

CREATE TABLE billing_email_progress (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  cursor TEXT NOT NULL DEFAULT '',
  lease_token TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0
);
INSERT INTO billing_email_progress (id) VALUES (1);

CREATE TABLE billing_checkouts (
  account_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  request_id TEXT NOT NULL,
  plan TEXT NOT NULL,
  trial_end INTEGER,
  expires_at INTEGER NOT NULL,
  session_id TEXT,
  metadata_json TEXT
);

CREATE TABLE billing_rollout_accounts (
  account_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE account_billing (
  account_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  plan TEXT NOT NULL DEFAULT 'starter' CHECK (plan IN ('test', 'starter', 'pro')),
  trial_started_at INTEGER NOT NULL,
  trial_ends_at INTEGER NOT NULL,
  stripe_customer_id TEXT UNIQUE,
  stripe_subscription_id TEXT UNIQUE,
  subscription_status TEXT,
  subscription_ends_at INTEGER,
  stripe_event_created INTEGER NOT NULL DEFAULT 0,
  reconciliation_revision INTEGER NOT NULL DEFAULT 0,
  unlimited INTEGER NOT NULL DEFAULT 0 CHECK (unlimited IN (0, 1)),
  stripe_sync_attempted_at INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE billing_usage (
  account_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  period TEXT NOT NULL,
  clicks INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (account_id, period)
);
CREATE TABLE billing_email_events (
  event_key TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  delivered_at INTEGER,
  claimed_until INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS account_access_log (id TEXT PRIMARY KEY, actor_user_id TEXT NOT NULL, account_id TEXT NOT NULL, action TEXT NOT NULL, created_at INTEGER NOT NULL);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT,
  name TEXT,
  email_verified INTEGER NOT NULL DEFAULT 0,
  is_platform_admin INTEGER NOT NULL DEFAULT 0,
  session_version INTEGER NOT NULL DEFAULT 0,
  postback_key TEXT,
  postback_key_required INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS auth_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  token_hash TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_auth_tokens_user ON auth_tokens(user_id);
CREATE INDEX IF NOT EXISTS idx_auth_tokens_hash ON auth_tokens(token_hash);

CREATE TABLE IF NOT EXISTS programs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  api_key TEXT NOT NULL,
  destination_url TEXT,
  convert_secret TEXT,
  campaign_key TEXT,
  group_id TEXT,
  traffic_source_id TEXT,
  tags TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  tracking_domain_id TEXT,
  lenient_postbacks INTEGER NOT NULL DEFAULT 1,
  offer_id TEXT,
  offer_locked INTEGER NOT NULL DEFAULT 0,
  destination_token TEXT,
  brand_id TEXT,
  brand_locked INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_programs_user ON programs(user_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_programs_campaign_key_global
  ON programs(campaign_key) WHERE campaign_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS groups (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS traffic_sources (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,
  cost_type TEXT NOT NULL DEFAULT 'cpc',
  default_cost_cents INTEGER NOT NULL DEFAULT 0,
  postback_percent INTEGER NOT NULL DEFAULT 100,
  currency TEXT NOT NULL DEFAULT 'USD',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS affiliate_networks (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS landers (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS offers (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  network_id TEXT,
  brand_id TEXT,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  url_token TEXT,
  payout_cents INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS affiliates (
  id TEXT PRIMARY KEY,
  program_id TEXT NOT NULL REFERENCES programs(id),
  name TEXT NOT NULL,
  code TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_affiliates_program ON affiliates(program_id);
CREATE INDEX IF NOT EXISTS idx_affiliates_code ON affiliates(code);

CREATE TABLE IF NOT EXISTS converted_clicks (
  id TEXT PRIMARY KEY,
  program_id TEXT NOT NULL REFERENCES programs(id),
  affiliate_id TEXT NOT NULL REFERENCES affiliates(id),
  ip TEXT,
  user_agent TEXT,
  path_id TEXT,
  lander_id TEXT,
  offer_id TEXT,
  creative_id TEXT,
  country TEXT,
  region TEXT,
  city TEXT,
  device_type TEXT,
  os TEXT,
  browser TEXT,
  isp TEXT,
  referrer_domain TEXT,
  sub1 TEXT,
  sub2 TEXT,
  sub3 TEXT,
  sub4 TEXT,
  sub5 TEXT,
  sub6 TEXT,
  sub7 TEXT,
  sub8 TEXT,
  sub9 TEXT,
  sub10 TEXT,
  external_id TEXT,
  cost_cents INTEGER,
  traffic_source_id TEXT,
  cpa_cost_cents INTEGER,
  is_unique INTEGER NOT NULL DEFAULT 1,
  is_bot INTEGER NOT NULL DEFAULT 0,
  is_sample INTEGER NOT NULL DEFAULT 0,
  local_only INTEGER NOT NULL DEFAULT 0,
  lp_clicked_at INTEGER,
  continent TEXT,
  asn INTEGER,
  language TEXT,
  connection TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_converted_clicks_program_created ON converted_clicks(program_id, created_at);
CREATE INDEX IF NOT EXISTS idx_converted_clicks_program_creative ON converted_clicks(program_id, creative_id) WHERE creative_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_converted_clicks_offer ON converted_clicks(offer_id) WHERE offer_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_converted_clicks_lander ON converted_clicks(lander_id) WHERE lander_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_converted_clicks_samples ON converted_clicks(program_id, created_at) WHERE is_sample = 1;
CREATE INDEX IF NOT EXISTS idx_converted_clicks_local_only ON converted_clicks(program_id, created_at) WHERE local_only = 1;

CREATE TABLE IF NOT EXISTS rotations (
  id TEXT PRIMARY KEY,
  program_id TEXT NOT NULL UNIQUE REFERENCES programs(id),
  mode TEXT NOT NULL DEFAULT 'normal',
  fixed_path_id TEXT,
  rr_counter INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS paths (
  id TEXT PRIMARY KEY,
  rotation_id TEXT NOT NULL REFERENCES rotations(id),
  name TEXT NOT NULL,
  flow_type TEXT NOT NULL,
  weight INTEGER NOT NULL DEFAULT 100,
  sort_order INTEGER NOT NULL DEFAULT 0,
  direct_url TEXT,
  lander_id TEXT,
  offer_id TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  rule_id TEXT
);

CREATE TABLE IF NOT EXISTS visitor_assignments (
  id TEXT PRIMARY KEY,
  program_id TEXT NOT NULL REFERENCES programs(id),
  visitor_key TEXT NOT NULL,
  path_id TEXT NOT NULL REFERENCES paths(id),
  created_at INTEGER NOT NULL,
  UNIQUE(program_id, visitor_key)
);

CREATE TABLE IF NOT EXISTS conversions (
  id TEXT PRIMARY KEY,
  program_id TEXT NOT NULL REFERENCES programs(id),
  affiliate_id TEXT NOT NULL REFERENCES affiliates(id),
  click_id TEXT REFERENCES converted_clicks(id),
  order_id TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'lead',
  status2 TEXT,
  currency TEXT NOT NULL DEFAULT 'USD',
  event TEXT,
  warning_flags TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER,
  UNIQUE(program_id, order_id)
);

CREATE INDEX IF NOT EXISTS idx_conversions_affiliate ON conversions(affiliate_id);
CREATE INDEX IF NOT EXISTS idx_conversions_program_created ON conversions(program_id, created_at);
CREATE INDEX IF NOT EXISTS idx_conversions_click ON conversions(click_id);

CREATE TABLE IF NOT EXISTS team_members (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL REFERENCES users(id),
  email TEXT NOT NULL,
  role TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  accepted_at INTEGER,
  UNIQUE(owner_user_id, email)
);

CREATE TABLE IF NOT EXISTS entity_notes (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS triggers (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  program_id TEXT,
  name TEXT NOT NULL,
  event TEXT NOT NULL,
  action_type TEXT NOT NULL,
  action_url TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS api_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  prefix TEXT NOT NULL,
  last_used_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_api_tokens_user ON api_tokens(user_id);

CREATE TABLE IF NOT EXISTS postbacks (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  program_id TEXT REFERENCES programs(id) ON DELETE CASCADE,
  traffic_source_id TEXT REFERENCES traffic_sources(id) ON DELETE CASCADE,
  network_id TEXT REFERENCES affiliate_networks(id) ON DELETE CASCADE,
  event TEXT,
  url TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_postbacks_user ON postbacks(user_id);

CREATE TABLE IF NOT EXISTS postback_deliveries (
  id TEXT PRIMARY KEY,
  postback_id TEXT NOT NULL REFERENCES postbacks(id) ON DELETE CASCADE,
  conversion_id TEXT,
  url TEXT NOT NULL,
  status_code INTEGER,
  error TEXT,
  attempt INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_postback_deliveries_postback ON postback_deliveries(postback_id, created_at);
CREATE INDEX IF NOT EXISTS idx_postback_deliveries_created ON postback_deliveries(created_at);

CREATE TABLE IF NOT EXISTS traffic_source_settings (
  traffic_source_id TEXT PRIMARY KEY REFERENCES traffic_sources(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id),
  template TEXT,
  tokens TEXT NOT NULL DEFAULT '[]',
  api_provider TEXT,
  api_key_sealed TEXT,
  status_api_key_sealed TEXT,
  last_sync_at INTEGER,
  last_sync_error TEXT,
  last_status_sync_at INTEGER,
  last_status_sync_error TEXT,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_traffic_source_settings_provider ON traffic_source_settings(api_provider);

CREATE TABLE IF NOT EXISTS status_sync_progress (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  cursor TEXT NOT NULL DEFAULT ''
);
INSERT OR IGNORE INTO status_sync_progress (id) VALUES (1);

CREATE TABLE IF NOT EXISTS cost_updates (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  program_id TEXT REFERENCES programs(id) ON DELETE CASCADE,
  traffic_source_id TEXT REFERENCES traffic_sources(id) ON DELETE SET NULL,
  from_ms INTEGER NOT NULL,
  to_ms INTEGER NOT NULL,
  filter_dim TEXT,
  filter_value TEXT,
  total_cents INTEGER NOT NULL,
  clicks_updated INTEGER NOT NULL,
  origin TEXT NOT NULL DEFAULT 'manual',
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_cost_updates_program ON cost_updates(program_id, created_at);

CREATE TABLE IF NOT EXISTS routing_rules (
  id TEXT PRIMARY KEY,
  program_id TEXT NOT NULL REFERENCES programs(id),
  name TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  conditions TEXT NOT NULL DEFAULT '[]',
  timezone TEXT NOT NULL DEFAULT 'UTC',
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS path_landers (
  id TEXT PRIMARY KEY,
  path_id TEXT NOT NULL REFERENCES paths(id) ON DELETE CASCADE,
  lander_id TEXT NOT NULL REFERENCES landers(id),
  weight INTEGER NOT NULL DEFAULT 100,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS path_offers (
  id TEXT PRIMARY KEY,
  path_id TEXT NOT NULL REFERENCES paths(id) ON DELETE CASCADE,
  offer_id TEXT NOT NULL REFERENCES offers(id),
  weight INTEGER NOT NULL DEFAULT 100,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS blocklist_entries (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL,
  value TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(user_id, kind, value)
);

CREATE TABLE IF NOT EXISTS campaign_traffic_filters (
  program_id TEXT PRIMARY KEY REFERENCES programs(id),
  bot_action TEXT NOT NULL DEFAULT 'route',
  safe_page_url TEXT,
  block_datacenter INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS account_settings (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  timezone TEXT NOT NULL DEFAULT 'UTC',
  updated_at INTEGER NOT NULL,
  campaign_brands_host_backfilled INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS automation_rules (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  program_id TEXT NOT NULL REFERENCES programs(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  dimension TEXT,
  min_clicks INTEGER,
  event TEXT,
  roi_below REAL,
  spend_above_cents INTEGER,
  window_hours INTEGER NOT NULL DEFAULT 24,
  notify_email TEXT,
  webhook_url TEXT,
  grok_bot_key_encrypted TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_run_at INTEGER,
  last_fired_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_automation_rules_user ON automation_rules(user_id);
CREATE INDEX IF NOT EXISTS idx_automation_rules_program ON automation_rules(program_id);

CREATE TABLE IF NOT EXISTS zone_blacklist (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  program_id TEXT NOT NULL REFERENCES programs(id) ON DELETE CASCADE,
  dimension TEXT NOT NULL,
  value TEXT NOT NULL,
  rule_id TEXT,
  reason TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE(program_id, dimension, value)
);

CREATE INDEX IF NOT EXISTS idx_zone_blacklist_user ON zone_blacklist(user_id);

CREATE TABLE IF NOT EXISTS tracking_domains (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  hostname TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  cf_hostname_id TEXT,
  cf_status TEXT,
  cf_ssl_status TEXT,
  cf_errors TEXT,
  checked_at INTEGER,
  removal_claim TEXT,
  deleting_at INTEGER
);

CREATE TABLE IF NOT EXISTS tracking_domain_cleanup (
  cf_hostname_id TEXT PRIMARY KEY,
  hostname TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  claim TEXT,
  claimed_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tracking_domains_user ON tracking_domains(user_id);

CREATE INDEX IF NOT EXISTS idx_routing_rules_program ON routing_rules(program_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_paths_rule ON paths(rule_id);
CREATE INDEX IF NOT EXISTS idx_path_landers_path ON path_landers(path_id);
CREATE INDEX IF NOT EXISTS idx_path_offers_path ON path_offers(path_id);
CREATE INDEX IF NOT EXISTS idx_blocklist_user ON blocklist_entries(user_id);

CREATE TABLE IF NOT EXISTS audit_log (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  actor_user_id TEXT NOT NULL,
  actor_email TEXT NOT NULL,
  action TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_log_account ON audit_log(account_id, created_at);

CREATE TABLE IF NOT EXISTS traffic_source_daily_stats (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  program_id TEXT NOT NULL REFERENCES programs(id) ON DELETE CASCADE,
  traffic_source_id TEXT NOT NULL REFERENCES traffic_sources(id) ON DELETE CASCADE,
  date TEXT NOT NULL,
  external_campaign_id TEXT,
  external_zone_id TEXT,
  impressions INTEGER NOT NULL DEFAULT 0,
  spend_cents INTEGER NOT NULL,
  currency TEXT,
  origin TEXT NOT NULL DEFAULT 'api',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(program_id, date, external_campaign_id, external_zone_id)
);

CREATE INDEX IF NOT EXISTS idx_traffic_source_daily_stats_program_date 
  ON traffic_source_daily_stats(program_id, date);
CREATE INDEX IF NOT EXISTS idx_traffic_source_daily_stats_source_date 
  ON traffic_source_daily_stats(traffic_source_id, date);

CREATE TABLE IF NOT EXISTS traffic_source_campaign_mapping (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  traffic_source_id TEXT NOT NULL REFERENCES traffic_sources(id) ON DELETE CASCADE,
  program_id TEXT NOT NULL REFERENCES programs(id) ON DELETE CASCADE,
  external_campaign_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(traffic_source_id, external_campaign_id)
);

CREATE INDEX IF NOT EXISTS idx_traffic_source_campaign_mapping_source 
  ON traffic_source_campaign_mapping(traffic_source_id, external_campaign_id);
CREATE INDEX IF NOT EXISTS idx_traffic_source_campaign_mapping_program 
  ON traffic_source_campaign_mapping(program_id);

CREATE TABLE IF NOT EXISTS fx_rates (
  rate_date TEXT NOT NULL,
  pair TEXT NOT NULL,
  rate REAL NOT NULL,
  source_date TEXT NOT NULL,
  fetched_at INTEGER NOT NULL,
  PRIMARY KEY (rate_date, pair)
);

CREATE TABLE IF NOT EXISTS brands (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  click_id_param TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_brands_user_name ON brands(user_id, name COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_brands_user ON brands(user_id);
CREATE INDEX IF NOT EXISTS idx_offers_brand ON offers(brand_id);
CREATE INDEX IF NOT EXISTS idx_offers_user_token ON offers(user_id, url_token);
CREATE INDEX IF NOT EXISTS idx_programs_offer ON programs(offer_id);

CREATE TABLE IF NOT EXISTS deals (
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
CREATE INDEX IF NOT EXISTS idx_deals_brand_event ON deals(brand_id, event_type, effective_from);

CREATE TABLE IF NOT EXISTS campaign_creatives (
  id TEXT PRIMARY KEY,
  program_id TEXT NOT NULL REFERENCES programs(id),
  name TEXT NOT NULL,
  destination_url TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'off', 'archived')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_campaign_creatives_program_status
  ON campaign_creatives(program_id, status, created_at);

CREATE TABLE IF NOT EXISTS campaign_creative_history (
  id TEXT PRIMARY KEY,
  creative_id TEXT NOT NULL,
  program_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('created', 'name', 'url', 'status')),
  name TEXT NOT NULL,
  destination_url TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_campaign_creative_history_creative
  ON campaign_creative_history(creative_id, created_at);

CREATE TABLE IF NOT EXISTS click_archive_days (
  program_id TEXT NOT NULL REFERENCES programs(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'd1' CHECK (source IN ('d1', 'wae')),
  clicks_count INTEGER NOT NULL DEFAULT 0,
  real_clicks_count INTEGER NOT NULL DEFAULT 0,
  rollup_key TEXT NOT NULL,
  raw_keys_json TEXT NOT NULL DEFAULT '[]',
  archived_at INTEGER NOT NULL,
  pruned_at INTEGER,
  needs_refresh INTEGER NOT NULL DEFAULT 0,
  overflow_dims_json TEXT,
  has_legacy_clicks INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (program_id, day)
);

-- A superseded spend job may no longer exist when its rollup needs retrying.
CREATE TABLE IF NOT EXISTS click_rollup_repairs (
  rollup_key TEXT NOT NULL,
  token TEXT PRIMARY KEY NOT NULL,
  retry_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_click_rollup_due ON click_rollup_repairs(retry_at);

CREATE INDEX IF NOT EXISTS idx_expired_wae_refresh ON click_archive_days(day, program_id)
  WHERE source = 'wae' AND needs_refresh = 1 AND pruned_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_click_archive_days_rollup ON click_archive_days(rollup_key);
CREATE INDEX IF NOT EXISTS idx_click_archive_days_program_pruned
  ON click_archive_days(program_id, pruned_at, day);

CREATE TABLE IF NOT EXISTS click_storage_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  cutover_at INTEGER,
  wae_billing_synced_at INTEGER,
  wae_billing_cursor_period TEXT,
  wae_billing_cursor_account_id TEXT
);
INSERT OR IGNORE INTO click_storage_state (id) VALUES (1);
CREATE TABLE IF NOT EXISTS archived_click_refs (
  program_id TEXT NOT NULL REFERENCES programs(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  PRIMARY KEY (program_id, kind, entity_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_archived_entity ON archived_click_refs(kind, entity_id, program_id);

CREATE TABLE IF NOT EXISTS d1_billing_subtotals (
  account_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  period TEXT NOT NULL,
  clicks INTEGER NOT NULL,
  PRIMARY KEY (account_id, period)
);
INSERT OR IGNORE INTO d1_billing_subtotals SELECT account_id, period, clicks FROM billing_usage;

CREATE TABLE IF NOT EXISTS wae_staged_locators (
  generation TEXT NOT NULL,
  click_id TEXT NOT NULL,
  part_key TEXT NOT NULL,
  PRIMARY KEY (generation, click_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS wae_generation_cleanup (
  rollup_key TEXT PRIMARY KEY,
  raw_keys_json TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_wae_cleanup_expiry ON wae_generation_cleanup(expires_at, rollup_key);

CREATE TABLE IF NOT EXISTS legacy_click_parts (
  click_id TEXT PRIMARY KEY,
  program_id TEXT NOT NULL REFERENCES programs(id) ON DELETE CASCADE,
  part_key TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS wae_snapshot_versions (
  last_attempt INTEGER NOT NULL DEFAULT 0,
  program_id TEXT NOT NULL REFERENCES programs(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (program_id, day)
);

CREATE TABLE IF NOT EXISTS click_archive_guards (
  token TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  program_id TEXT,
  from_ms INTEGER NOT NULL,
  to_ms INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('archive', 'cost')),
  source_id TEXT,
  filters TEXT NOT NULL DEFAULT '[]',
  dirty INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_click_archive_guards_account ON click_archive_guards(account_id, expires_at);


CREATE TABLE IF NOT EXISTS source_cost_jobs (
  position INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  account_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source_id TEXT NOT NULL REFERENCES traffic_sources(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  filters TEXT NOT NULL,
  cents INTEGER NOT NULL,
  retry_at INTEGER NOT NULL DEFAULT 0,
  delayed INTEGER NOT NULL DEFAULT 0,
  UNIQUE(source_id, day, filters)
);
CREATE INDEX IF NOT EXISTS idx_source_cost_order ON source_cost_jobs(source_id, day);
CREATE INDEX IF NOT EXISTS idx_source_cost_due ON source_cost_jobs(retry_at);

CREATE TABLE IF NOT EXISTS wae_cost_leases (
  account_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  token TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

-- A stale owner must abort the whole D1 batch, including the ledger and cursor.
CREATE TABLE IF NOT EXISTS wae_cost_fence (
  stale INTEGER NOT NULL CHECK (stale = 0)
);

-- Frozen signed-click shares that outlived the final WAE snapshot.
CREATE TABLE IF NOT EXISTS wae_cost_archive_repairs (
  update_id TEXT NOT NULL REFERENCES cost_updates(id) ON DELETE CASCADE,
  program_id TEXT NOT NULL REFERENCES programs(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  filters TEXT NOT NULL,
  cents REAL NOT NULL,
  retry_at INTEGER NOT NULL DEFAULT 0,
  terminal_reason TEXT,
  PRIMARY KEY (update_id, program_id, day)
);
CREATE INDEX IF NOT EXISTS idx_cost_repair_due ON wae_cost_archive_repairs(retry_at);
CREATE INDEX IF NOT EXISTS idx_cost_repair_program ON wae_cost_archive_repairs(program_id, day);

CREATE TABLE IF NOT EXISTS wae_cost_plans (
  account_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  update_id TEXT NOT NULL UNIQUE,
  allocation TEXT NOT NULL,
  next_page INTEGER NOT NULL DEFAULT 0,
  retry_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS pending_lp_repairs (
  click_id TEXT PRIMARY KEY,
  program_id TEXT NOT NULL REFERENCES programs(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  visited_at INTEGER NOT NULL,
  retry_at INTEGER NOT NULL,
  snapshot_day TEXT,
  attribution TEXT
);
CREATE INDEX IF NOT EXISTS idx_lp_repair_retry ON pending_lp_repairs(retry_at) WHERE snapshot_day IS NULL;
CREATE INDEX IF NOT EXISTS idx_lp_repair_day ON pending_lp_repairs(snapshot_day, program_id, click_id);

-- One cumulative amount per observed cohort, independent of import frequency.
CREATE TABLE IF NOT EXISTS wae_cost_ledger (
  program_id TEXT NOT NULL REFERENCES programs(id) ON DELETE CASCADE,
  anchor INTEGER NOT NULL,
  metadata TEXT NOT NULL,
  cents REAL NOT NULL,
  resolved REAL NOT NULL,
  PRIMARY KEY (program_id, anchor, metadata)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_wae_cost_expiry ON wae_cost_ledger(anchor);

CREATE TABLE IF NOT EXISTS wae_cost_batches (
  update_id TEXT,
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  from_ms INTEGER NOT NULL,
  to_ms INTEGER NOT NULL,
  filters TEXT NOT NULL,
  payload TEXT NOT NULL,
  points INTEGER NOT NULL,
  attempted_at INTEGER,
  sent_at INTEGER
);
CREATE TABLE IF NOT EXISTS wae_cost_owners (
  batch_id TEXT NOT NULL REFERENCES wae_cost_batches(id) ON DELETE CASCADE,
  update_id TEXT NOT NULL,
  points INTEGER NOT NULL,
  PRIMARY KEY (batch_id, update_id)
);
CREATE INDEX IF NOT EXISTS idx_wae_owner_update ON wae_cost_owners(update_id);
CREATE INDEX IF NOT EXISTS idx_wae_pending_update ON wae_cost_batches(update_id) WHERE sent_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_wae_cost_batches_account ON wae_cost_batches(account_id, to_ms);
CREATE INDEX IF NOT EXISTS idx_wae_cost_batches_pending ON wae_cost_batches(sent_at);

-- Candidate lookup only. Folding still compares the full attribution key.
CREATE TABLE IF NOT EXISTS wae_pending_groups (
  fingerprint INTEGER NOT NULL,
  batch_id TEXT NOT NULL REFERENCES wae_cost_batches(id) ON DELETE CASCADE,
  PRIMARY KEY (fingerprint, batch_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_wae_pending_batch ON wae_pending_groups(batch_id);

CREATE TABLE IF NOT EXISTS wae_cost_batch_days (
  program_id TEXT NOT NULL REFERENCES programs(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  batch_id TEXT NOT NULL REFERENCES wae_cost_batches(id) ON DELETE CASCADE,
  PRIMARY KEY (program_id, day, batch_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_wae_cost_batch_days_batch ON wae_cost_batch_days(batch_id);

CREATE TABLE IF NOT EXISTS paused_hits (
  program_id TEXT NOT NULL REFERENCES programs(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  hits INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (program_id, day)
);
CREATE TABLE IF NOT EXISTS paused_hit_alerts (
  program_id TEXT NOT NULL REFERENCES programs(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  notified_at INTEGER NOT NULL,
  PRIMARY KEY (program_id, day)
);
CREATE TABLE IF NOT EXISTS account_notifications (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  href TEXT NOT NULL,
  program_id TEXT REFERENCES programs(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  read_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_account_notifications_user
  ON account_notifications(user_id, created_at DESC);
CREATE TABLE IF NOT EXISTS traffic_source_mapping_suggestions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  traffic_source_id TEXT NOT NULL REFERENCES traffic_sources(id) ON DELETE CASCADE,
  external_campaign_id TEXT NOT NULL,
  suggested_program_id TEXT REFERENCES programs(id) ON DELETE SET NULL,
  match_kind TEXT NOT NULL CHECK (match_kind IN ('landing_url', 'name_guess', 'unmatched', 'external', 'unread')),
  match_detail TEXT,
  external_name TEXT,
  spend_cents INTEGER NOT NULL DEFAULT 0,
  ignored INTEGER NOT NULL DEFAULT 0 CHECK (ignored IN (0, 1)),
  updated_at INTEGER NOT NULL,
  UNIQUE(traffic_source_id, external_campaign_id)
);
CREATE INDEX IF NOT EXISTS idx_mapping_suggestions_source
  ON traffic_source_mapping_suggestions(traffic_source_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_mapping_suggestions_user
  ON traffic_source_mapping_suggestions(user_id, updated_at DESC);

`;
