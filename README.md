# Capve

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Cap-go/Capve)

Affiliate and campaign tracking with built-in AI and direct ad-network control. Use the hosted version at [capve.app](https://capve.app) with a 14-day free trial, no card needed, then Test at $29/month (250K clicks), Starter at $79/month (3M clicks) or Pro at $149.50/month (15M clicks); see [pricing](https://capve.app/pricing). Capve is also open source (AGPL-3.0) so you can inspect the code or self-host anytime.

**Repo:** https://github.com/Cap-go/Capve · **Requirements:** [REQUIREMENTS.md](./REQUIREMENTS.md) · **Agents:** [AGENTS.md](./AGENTS.md)

Capve lets you run affiliate programs on infrastructure you control: unique tracking links, click-through cookies, and server-side conversion attribution.

Capve is also an **MCP server**: connect Claude, ChatGPT, Cursor, VS Code, Claude Code, Codex, Gemini CLI, Grok or any MCP client (one-click install where supported) and manage campaigns, paths, offers, reports and team by chat. See [MCP](#mcp).

## Stack

- **Frontend**: React + Vite + Tailwind (homepage + dashboard)
- **Backend**: Cloudflare Worker (Hono)
- **Database & click storage**: Cloudflare D1 (transactional/conversions + `converted_clicks`) + Workers Analytics Engine (hot 90d clicks) + R2 (lossless >90d rollups & raw archive) — see [click storage](docs/click-storage.md)
- **Auth**: email/password sessions for `/app` and dashboard APIs
- **Deploy**: One Worker + static assets (`wrangler.toml`)

## Routes

| Path | Access |
| --- | --- |
| `/` | Public — marketing site (also `/pricing`, `/features/*`, `/solutions/*`, `/compare/*`, `/migrate/*`, `/security`), prerendered at build time |
| `/app` | Sign in required (`/register` to create an account) |
| `/r/:code` | Public — affiliate redirect |
| `/api/v1/convert` | Public — conversion API (`X-Program-Secret`) |
| `/api/v1/snippet` | Public — browser attribution snippet |
| `/api/programs/*` | Signed-in users (session cookie or API token) |
| `/mcp` | MCP server (OAuth or personal API token) |

Each program stores a **destination URL**. Tracking links redirect there and append `velo_ref=<code>` for merchant-site attribution.

## MCP

**OAuth:** Add `https://capve.app/mcp` to your MCP client, choose OAuth, sign in and approve the app. No API token is needed. Manage connected apps in **API & MCP**. OAuth connections cover your personal account and expire after 30 days; team accounts and platform administration are excluded. See [OAuth setup and security](docs/mcp-oauth.md).

**Connect your AI client:** the dashboard's **AI / MCP** page (`/app/mcp`) has a card for each main AI client with its logo, 2 to 4 numbered steps, copy buttons for the URL and config, and a one-click install link where the client supports one. All of them sign in with OAuth, so the links carry only the server URL.

| Client | One-click install | Setup |
| --- | --- | --- |
| Claude (claude.ai, Desktop, mobile) | [Add to Claude](https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=Capve&connectorUrl=https%3A%2F%2Fcapve.app%2Fmcp) | Custom connector |
| Claude Code | | `claude mcp add --transport http capve https://capve.app/mcp`, then `/mcp` to sign in |
| ChatGPT | | Developer mode, Create app, paste the URL, choose OAuth |
| Cursor | [Add to Cursor](https://cursor.com/install-mcp?name=capve&config=eyJ1cmwiOiJodHRwczovL2NhcHZlLmFwcC9tY3AifQ%3D%3D) | `~/.cursor/mcp.json` |
| VS Code and GitHub Copilot | [Add to VS Code](https://vscode.dev/redirect?url=vscode%3Amcp%2Finstall%3F%257B%2522name%2522%253A%2522capve%2522%252C%2522type%2522%253A%2522http%2522%252C%2522url%2522%253A%2522https%253A%252F%252Fcapve.app%252Fmcp%2522%257D) | `code --add-mcp` |
| Windsurf | | `serverUrl` in `mcp_config.json` |
| Gemini CLI | | `gemini mcp add --transport http capve https://capve.app/mcp` |
| Codex | | `codex mcp add capve --url https://capve.app/mcp`, then `codex mcp login capve` |
| Zed | | `context_servers` in `settings.json` |
| LM Studio | `lmstudio://` link in the dashboard | `mcp.json` |
| Grok | | grok.com/connectors, New Connector, Custom |

Self-hosted installs get the same cards with their own URL. Link builders live in `src/lib/mcp-clients.ts`.

**Manual token setup:**

1. Sign in, open **AI / MCP** in the dashboard and create a token (`capve_…`, shown once).
2. Add the server to your client:

```bash
claude mcp add --transport http capve \
  https://capve.app/mcp \
  --header "Authorization: Bearer capve_YOUR_TOKEN"
```

Cursor / VS Code / Windsurf (`mcp.json`):

```json
{ "mcpServers": { "capve": { "url": "https://capve.app/mcp", "headers": { "Authorization": "Bearer capve_YOUR_TOKEN" } } } }
```

124 tools cover campaigns (including creatives and 1-click funnel testing), affiliates, paths and rotation, routing rules, anti-fraud blocklists, postbacks, traffic sources (templates, tokens, cost sync, mapping suggestions, opt-in platform management), networks, brands, offers (including brand deals), landers, groups, cost updates, reports (incl. drilldown), triggers, zone blacklist rules and alerts, settings, tracking domains, notes, team, notifications, getting-started progress, and activity. Each tool replays the matching `/api` route with the token, so validation and team roles are identical to the dashboard. Full docs: `/docs/mcp`. Code: `worker/mcp/`.

Tokens act as the user who created them, can be revoked from the dashboard, and cannot create more tokens. Only a SHA-256 hash is stored.

See [MCP testing](docs/mcp-testing.md) for Inspector, Manufact, Cloudflare, MCPJam and OpenAI checks. The OpenAI Responses API can supply a bearer token; interactive MCP clients can use the OAuth flow above.

## Quick install

1. Click **Deploy to Cloudflare** above (or use the [deploy button docs](https://developers.cloudflare.com/workers/platform/deploy-buttons/)).
2. Set `APP_URL` to your hostname in Worker vars / `wrangler.toml`.
3. Set `CF_ACCOUNT_ID` to your Cloudflare account ID in Worker vars, and set `CF_ANALYTICS_API_TOKEN` as a Worker secret (`bunx wrangler secret put CF_ANALYTICS_API_TOKEN`) using an API token with **Account → Account Analytics → Read** permission (see [Production Configuration](docs/click-storage.md#production-configuration-capveapp--self-hosted)).
4. Open `/app` — create a program (save the **convert secret** shown once), add affiliates, visit the new tracking link once, and run a recent report to confirm WAE read credentials and metrics work before sending live traffic.

**Auth:** The dashboard uses email/password sessions (`/register`, `/login`). In production, set `AUTH_SECRET` (random, at least 32 characters) as a Worker secret — never in `wrangler.toml`: `bunx wrangler secret put AUTH_SECRET --env production`. The Worker refuses to sign sessions without it. Configure the `EMAIL` send binding in `wrangler.toml` for password-reset and email-verification emails (team invites and platform admin need a verified email). Login, register and password reset are rate limited by the `ratelimits` bindings in `wrangler.toml`; "Sign out everywhere" (Settings) and a password reset revoke all sessions.

**Platform admin:** Accounts whose email is listed in `PLATFORM_ADMIN_EMAILS` become platform admins once their email is verified (verification link or password reset), so register and verify those accounts immediately after deploying.

**Host gating:** the Worker serves the full app only on `APP_URL`'s host, `capve.app`, `localhost` and `*.workers.dev`. Set `APP_URL` to your own hostname when you use a custom domain, otherwise requests on it get 404.

**Custom tracking domains:** add the hostname in Dashboard → Settings → Tracking domains (or `POST /api/tracking-domains`). With automatic setup (Cloudflare for SaaS, see [tracking domains](docs/tracking-domains.md)), Capve registers it with Cloudflare, shows the one CNAME record to add, and HTTPS is issued once the record is live. Without it, attach the hostname to the Worker in Cloudflare yourself: Workers & Pages → the Capve Worker → Settings → Domains & Routes → Add → Custom Domain (`track.example.com`). Do not commit customer hostnames to `wrangler.toml`. A tracking domain only serves `/r`, `/c`, `/lp` and `/click`; campaigns that pick it show their links on it.

**Report timezone:** Settings → Report timezone (IANA, default UTC). D1 has no timezone support, so date buckets use the UTC offset at the start of the report range; a range crossing a DST change is off by one hour after the switch. `from`/`to` given as `YYYY-MM-DD` are exact calendar days in that timezone.

**Automation:** per-campaign zone blacklist rules (≥ N clicks and 0 conversions / 0 of an event such as `ftd` in the last H hours → blacklist the `sub1` zone; export as TXT/CSV to paste into Adcash) and ROI/spend alerts by email (`EMAIL` binding) or webhook. A cron trigger (`*/15 * * * *`, `worker/cron/`) evaluates them.

**Adding a cost API provider:** spend import is on every traffic source, not only template presets. Add one object in `worker/cron/cost-providers.ts` and register it on `COST_PROVIDERS`. It needs `id`, `name`, `key_label`, `key_help`, `docs_url`, and `fetchSpend` (UTC `YYYY-MM-DD` rows, `spend_cents` in the account currency, no FX). The Spending API dropdown, key label, help text, and docs link are rendered from that list, so the UI has no per-network branch. The hourly cost cron and `POST /api/sources/:id/sync-cost` pick it up from the same registry. Optionally set `cost_api` on a template in `worker/lib/source-templates.ts` to pre-select it. Adcash and PropellerAds are registered. Adcash is Advertiser Reporting API v2: POST `https://adcash.myadcash.com/api/v2/auth/token` with the Reporting API token, then GET `https://adcash.myadcash.com/api/v2/advertisers/reports` with the Bearer access token, `group_by=date,campaign`, and spend from `spending` (account currency). PropellerAds is paginated `GET https://ssp-api.propellerads.com/v5/adv/statistics` with `Authorization: Bearer`, `group_by[]` `date_time` + `campaign_id`, `tz: "+0000"`, and spend from `spent` only (USD cents, rounded once per campaign-day). Linked campaign ids are sent as `campaign_id[]`; a source with no link still pulls the account so that spend can be spread onto clicks. More than 50 pages aborts the import and leaves stored rows unchanged. Non-numeric linked ids are not requested and do not clear existing rows. Do not log the token or response bodies.

**Important:** Do not put Cloudflare Access in front of this Worker. It intercepts `/api/auth/*` and breaks login. If an old Access app exists, run `bun run remove-access`. Also, `/r/*`, `/api/v1/convert`, `/api/v1/snippet`, and `/api/health` must stay public.

**Campaign status:** A daily cron (`41 5 * * *`, separate from the hourly cost sync) reads each linked Adcash and PropellerAds campaign and sets the Capve campaign to active or paused to match. PropellerAds uses the Spending API token (`GET /v5/adv/campaigns/{id}`). Adcash's Reporting API does not return status; save the long-lived Client API token as `status_api_key` on the traffic source (Traffic sources → Spending API, or `PUT /api/sources/:id/settings`). Capve exchanges it for a 15-minute access token and `GET`s `/client-api/v1/campaigns/{id}`. Campaigns with no network campaign id are left alone. A manual status change stands until the next successful read. The sync never pauses, resumes or edits anything on the networks, and it never archives a Capve campaign. See [Adcash cost import](docs/adcash-cost-import.md).

**Data retention & >90-day archive:** A daily cron (`17 3 * * *`, see `[triggers]` in `wrangler.toml`) prunes the outgoing postback delivery log after 30 days. Raw click analytics run on Workers Analytics Engine (90-day hot window) and are archived continuously to R2 (`CLICKS_ARCHIVE`, daily rollups + gzipped raw NDJSON) every 10 minutes — preserving 100% of historical reports, logs, and CSV exports with zero data loss while keeping D1 compact (`converted_clicks` only); see [click storage](docs/click-storage.md).

**Outgoing postbacks** run after the response (`waitUntil`) with a 5 s timeout; non-2xx or network errors are retried once. Every attempt is logged (`GET /api/postbacks/:id/deliveries`, "Last deliveries" in the dashboard, MCP `list_postback_deliveries`).

**CSV exports** (`/api/reports/clicks.csv`, `/api/reports/conversions.csv`) are streamed and capped at 100,000 rows (newest first); narrow `from`/`to` for more.

## Local development

```bash
bun install
bun run db:migrate:local
bun run dev
```

Open http://localhost:5173 — register at `/register`, then open `/app`.

## Tests

```bash
bun run test
bun run typecheck
bun run build
```

Integration tests cover program → affiliate → click → convert → stats, redirect security, CORS, and session auth.

## capve.app (demo install)

https://capve.app is this project’s public homepage and demo deployment on the Digital Shift Cloudflare account. Other users deploy their own copies via the button above.

| Resource | Value |
| --- | --- |
| Worker | `velo` |
| D1 | `velo-db` — `eb916c67-6e45-4798-a6d9-c0e47f99cb8d` |
| Account | `9ee3d7479a3c359681e3fab2c8cb22c0` |

CI deploys on merge to `main` (after tests pass). Build uses `CLOUDFLARE_ENV=production` so custom domains stay in `dist/velo/wrangler.json`.

Manual deploy (if upgrading an install from a pre-`0050` release, deploy the Phase 2a `0050` release first so the WAE/R2-only Worker is serving all traffic before applying `0051`; always chain `verify-r2-archives.mjs` with `&&` and set both `D1_DATABASE_ID` and `R2_BUCKET` for self-hosted installs):

```bash
bun run build && \
CLOUDFLARE_ACCOUNT_ID=<account_id> CLOUDFLARE_API_TOKEN=<api_token> bun run scripts/verify-r2-archives.mjs && \
bunx wrangler d1 migrations apply velo-db --remote --env production && \
bun run deploy
```

## Merchant flow

1. Register at `/register`, then open `/app`
2. Create a program with a destination URL
3. Add an affiliate and copy the `https://your-domain/r/{code}` link
4. Share the link — clicks are tracked and a first-party cookie is set
5. On conversion, POST from your **server** to `/api/v1/convert` with `X-Program-Secret` and `{ order_id, amount, affiliate_code }`

```bash
curl -X POST https://your-domain/api/v1/convert \
  -H "Content-Type: application/json" \
  -H "X-Program-Secret: sk_..." \
  -d '{"order_id":"order_123","amount":49,"affiliate_code":"abc123"}'
```

The browser snippet at `/api/v1/snippet` stores `velo_ref` from the query string into `localStorage`.

## License

Capve is licensed under the [GNU Affero General Public License v3.0](LICENSE) (AGPL-3.0), the same license as [Capgo](https://github.com/Cap-go/capgo). Source: [github.com/Cap-go/Capve](https://github.com/Cap-go/Capve).

## Hosted billing and email

Hosted plans, trials, Stripe setup and reporting limits are documented in [billing setup](docs/billing-setup.md). Billing is disabled unless `BILLING_ENABLED=true`. Self-hosted installations keep unrestricted reports.

Copy-ready Bento flow instructions and emails are in [Bento emails](docs/bento-emails.md). Production activation requires the Stripe account configuration, Worker secrets, reviewed Medialab account ID and Martin's deployment.

### Getting started

New accounts land on `/app/getting-started` for a live campaign → click → conversion checklist. Optional Bento setup tips use separate consent and the `ONBOARDING_EMAILS_ENABLED` flag. See [onboarding setup and email templates](docs/onboarding.md).
