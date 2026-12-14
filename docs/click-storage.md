# Tiered Click Storage (WAE + R2 + D1)

Capve stores raw clicks in a three-tier architecture designed to keep **60M+ clicks/month affordable**, **last-90-day queries fast**, and **all historical data (>90 days) preserved in R2** (100% unsampled in `d1`/`hybrid` modes, and WAE-retained clicks with `_sample_interval` weights in `wae` mode).

## Architecture

| Tier | Backing store | Retention & scope | Purpose |
| --- | --- | --- | --- |
| **Hot clicks (0–90 days)** | Cloudflare **Workers Analytics Engine** (`CLICKS_AE`, dataset `capve_clicks`) | 90 days | Click ingestion without per-click D1 rows (`/r/:code`, `/c/:key`, `/lp/:clickId`), fast grouped reports, trends, creatives, affiliate stats, click log, and billing usage sync |
| **Cold archive (>90 days)** | Cloudflare **R2** (`CLICKS_ARCHIVE`, bucket `capve-clicks-archive`) | Forever | Lossless daily rollups (`rollups/v1/{program_id}/{YYYY-MM-DD}.json.gz`) for fast >90d grouped reports/trends + gzipped raw NDJSON (`raw/v1/{program_id}/{YYYY-MM-DD}/part-0000.ndjson.gz`) for >90d click logs, CSV exports, raw dimensions (`ip`, `user_agent`, `external_id`), and delayed conversion enrichment |
| **Transactional & conversions** | Cloudflare **D1** (`DB`) | Forever | Accounts, campaigns, routing, offers, conversions, billing, archive watermarks (`click_archive_days`, `click_storage_state`), pre-cutover clicks (until archived & pruned), and **converted clicks** (materialized on conversion so all conversion joins and FKs stay exact forever) |

### Why not D1 for all raw clicks?

Every D1 `INSERT INTO clicks` writes the table row plus 7 secondary indexes plus the billing trigger (~9 D1 row writes per click). At 60M clicks/month, raw D1 writes alone cost ~$540/month and hit D1's 10 GB database limit. Workers Analytics Engine has no secondary-index write multiplier and costs a fraction of D1 at high click volume, while R2 stores historical rollups and compressed raw click logs for ~$0.0185/GB-month with free egress.

## Zero-Data-Loss Guarantees

1. **Signed stateless click IDs (`clk_w_...`) and LP tokens (`?t=...`)**:
   - WAE applies equitable sampling under heavy bursts (>100 writes/sec per index) and expires data after 90 days.
   - In WAE mode, Capve mints compact HMAC-SHA256-authenticated click IDs (`clk_w_...`, ~54–65 chars) embedding `(program_id, affiliate_id, offer_id, created_at, is_bot)` and signs `/lp/:clickId?t=...` offer redirect URLs.
   - Before issuing a signed click, Capve retains each selected offer and lander in `archived_click_refs` once per campaign. A bounded isolate cache avoids repeated writes. This protects signed links even when sampling omits their clicks. If that check fails, capture falls back to D1.
   - Conversion postbacks (`/click?cnv_id=...` and `POST /api/v1/convert`) verify the HMAC signature, best-effort enrich full click context from WAE or R2, and materialize the single converted click row into D1 `clicks` (`INSERT OR IGNORE`). Even if WAE sampled out the click or a conversion arrives >90 days later, attribution never drops.
2. **Archive-first, verify-before-prune**:
   - The resumable archive cron (`5,15,25,35,45,55 * * * *`, every 10 minutes in its own Worker invocation, `worker/cron/archive-clicks.ts`) archives completed UTC days from D1 (> `D1_ARCHIVE_AFTER_DAYS`, which defaults to `CLICK_HOT_DAYS = 90` and can be lowered down to `0` to archive completed days immediately after UTC midnight) and WAE into R2 (rollup + raw NDJSON, up to 25 campaign-days per batch = 3,600 campaign-days/day), verifies every raw part and rollup object via `R2.head()`, and records each partition in `click_archive_days` (along with any overflowed rollup dimensions in `overflow_dims_json`).
   - For WAE days, the daily rollup is derived directly from the same cost-reconciled raw click stream written to R2, so raw parts and rollups always publish consistent spend.
   - `pruneArchivedD1Clicks` only deletes **non-converted** D1 rows on days whose rollup and every raw part are verified in R2 and past a short grace window so in-flight D1 report scans finish cleanly (`D1_PRUNE_AFTER_DAYS` for `source = 'd1'`, defaulting to `CLICK_HOT_DAYS`, accepting `0` once WAE cutover is active while keeping a 1-day floor in `d1`/`hybrid` modes and before cutover so D1 24-hour visitor uniqueness stays intact; `source = 'wae'` mixed days still wait for `CLICK_HOT_DAYS`). Converted clicks remain in D1 forever.
   - When `CLICKS_ARCHIVE` is bound, `runRetention` never deletes unarchived raw clicks.
3. **Zero double-counting**:
   - `click_storage_state.cutover_at` marks the exact millisecond WAE-only writes began (persisted before writing the first WAE-only click).
   - Reports combine disjoint click populations within each requested interval, including fallback clicks and removable D1 samples. The main sources are verified R2 archived days (`source = 'd1'` and older `source = 'wae'` once archived and fresh), unpruned pre-cutover D1 sub-ranges, and live WAE intervals (preferring R2 once archived beyond `CLICK_HOT_DAYS - 2`, while reading unarchived days through WAE’s 90-day retention and pending refreshes until the last snapshot can publish, even when the configured hot window is shorter).
   - Materialized converted WAE clicks (`clk_w_...`) are excluded from the D1 `billing_count_click` trigger (`migrations/0048_click_archive_watermarks.sql`) and from D1 click-count scans in WAE mode.
   - Every WAE aggregate query weights metrics by `_sample_interval`, and WAE raw exports to R2 preserve `_sample_interval` as `sample_weight` so multidimensional, partial-day, creative, and cost-update raw-fallback reads stay statistically consistent with rollups even under burst sampling (note: `sample_weight` preserves aggregate estimates, not the individual click IDs omitted by WAE sampling). For workloads requiring 100% unsampled individual click logs above WAE's burst sampling threshold (>100 writes/sec/campaign), run `CLICK_STORAGE_MODE = "hybrid"` so unsampled D1 rows are archived to R2 before pruning.

## Storage Modes (`CLICK_STORAGE_MODE`)

| Mode | Behavior |
| --- | --- |
| `d1` (default when `CLICKS_AE` is unbound) | Writes & reads clicks from D1. If `CLICKS_ARCHIVE` is bound, completed days older than `D1_ARCHIVE_AFTER_DAYS` (default `CLICK_HOT_DAYS`, down to `0`) are archived to R2 rollups + raw logs, and non-converted D1 rows are pruned once verified in R2 after `D1_PRUNE_AFTER_DAYS` (default `CLICK_HOT_DAYS`, floored at `1` in `d1`/`hybrid` modes to preserve 24-hour visitor uniqueness). |
| `hybrid` | Dual-writes clicks to D1 and WAE (`CLICKS_AE`), reads from D1 + R2. Safe warm-up mode. |
| `wae` | No routine D1 raw click inserts after cutover. First use persists campaign target references (writes to WAE, signs `clk_w_...` and `/lp?t=...`, reads WAE for last 90d + R2 for >90d + unpruned pre-cutover D1, syncs monthly `billing_usage` from WAE every 15 min). **Automatically degrades to `hybrid`** if `CF_ANALYTICS_API_TOKEN` or `CF_ACCOUNT_ID` is missing so deployments never break before secrets are set. |

## Production Activation Steps (capve.app)

`wrangler.toml` `[env.production]` already binds `CLICKS_AE` (`capve_clicks`), `CLICKS_ARCHIVE` (`capve-clicks-archive`), and sets `CLICK_STORAGE_MODE = "wae"`, `CF_ACCOUNT_ID`, `CLICKS_AE_DATASET`, `CLICK_HOT_DAYS = "90"`, `D1_ARCHIVE_AFTER_DAYS = "0"`, and `D1_PRUNE_AFTER_DAYS = "0"` (archiving completed pre-cutover D1 days to compact R2 rollups + lossless raw logs and draining verified non-converted D1 rows immediately once WAE cutover is active, while keeping a 1-day pruning floor before cutover or in `d1`/`hybrid` modes, WAE hot for 90 days, and converted clicks in D1 forever). The deploy workflow creates `capve-clicks-archive` if it does not exist yet and runs migrations `0048` and `0049`.

Until `CF_ANALYTICS_API_TOKEN` is set, production automatically runs in **safe `hybrid` mode** (dual-writing to D1 + WAE, reading D1 + R2). To activate **full `wae` mode**:

1. Create a Cloudflare API token with **Account → Account Analytics → Read** permission on account `9ee3d7479a3c359681e3fab2c8cb22c0`.
2. Before enabling WAE-only capture, use the token with the Analytics Engine SQL API to check the grouped landing-page aggregate against the live dataset. The redirect readiness probe only checks basic SQL access. Keep hybrid capture active if the query fails.

   ```sql
   SELECT blob8 AS country,
     COUNT(DISTINCT if(double5 > 0, blob17, '')) AS lp_distinct_raw,
     MAX(if(double5 <= 0 OR blob17 = '', 1, 0)) AS lp_has_empty,
     SUM(double5) AS lp_rows,
     SUM(double5 * _sample_interval) AS lp_weighted
   FROM capve_clicks
   WHERE timestamp >= NOW() - INTERVAL '1' HOUR
   GROUP BY blob8 LIMIT 10
   ```

3. Store the token as a Worker secret:
   ```bash
   bunx wrangler secret put CF_ANALYTICS_API_TOKEN --env production
   ```
4. Verify on `https://capve.app`:
   - Click a tracking link (`/r/:code` or `/c/:key`) and confirm the generated `click_id` starts with `clk_w_`.
   - Use a test campaign to fire a postback (`/click?cnv_id=clk_w_...`, adding `&key=<account-postback-key>` when the account requires it) and confirm the conversion appears in reports and logs.
   - Run a last-7-day grouped report and a >90-day report and confirm both return accurate metrics.

## Recovery and cost imports

Before an isolate switches to WAE-only redirects, it probes the configured dataset with a two-second timeout. Concurrent redirects share the probe. Success is cached for five minutes and failure for 15 seconds. A failed probe or cutover initialization keeps the click in D1. D1 clicks and their LP events use a separate `d1:` mirror index in WAE. Reports, billing and archives count the D1 originals even when the mirror is sampled out. Monthly D1 subtotals survive pruning and are added to the latest monthly WAE estimate, which can move down as sampling changes. After month rollover, billing reconciles the previous month until a full pass starts at or after 01:00 UTC and completes. Previously stored WAE data still requires working SQL credentials. Funnel samples stay in D1 so clearing them removes them from reports.

The archive waits until 01:00 UTC before snapshotting the previous day to allow for indexing delays. WAE refreshes write new object keys. After verification, one D1 transaction switches the manifest and the legacy click locators if the snapshot version is still current. The cron removes abandoned and superseded generations after a one-day grace period.

The D1 export checkpoints its cursor and rollup in R2 after a bounded number of pages. A cost or LP edit invalidates the checkpoint. The next run prioritizes untouched partitions so a failing day cannot monopolize the queue. Archived creative, lander and offer references are indexed in D1 for history checks.

When a published day with unpruned D1 clicks misses its last WAE refresh, the cron repairs one such day per run after the midnight grace period. Recovery shares the account’s spend lock and skips busy accounts. After the final grace period, edits to a published day go directly to R2. Recovery preserves fractional prices when D1 holds their rounded value. It copies remaining D1 prices and visits into the existing raw parts, keeps signed observations as last archived, checks that every eligible D1 click was present, and rebuilds the rollup before allowing pruning. Missing parts or unmatched rows leave pruning blocked and produce a cron error. This recovery cannot reconstruct signed observations or changes that never reached R2 before WAE expired.

LP events keep the original click dimensions. For prior-day visits, a pending D1 marker lets the archive cron or a repeat request retry interrupted repairs. Signed visits on refreshable WAE days stay in D1 through the 90-day window so a snapshot taken before SQL visibility can still include the visit. Each retained visit counts once, even if WAE returns it with a sampling weight. If both the click and event are absent, the visit contributes one LP observation with the original event dimensions and no extra click. For older signed clicks missing from a published archive, the repair appends a visit-only row and rebuilds the rollup. If an older archive is missing, the repair keeps its attribution and waits for the manifest to return without using a retry slot. A pending refresh includes late visits through the last eligible snapshot day. From 23:00 UTC on the last eligible day until 01:00 UTC the next morning, visits wait for a pending first snapshot or spend refresh to finish. The cron then applies queued visits to the latest published archive, even if the refresh failed. Repeat visits skip the R2 work once the repair is recorded. Signed LP links encrypt the payload when it contains IP or user-agent data. If WAE sampled out the original click, an observed LP contributes its own weight to reports without creating a click log entry.

Legacy D1 archives retain a click ID to raw part lookup in D1 for delayed conversions. This uses additional D1 space proportional to archived legacy clicks. Signed WAE clicks do not need this index.

The production deploy workflow provisions the `capve-cost-work` Queue. The deployment token needs queue management permission. Each message contains only a wake-up signal. Each sync replaces queued groups together with that day’s mapped stats in one D1 transaction. A missing group or newly mapped campaign therefore retires its obsolete queued job. A retry delay appears alongside any provider warning. Overlapping replacements keep their provider order across retries. Independent groups can proceed while an earlier group is busy. In WAE mode a delivery processes at most four provider groups and spends the remaining write allowance on older batches. A minute cron recovers missed deliveries and serves self-hosted installs without a queue. Unmapped imports return the number of staged groups in `queued_groups`. A failed group records a delay on the source and schedules a wake-up after 60 seconds. Successful deliveries request another wake-up while eligible groups remain. Empty deliveries stop. Mapped daily stats remain synchronous.

Manual updates and source imports allocate spend across the whole matched group. Large queries split on UTC hour boundaries so every click cohort stays with its adjustments. A single dense hour still determines peak reconciliation memory. Large allocations stage all pages as gzip objects under `work/cost/`. D1 records the audit entry and page list before queueing the first page. Each ledger transaction checks the current lease token and advances the page cursor. After an interruption the queue or minute cron resumes at the first uncommitted page, and new replacements for that account wait until the plan finishes. If recovery crosses the last snapshot window, the worker waits until 01:00 UTC and transfers each expired campaign-day’s full signed-click share to a durable R2 repair job. This replaces the total across matching signed observations, including pages that committed before the interruption. D1 fallback prices remain separate. A missing archive or absent matches keep the repair pending with hourly retries and block overlapping spend replacements until the archive is restored. The worker removes staging objects after committing the last page or transferring its share. The archive sweeper can recover interrupted cleanup after one day. Adjustments retain IP and user agent alongside external ID for the same attribution across WAE and R2. Each invocation emits at most 200 adjustments across sources. The archive cron continues unsent batches every ten minutes. Manual replacements wait for overlapping batches to finish. Manual responses include `pending_adjustments` when writes remain queued. Scheduled replacements use an indexed fingerprint to locate unattempted batches and verify the full group key before folding each delta. The history count follows each folded point’s latest replacement. Publishing a batch removes its lookup entries. Interrupted batches keep their payload and a stable ID for each adjustment in `blob17`. After a five-minute grace period the cron checks SQL receipts and resends only missing IDs. Analytics Engine is append-only. A missing receipt due to sampling or prolonged indexing delay can still cause a duplicate on recovery.

Each queued adjustment batch records the campaigns and UTC days it affects. D1 accumulates the deltas in one ledger entry per campaign, click timestamp and set of attribution fields for the 90-day hot window plus one day so cleanup cannot race the final snapshot. From 23:00 UTC on the last eligible day until 01:00 UTC the next morning, spend replacements that overlap a missing or refreshing WAE day return HTTP 409 before changing any tier. Published days remain editable in R2. Successful publication removes the queue payload. Replacements and archives use the cumulative amounts and exclude the corresponding Analytics Engine events, which may be sampled or delayed. Unsent adjustments are included in archive snapshots. Live reports still use sampled Analytics Engine estimates. An update that starts during export invalidates the snapshot so the job retries it.

R2 cost updates count matches and sample weights before rewriting one raw part at a time. When cents do not divide evenly, the earliest clicks receive the extra cents, with click ID breaking ties. Overlapping parts can require additional reads to find that boundary. A superseded job stops writing prices and rebuilds the rollup from the parts already saved. Each writer records a repair before the first raw write and clears it after publishing the rollup. If the Worker stops unexpectedly, the repair becomes eligible after 17 minutes. A caught publication error makes it eligible immediately. The archive cron retries one affected rollup per run with hourly backoff. It never reapplies the superseded edit. Large ranges still need enough execution time and R2 calls to complete the passes.
