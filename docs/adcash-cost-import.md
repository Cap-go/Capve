# Adcash Cost and Impressions Import

Capve can automatically import daily spend and impressions from Adcash (and other traffic sources) instead of relying only on per-click cost parameters. This ensures your reported costs match what the traffic source actually billed you.

## The problem

When traffic sources send clicks with a cost parameter (e.g., `cost=0.0011`), Capve sums those values. But visits that were billed by the source but never reached Capve (e.g., due to network issues, filtering, or bot detection) are missing. This creates a gap between:

- What Adcash billed you: €98.79 for 84,171 impressions
- What Capve reports: €70.62 for 59,275 clicks

The per-unit cost matches (~€0.0011), but the gap comes from impressions that never became Capve clicks.

## The solution

Capve now:

1. **Imports daily stats** from the Adcash Advertiser Reporting API (or other sources): impressions and spend per campaign per day
2. **Shows both figures.** `metrics.cost_cents` stays the sum of per-click costs (`[redirection_cost]` and similar). `imported_spend_cents` is the API spend for the range, or null when no daily-stats row exists. Impressions are returned the same way.
3. **Profit, ROI, CPC and event CPA use the imported spend** when `imported_spend_cents` is not null, including a reported zero. They use the click cost otherwise. The two amounts are never added together.
4. **The performance chart uses the same rule, per day.** A day with an imported row uses that spend (including zero). A day with no row keeps its click cost. One imported day does not drop the click cost of the others.

## Setup

### 1. Configure the traffic source API

1. Go to **Traffic Sources** → select your Adcash source. Creating it from the Adcash template pre-selects **Adcash**
2. Under **Cost API**, confirm **Adcash** is selected
3. Paste the **Reporting API token** from Adcash → Settings → API Tokens (the advertiser panel is [adcash.myadcash.com](https://adcash.myadcash.com)). Capve exchanges that long-lived token for a 15-minute access token. A Client API token is not used for spend.
4. Save

The API key is encrypted with `AUTH_SECRET` and never returned by the API.

### 2. Map external campaign IDs

Adcash reports stats per campaign ID (e.g., `459729072`). You need to tell Capve which Capve campaign each Adcash campaign ID belongs to. In **Traffic sources → Spending API → Campaign IDs**, pick the Capve campaign and enter the Adcash campaign id.

**Via API:**

```bash
curl -X POST https://capve.app/api/sources/{source_id}/campaign-mappings \
  -H "Cookie: capve_session=..." \
  -H "Content-Type: application/json" \
  -d '{
    "program_id": "prg_3962871f25579c05",
    "external_campaign_id": "459729072"
  }'
```

**Via MCP (from Claude Desktop or another MCP client):**

```
Please map Adcash campaign 459729072 to Capve campaign prg_3962871f25579c05
```

### 3. Sync costs

The hourly cron (`worker/cron/`) automatically pulls spend from sources with a configured cost API.

**Manual sync (via API):**

```bash
curl -X POST https://capve.app/api/sources/{source_id}/sync-cost \
  -H "Cookie: capve_session=..." \
  -H "Content-Type: application/json" \
  -d '{"from": "2026-11-01", "to": "2026-11-16"}'
```

`date` still syncs one day. Omit the body to sync yesterday and today. `from` and `to` are inclusive and both required together. A range cannot exceed 366 days.

**Manual sync (via MCP):**

```
Please sync Adcash costs from 2026-11-01 to 2026-11-16
```

Omit `date`, `from` and `to` to sync yesterday and today (default).

## How it works

### Cost precedence

`metrics.cost_cents` is always the click sum. `imported_spend_cents` is the sum of imported `spend_cents` for the selected range, or null when that campaign has no daily-stats rows in the range (`cost_source` is `daily_stats` or `clicks`).

Profit, ROI, CPC and per-event CPA replace click cost only on days that have an imported row. Other days in the range keep their click cost. The two amounts are never added for the same day. The chart's `cost_cents` follows that same per-day rule, so a partial import (the hourly job only fills yesterday and today) does not zero the rest of the range.

The hourly cron imports yesterday and today in UTC only. Older days keep showing click cost until a manual sync for that date or an inclusive `from`/`to` range.

### Impressions

When daily stats exist, reports show:
- **Campaign list**: optional Impressions column (off until enabled in Columns). Total for the date range.
- **Trends**: `impressions` on each day that has a daily-stats row
- **Campaign report and CSV**: impressions for the range, blank when none were imported

### Timezone handling

- Adcash Reporting API v2 buckets a `date` group in the **account timezone**. The published example reports `meta.timezone` as `Europe/Paris`. There is no documented timezone parameter.
- Capve stores that `date` value as the daily-stats day (`YYYY-MM-DD`) so the total matches Adcash's own daily report.
- The hourly job still asks for yesterday and today in **UTC**. Near midnight those UTC dates can differ from the account's calendar day.
- Capve reports group clicks by the account's timezone offset.

For campaigns with high traffic near midnight, clicks and imported stats can disagree by the account-timezone offset.

### Campaign mapping

Without a mapping, the sync still runs and updates per-click costs (the fallback), but it doesn't store daily stats because it doesn't know which Capve campaign the external campaign ID belongs to.

**One external campaign → one Capve campaign.** If you split one Adcash campaign across multiple Capve campaigns (e.g., by country using routing rules), you cannot import daily stats at the per-campaign level. The sync will spread the spend over all matching clicks using the zone/campaign tokens as before.

## Database schema

### `traffic_source_daily_stats`

Stores imported spend and impressions per campaign per day.

```sql
CREATE TABLE traffic_source_daily_stats (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  program_id TEXT NOT NULL,           -- Capve campaign
  traffic_source_id TEXT NOT NULL,
  date TEXT NOT NULL,                 -- UTC YYYY-MM-DD
  external_campaign_id TEXT,          -- Source's campaign ID
  external_zone_id TEXT,              -- Source's zone/placement ID
  impressions INTEGER NOT NULL,
  spend_cents INTEGER NOT NULL,
  origin TEXT NOT NULL DEFAULT 'api', -- 'api' or 'manual'
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(program_id, date, external_campaign_id, external_zone_id)
);
```

### `traffic_source_campaign_mapping`

Maps external campaign IDs to Capve campaigns.

```sql
CREATE TABLE traffic_source_campaign_mapping (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  traffic_source_id TEXT NOT NULL,
  program_id TEXT NOT NULL,
  external_campaign_id TEXT NOT NULL, -- Adcash campaign_id, PropellerAds campaign_id, etc.
  created_at INTEGER NOT NULL,
  UNIQUE(traffic_source_id, external_campaign_id)
);
```

## API endpoints

- `GET /api/sources/:id/campaign-mappings` — list mappings for a source
- `POST /api/sources/:id/campaign-mappings` — create/update a mapping
  - Body: `{ "program_id": "prg_...", "external_campaign_id": "459729072" }`
- `DELETE /api/sources/:id/campaign-mappings/:mappingId` — delete a mapping

- `POST /api/sources/:id/sync-cost` — trigger a manual sync
  - Body: `{ "date": "2026-11-16" }` for one day, `{ "from": "2026-11-01", "to": "2026-11-16" }` for an inclusive range, or `{}` for yesterday and today (UTC)

- `GET /api/sources/:id/campaigns` — Capve campaigns assigned to this source (the Spending API campaign picker)
- `GET /api/sources/campaign-counts` — campaign counts keyed by traffic source id

## Adding a cost provider

Spend import is not tied to one network. Register one provider in `worker/cron/cost-providers.ts` (`COST_PROVIDERS`). Set `id`, `name`, `key_label`, `key_help`, `docs_url`, and `fetchSpend`. The Traffic sources → Spending API form, on every source, renders the dropdown, key label, help text, and docs link from that list. The hourly cron and manual sync use the same registry. See the README section “Adding a cost API provider”.

`fetchSpend` returns one row per day (and campaign or zone when the API provides them). `spend_cents` is the account currency with no FX conversion. Errors must not include the token or the response body.

Adcash (`adcashProvider`) calls [Advertiser Reporting API v2](https://support.adcash.com/en/articles/38-advertiser-reporting-api-v-2). It POSTs the stored Reporting API token to `https://adcash.myadcash.com/api/v2/auth/token` as `{ "api_token" }`, then GETs `https://adcash.myadcash.com/api/v2/advertisers/reports` with `Authorization: Bearer` set to the returned access token. Query params are `start_date`, `end_date` and `group_by=date,campaign` (at most two dimensions, so there is no zone breakdown). `spending` is major units in the account currency (EUR or USD). A request covers at most 60 days; longer ranges are split. The signed-in reference is `https://adcash.myadcash.com/docs/advertiser-reporting-api`.

PropellerAds (`propellerProvider`, id `propellerads`) is the second provider. It GETs `https://ssp-api.propellerads.com/v5/adv/statistics` (`adv-statistics-with-pagination`) with `Authorization: Bearer`, `group_by[]=date_time` and `group_by[]=campaign_id`, `day_from` / `day_to` as `YYYY-MM-DD hh:mm:ss`, `tz=+0000`, and follows `total_pages` up to 50 pages. More than that aborts the import and leaves stored rows unchanged. When the source has campaign links, only those ids are sent as `campaign_id[]`. A source with no link still requests the whole account so unmapped spend can be spread onto clicks. The statistics schema has no Cost field: dashboard Cost matches `spent` (three decimals, example `123.456`). `money` is a higher-precision companion and `spent_with_vat` includes VAT; neither is stored. `spent` is summed in dollars for the campaign-day, then rounded once to USD cents. Each synced day replaces that source's rows, so an older zone breakdown does not keep stale cents.

Set `cost_api` on a source template only to pre-select a provider. Any source can still choose any registered provider. Tokens with `kind: "campaign"` and `kind: "zone"` tell the sync which click fields match rows that have no campaign-id mapping.

## Limitations

- **Revenue is out of scope**: this feature only imports costs, not conversions or revenue
- **Manual imports**: no UI for uploading a CSV of daily stats (API only)
- **Adcash timezone**: report days follow the Adcash account timezone (the published example is Europe/Paris), not UTC
- **Adcash grouping**: one request can group by two fields, so imported rows are per campaign per day and not per zone
- **Campaign splitting**: if you split one external campaign across multiple Capve campaigns (via routing rules), daily stats won't work at the per-campaign level

## Daily campaign status

The hourly cost sync does not read whether a campaign is running. A separate daily cron (`41 5 * * *` UTC) does, for campaigns linked in `traffic_source_campaign_mapping` only.

The network is the source of truth for those campaigns. A status you set in Capve stays until the next successful read, then Capve matches the network. Archived Capve campaigns are never reopened, archived or deleted by this job. If the status cannot be read, or the value is not one Capve knows, that campaign is left as it is. One failed campaign or source does not stop the others.

Nothing is written to Adcash or PropellerAds. The only Adcash POST is the Client API token exchange.

### Adcash

The Advertiser Reporting API returns impressions, clicks, conversions, spending and revenue. It has no campaign status. Status comes from the Client API:

1. Save the long-lived token from Adcash → API Tokens → Client API (not the Reporting API token, and not the 15-minute access token). In **Traffic sources → Spending API**, with Adcash selected, use **Client API token**. Or `PUT /api/sources/{id}/settings` with `status_api_key`. Omit the field to keep a stored token; `null` removes it. The value is encrypted and never returned (`has_status_api_key`).
2. Capve POSTs that token as `{ "api_token" }` to `https://adcash.myadcash.com/client-api/v1/auth/token` and reads `data.access_token` (15 minutes).
3. It GETs `https://adcash.myadcash.com/client-api/v1/campaigns/{id}`.

| Adcash `status` | Capve |
| --- | --- |
| `RUNNING` | active |
| `PAUSED`, `ENDED` (archived on Adcash), `STOPPED`, `REJECTED`, `FINISHED`, `DRAFT`, `PENDING` | paused |
| anything else | unchanged |

Without `status_api_key`, linked Adcash campaigns keep the status set in Capve.

### PropellerAds

The Spending API token is already the advertiser API token. No second credential. Capve GETs `https://ssp-api.propellerads.com/v5/adv/campaigns/{id}`.

| PropellerAds | Capve |
| --- | --- |
| `status` 6 (working), `is_archived` 0 | active |
| 1 draft, 2 moderation, 3 rejected, 7 paused, 8 stopped, or `is_archived` 1 | paused |
| any other status | unchanged |

## Configuration

The Adcash API key must be set per traffic source (via the dashboard or API). It is stored encrypted in `traffic_source_settings.api_key_sealed`.

For production, ensure `AUTH_SECRET` is set as a Worker secret:

```bash
bunx wrangler secret put AUTH_SECRET --env production
```

This secret is used to encrypt/decrypt API keys. If you change it, all stored keys become invalid and must be re-entered.
