# Click Storage (WAE + R2)

Capve stores all click analytics in **Cloudflare Workers Analytics Engine (WAE)** for hot 0–90 day queries and **Cloudflare R2** for permanent >90-day daily rollups and compressed raw click logs, keeping D1 strictly for transactional data and materialized **converted clicks** (`converted_clicks`).

## Architecture

| Tier | Backing store | Retention & scope | Purpose |
| --- | --- | --- | --- |
| **Hot clicks (0–90 days)** | Cloudflare **Workers Analytics Engine** (`CLICKS_AE`, dataset `capve_clicks`) | 90 days | Zero-D1-write click ingestion (`/r/:code`, `/c/:key`, `/lp/:clickId`), fast grouped reports, trends, creatives, affiliate stats, click logs, and 15-minute `billing_usage` sync |
| **Cold archive (>90 days & pre-cutover history)** | Cloudflare **R2** (`CLICKS_ARCHIVE`, bucket `capve-clicks-archive`) | Forever | Lossless daily rollups (`rollups/v1/{program_id}/{YYYY-MM-DD}.json.gz`) for fast >90d grouped reports/trends + gzipped raw NDJSON (`raw/v1/{program_id}/{YYYY-MM-DD}/part-0000.ndjson.gz`) for >90d click logs, CSV exports, raw dimensions (`ip`, `user_agent`, `external_id`), and delayed conversion enrichment |
| **Transactional & conversions** | Cloudflare **D1** (`DB`) | Forever | Accounts, campaigns, routing, offers, conversions, billing, archive watermarks (`click_archive_days`, `click_storage_state`), and `converted_clicks` (materialized on conversion + synthetic `Capve Funnel Test` samples so all conversion joins and FKs stay exact forever) |

### Why WAE + R2 instead of a D1 `clicks` table?

Every D1 `INSERT INTO clicks` previously wrote the table row plus secondary indexes plus triggers (~9 D1 row writes per click), hitting D1's storage and cost limits at scale. Workers Analytics Engine has no secondary-index write multiplier and handles high click volume at a fraction of the cost, while R2 stores historical rollups and compressed raw click logs for ~$0.0185/GB-month with free egress. Legacy D1 click analytics are retired in two zero-downtime phases:

1. **Expand (`migrations/0050_create_converted_clicks.sql`)**: creates `converted_clicks` (with separate `is_sample` and `local_only` markers), backfills converted clicks, genuine funnel-test samples (`is_sample = 1, local_only = 1`), and any unarchived unsigned legacy clicks (`is_sample = 0, local_only = 1` — including unarchived spoofed-UA `Capve Funnel Test` rows, so they remain queryable without being deleted by sample cleanup), re-points `conversions.click_id` to `converted_clicks(id)`, records `click_archive_days.has_legacy_clicks`, and installs temporary compatibility triggers while leaving `clicks` and `d1_click_days` intact. Even if the Worker upload is interrupted after `0050` commits, the live Worker continues serving redirects, D1/hybrid fallback writes, and click-ID conversion postbacks with zero downtime.
2. **Contract (`migrations/0051_drop_legacy_d1_clicks.sql`)**: applied **only after** Phase 2a (`0050` + the WAE/R2-only Worker) is deployed and serving all traffic (self-hosted installs upgrading from a pre-`0050` release must deploy the `0050` release first before running `0051`). Before applying migrations, `.github/workflows/deploy.yml` runs `scripts/verify-r2-archives.mjs`, which enforces that `converted_clicks` (migration `0050`) already exists, verifies that every `rollup_key` and `raw_keys_json` object referenced by remaining non-`local_only` legacy rows in `clicks` exists in R2 (`GET` with `Range: bytes=0-0` — confirming object existence, not re-parsing file payloads), and publishes a timestamped snapshot into `_m0051_verified_meta` / `_m0051_verified_archives`. Migration `0051` enforces an atomic SQL gate (`_m0051_archive_gate`) that aborts if any legacy click lacks both a clean (`needs_refresh = 0`) R2 archive copy (with no `pending_lp_repairs`) and a `converted_clicks` (`local_only = 1`) copy, or if any legacy-dependent manifest lacks a fresh (<= 1 hour old) verified snapshot with zero drift. WAE-only days with no remaining legacy rows in `clicks` are excluded so live archive cron ticks do not invalidate the snapshot, and fresh installs with empty `clicks` skip R2 verification cleanly. Once the gate passes, `0051` drops all compatibility/legacy triggers, `clicks`, and `d1_click_days` with zero live readers or writers.

### If the pre-0051 gate fails

- **`converted_clicks (migration 0050) has not been applied yet`**: deploy the Phase 2a release (`0050_create_converted_clicks.sql` + the WAE/R2-only Worker) first, then deploy `0051`.
- **`CHECK constraint failed: unarchived_clicks = 0`**: inspect dirty archive days (`SELECT program_id, day, needs_refresh FROM click_archive_days WHERE needs_refresh = 1`), pending landing-page repairs (`SELECT COUNT(*) FROM pending_lp_repairs`), or unarchived legacy clicks (`SELECT COUNT(*) FROM clicks c WHERE substr(c.id,1,6) != 'clk_w_' AND substr(c.id,1,9) != 'clk_test_' AND NOT EXISTS (SELECT 1 FROM converted_clicks cc WHERE cc.id = c.id AND cc.local_only = 1) AND NOT EXISTS (SELECT 1 FROM legacy_click_parts lp WHERE lp.click_id = c.id)`). Let the 10-minute archive cron drain `needs_refresh` and `pending_lp_repairs` (or backfill missing `local_only = 1` rows into `converted_clicks`), then re-run `verify-r2-archives.mjs` and apply `0051`.
- **`CHECK constraint failed: unverified_manifests = 0`**: re-run `scripts/verify-r2-archives.mjs` chained with `&&` immediately before `wrangler d1 migrations apply` (snapshots expire after 1 hour, and self-hosted deploys must set both `D1_DATABASE_ID` and `R2_BUCKET`).

## Zero-Data-Loss Guarantees

1. **Signed stateless click IDs (`clk_w_...`) and LP tokens (`?t=...`)**:
   - WAE applies equitable sampling under heavy bursts (>100 writes/sec per index) and expires data after 90 days.
   - Capve mints compact HMAC-SHA256-authenticated click IDs (`clk_w_...`, ~54–65 chars) embedding `(program_id, affiliate_id, offer_id, created_at, is_bot)` and signs `/lp/:clickId?t=...` offer redirect URLs.
   - Before issuing a signed click, Capve retains each selected offer and lander in `archived_click_refs` once per campaign (with a bounded isolate cache) so target references remain protected even if sampling omits individual clicks.
   - Conversion postbacks (`/click?cnv_id=...` and `POST /api/v1/convert`) verify the HMAC signature, best-effort enrich full click context from WAE or R2, and materialize the single converted click row into D1 `converted_clicks` (`INSERT OR IGNORE`). Even if WAE sampled out the click or a conversion arrives >90 days later, attribution never drops.
2. **Continuous WAE -> R2 archival**:
   - The resumable archive cron (`5,15,25,35,45,55 * * * *`, every 10 minutes in its own Worker invocation, `worker/cron/archive-clicks.ts`) snapshots completed WAE UTC days into R2 (daily rollup + gzipped raw NDJSON parts, up to 25 campaign-days per batch), verifies every raw part and rollup object via `R2.head()`, and records each partition in `click_archive_days` (along with any overflowed rollup dimensions in `overflow_dims_json`).
   - The daily rollup is derived directly from the same cost-reconciled raw click stream written to R2, so raw parts and rollups always publish consistent spend.
   - The archive waits until `01:00 UTC` before snapshotting the previous day to allow for WAE indexing delays. WAE refreshes write new object keys, switch the manifest atomically in D1, and clean up superseded generations after a one-day grace period.
3. **Zero double-counting & historical continuity**:
   - Reports combine disjoint click populations within each requested interval: verified R2 archived days (`source = 'd1'` pre-cutover history, `has_legacy_clicks = 1` ordinary non-`clk_w_` fallback/pre-cutover slices, and older `source = 'wae'` days beyond `CLICK_HOT_DAYS - 2`), live WAE intervals (up to WAE's 90-day retention and pending `needs_refresh = 1` days), and synthetic `Capve Funnel Test` samples stored in `converted_clicks`.
   - Every WAE aggregate query weights metrics by `_sample_interval`, and WAE raw exports to R2 preserve `_sample_interval` as `sample_weight` so multidimensional, partial-day, creative, and cost-update raw-fallback reads stay statistically consistent with rollups even under burst sampling.
   - Pre-cutover historical R2 days (`source = 'd1'`) are always read from R2 even inside the 90-day window. Mixed `source = 'wae'` days that also contain archived ordinary D1 clicks (`has_legacy_clicks = 1` or on/before `cutover_at`) read their ordinary non-`clk_w_` rows from R2 alongside live signed `clk_w_` rows from WAE inside the hot window (preventing both fallback click loss and double-counting), and graduate to full R2 rollup reads once past the hot window.

## Local Development & Tests (`LOCAL_WAE_EMULATOR`)

Production and top-level `wrangler.toml` deploys **never** set `LOCAL_WAE_EMULATOR`. For local `bun run dev` (`vite.config.ts` in `serve` mode only) and Vitest / MCP tests (`wrangler.vitest.toml`), `LOCAL_WAE_EMULATOR = "true"` activates an in-memory WAE emulator (`worker/lib/wae-local.ts`) whenever `CF_ANALYTICS_API_TOKEN` is unset. It evaluates Capve's WAE ClickHouse SQL subset locally and enforces Cloudflare WAE SQL 422 constraints (rejecting standalone `NULL` in `if()` and aliased columns referenced by raw name in `GROUP BY`/`ORDER BY`) so SQL regressions fail fast in tests.

## Production Configuration (`capve.app` & Self-Hosted)

`wrangler.toml` `[env.production]` binds:
- `CLICKS_AE` (`capve_clicks`) — Workers Analytics Engine dataset
- `CLICKS_ARCHIVE` (`capve-clicks-archive`) — R2 archive bucket
- `COST_WORK` (`capve-cost-work`) — Queue for deferred spend imports
- Vars: `CF_ACCOUNT_ID`, `CLICKS_AE_DATASET = "capve_clicks"`, `CLICK_HOT_DAYS = "90"`
- Secrets: `AUTH_SECRET` (32+ chars) and `CF_ANALYTICS_API_TOKEN` (Cloudflare API token with **Account → Account Analytics → Read** permission)

Set the WAE SQL read token as a Worker secret:
```bash
bunx wrangler secret put CF_ANALYTICS_API_TOKEN --env production
```

Verify on `https://capve.app`:
- Click a tracking link (`/r/:code` or `/c/:key`) and confirm the generated `click_id` starts with `clk_w_`.
- Fire a test postback (`/click?cnv_id=clk_w_...`, adding `&key=<account-postback-key>` when required) and confirm the conversion appears in reports and logs.
- Run a recent grouped report and an archived historical report and confirm both return accurate metrics.

## Cost Imports, Late LPs, and Billing Sync

- **Spend updates**: `applyCostUpdate` spreads total spend proportionally across matching human clicks in R2 archives, live WAE, and any real `local_only = 1, is_sample = 0` legacy clicks in `converted_clicks` (updated in a single fenced `json_each` batch).
- **Billing usage sync**: `syncWaeBillingUsage` runs on the 15-minute billing cron, reading real non-bot WAE click counts per UTC month and adding any historical pre-cutover subtotals in `d1_billing_subtotals`. After month rollover, it reconciles the previous month until a full pass starts at or after `01:00 UTC` and completes. Funnel test samples stay in `converted_clicks` and are excluded from billing.
- **Late LP visits**: LP events carry the original click dimensions. For prior-day visits, a pending D1 marker lets the archive cron or a repeat request retry interrupted repairs. Signed visits on refreshable WAE days stay in D1 through the 90-day window so snapshots include them without double-counting. Signed LP links encrypt the payload when it contains IP or user-agent data.
- **Legacy click locators**: Pre-cutover R2 archives retain `legacy_click_parts` in D1 for delayed conversion attribution on historical unsigned click IDs. Signed WAE clicks do not need this index.
- **Deferred cost imports**: The deploy workflow provisions the `capve-cost-work` Queue. Each sync replaces queued groups together with that day's mapped stats in one D1 transaction, and a minute cron recovers missed deliveries (and serves self-hosted installs without a queue).
- **WAE & R2 spend updates**: Manual updates and source imports allocate spend across the whole matched group, splitting large queries on UTC hour boundaries and staging pages under `work/cost/` when needed. D1 accumulates cumulative deltas in `wae_cost_ledger` through the 90-day hot window plus one day so archive snapshots always publish exact spend. From `23:00 UTC` on the last eligible snapshot day until `01:00 UTC` the next morning, spend replacements overlapping a missing or refreshing WAE day return HTTP 409 before changing any tier; published R2 days remain editable directly in R2 with fenced generation publishing and automatic rollup repair.
