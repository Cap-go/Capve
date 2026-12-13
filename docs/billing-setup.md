# Hosted billing setup

Billing is opt-in with `BILLING_ENABLED = "true"`. Self-hosted installs leave it unset and keep unrestricted reports. The landing page advertises hosted plans at capve.app. Configuration changes take effect through the deployment workflow; billing activation remains a separate step.

## Production activation — November 16, 2026

Hosted billing is enabled in the running `velo` Worker. The replacement webhook
`we_1UYnLwPth1byRSsbKJut6qQf` is enabled; the superseded endpoint remains disabled.
The existing four standard-duration rollout trials were reset using
`scripts/reset-rollout-trials.sql` to November 16–30, 2026 (20:49:55 UTC).
Medialab's courtesy trial still ends October 25, 2029; newer signup-based trials
were not changed. Do not rerun the corrective SQL on subsequent deployments.

The Capve Bento site now exists, with runtime credentials installed as encrypted
Worker secrets and eight immediate billing-notice branches. Production sends
from `support@capve.app`: Bento rejected `noreply@capve.app` during sender
validation. See `docs/bento-emails.md` for the flow and sender details.

Automatic tax remains disabled pending confirmation of actual tax registrations.
The historical staging notes below describe the earlier setup, not the current
billing activation state. Keep the production variables in `wrangler.toml` in
sync so a future deployment cannot turn billing off or restore the rejected sender.

## Admin setup status

Open `/app/admin` as a verified platform admin to see the running Worker's Stripe connection, account and mode, billing/tax switches, credential presence, plan Prices, portal policies, webhook endpoint, account requirements, and tax registrations. Refresh runs read-only Stripe checks. Failed checks remain “Not verified”; the view never returns secrets or enables billing. Webhook settings do not prove that the signing secret matches: verify a signed delivery in Stripe Workbench.

The same admin authorization applies to `GET /api/admin/stripe` and MCP `get_stripe_setup_status`. Customer subscriptions are managed separately at `/app/billing`. Old billing links redirect there.

## Plans

| Plan | USD/month | Click allowance per UTC calendar month |
| --- | --- | --- |
| Test | $29 | 250,000 |
| Starter | $79 | 3,000,000 |
| Pro | $149.50 | 15,000,000 |

Every feature is included on every plan. Flagged bot clicks (`is_bot = 1`) are excluded from the monthly click allowance (`migrations/0046_billing_exclude_bots.sql`), while still visible in reports and click logs for zone blocking. LP clicks, postbacks, and conversions are free. The allowance resets on the first of each month UTC, independently of the Stripe invoice date. There are no overage charges or traffic interruptions. Checkout is monthly only.

### Stripe prices in `wrangler.toml` and what to change before checkout

Checkout uses env var Price IDs (`STRIPE_PRICE_*`), not inline `price_data`. Checkout refuses every id that does not match Test $29, Starter $79, or Pro $149.50 — and also refuses the legacy $29/$79 Price ids that remain webhook-mapped to Starter/Pro for existing subscribers. Create **new** Stripe Prices for Test and Starter rather than reusing those legacy ids.

| Env var | Current id | Action |
| --- | --- | --- |
| `STRIPE_PRICE_TEST` | not set | Create a **new** licensed USD 29.00/month Price and set this var. Do not reuse `price_1UlSbgPth1byRSsbuyKd1V3E`. |
| `STRIPE_PRICE_STARTER` | `price_1UlSbgPth1byRSsbuyKd1V3E` (USD 29.00/month, blocked) | Replace with a **new** licensed USD 79.00/month Price. Do not reuse `price_1UlSbiPth1byRSsblnLlteth`. |
| `STRIPE_PRICE_PRO` | `price_1UUFcCPth1byRSsbOwrw6lvS` (USD 149.50/month) | Already the correct Pro amount. Leave as-is (or keep pointing at this id). |
| `STRIPE_PRICE_STARTER_ANNUAL` | `price_1UlSbhPth1byRSsbRTeL48dw` | Leave in place. Checkout does not offer annual billing. Webhooks map it to Starter. |
| `STRIPE_PRICE_PRO_ANNUAL` | `price_1UlSbjPth1byRSsbFkWSVtLg` | Leave in place. Checkout does not offer annual billing. Webhooks map it to Pro. |
| `STRIPE_PRICE_STARTER_LEGACY` | `price_1UUFc0Pth1byRSsbw73wF7yf` (USD 74.50/month) | Leave in place. Webhooks map it to Starter. |
| `STRIPE_PRICE_PRO_LEGACY` | `price_1UUFcCPth1byRSsbOwrw6lvS` (USD 149.50/month) | Leave in place. Webhooks map it to Pro. |
| `STRIPE_PORTAL_CONFIGURATION` | `bpc_1UUFeHPth1byRSsb0svtijZb` | Update the portal so plan changes offer Test ($29), Starter ($79), and Pro ($149.50). |

Until `STRIPE_PRICE_TEST` is a new USD 29 Price and `STRIPE_PRICE_STARTER` is a new USD 79 Price, in-app checkout stays unavailable (`checkoutReady` false). Pro already points at the USD 149.50 Price. Subscribers on the legacy USD 29, USD 79, annual, or USD 74.50 prices keep their **current plan mapping** (Starter/Pro) and receive the **new click allowances** for those plans. They keep paying the price already on their subscription until it is moved in Stripe. No Cloudflare Worker secrets need changing for this catalog update — only `wrangler.toml` Price vars (and the Stripe Dashboard portal configuration) after the new Prices exist. The Founding 25 coupon `lrLWsHq5` and code `FOUNDING50` (`promo_1UlSbmPth1byRSsbep8uctYs`) stay available at Checkout once the new monthly prices are wired. Webhooks for an unknown price still set `unrecognized_price` and do not grant access.

New accounts get 14 days from registration. Existing accounts get 14 days from migration. Choosing Test, Starter or Pro at signup starts the trial on that plan's allowance. A trial does not require a card. Checkout during a trial preserves the remaining trial in Stripe. Stripe requires at least 48 hours for Checkout subscription trials, so checking out in the last two days grants up to 48 extra hours. Stripe trialing access uses the confirmed trial end. D1 courtesy trials longer than Stripe's 730-day maximum stay in D1; those users can subscribe closer to expiry.

After trial expiry, an active or trialing Stripe subscription with an unexpired period restores reports. Past-due, unpaid, canceled, unknown-price and expired subscriptions do not grant access after the courtesy trial. Cancel-at-period-end keeps access until that paid period ends. Above the allowance, reports lock even for subscribers until upgrade or the next month's reset. Redirects, LP clicks, postbacks, the conversion API, and campaign editing continue. Reports, raw logs and CSV exports return HTTP 402, including through MCP. Raw-click retention does not reduce the durable usage ledger.

## Stripe, before enabling billing

Live resources are already created in the **Capve US account**, owned by **CodepushGo, LLC** (`acct_1UUFFLPth1byRSsb`). Created October 25, 2026 and rechecked November 6, 2026. Do not duplicate them:

| Resource | ID |
| --- | --- |
| Starter Product / monthly USD 74.50 Price | `capve_starter` / `price_1UUFc0Pth1byRSsbw73wF7yf` |
| Pro Product / monthly USD 149.50 Price | `capve_pro` / `price_1UUFcCPth1byRSsbOwrw6lvS` |
| Capve portal configuration | `bpc_1UUFeHPth1byRSsb0svtijZb` |
| Webhook endpoint (disabled pending launch) | `we_1UYnLwPth1byRSsbKJut6qQf` |

Production Price IDs and portal configuration are committed in `wrangler.toml`. **Billing and automatic tax remain explicitly disabled.** Self-hosters supply their own account's resources. Local development and CI must use mocks or separate sandbox resources; never use these live IDs with sandbox keys.

The API key was provided through private secret delivery and verified against this exact US account. Both subscription Products now have `statement_descriptor = CAPVE`. Prices remain USD 74.50 and USD 149.50 per month.

### Runtime secrets deployed, billing disabled

On November 6, the current application was built from `main` commit `3fcdf24` and uploaded as **unpublished Worker version `ed3f424b-3179-480f-9ad4-241b5840ad56`**, using `wrangler versions upload --env production --secrets-file <private-file>`. This uploads a version without assigning production traffic.

Version inspection confirms encrypted `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` bindings, with the existing `AUTH_SECRET` preserved. Both `BILLING_ENABLED` and `STRIPE_AUTOMATIC_TAX` are `false`. The initial upload did not change production traffic. After PR #50 merged on November 6, 2026, the deployment workflow deployed Worker version `95861b38-a306-4dae-a84c-787d459aeaa5` at 100% with all three secret bindings. Live health returned HTTP 200 and an invalid webhook signature returned HTTP 400. Consult `/app/admin` for the running configuration after later deployments.

The old webhook's signing secret could not be retrieved from Stripe. A replacement endpoint, `we_1UYnLwPth1byRSsbKJut6qQf`, was created and disabled, and its newly generated signing secret was passed directly into encrypted Worker storage without printing it or committing a secret file. The old endpoint, `we_1UUFfqPth1byRSsblazybdxg`, remains disabled and is marked as superseded. Do not enable the old endpoint: its signing secret does not match the staged version.

The replacement uses `https://capve.app/api/billing/webhook`, API version `2026-09-30.endive`, and the same subscription, Checkout and invoice events supported by the handler. Its metadata records the staged Worker version. No Customers, subscriptions, payments or tax registrations were created during this setup.

### Activation by Martin

1. Review the account-wide Dashboard settings below, payment recovery emails, failed-payment retries and operational notifications. Stripe's account record reports charges and payouts enabled, but still lists outstanding Atlas fields. Those fields were not invented or filled in.
2. Complete sandbox Checkout, webhook, portal, failure/recovery and tax validation. Mocked tests do not prove live payment processing or tax collection. Configure Bento's existing trial/report-access flows. Stripe operators handle refunds, disputes and fraud signals; Capve does not automatically change subscriptions or send separate risk-event alerts for them.
3. Confirm the deployment workflow applied the D1 migrations required by the current application. Confirm Medialab's exact stored trial dates. Follow the existing-account correction below immediately before billing activation if the migration and activation dates differ.
4. The runtime secrets are already deployed. Preserve all three secret bindings on subsequent deployments and verify the running configuration in `/app/admin`. Do not promote the old staged version over a newer application release.
5. After deployment, confirm an invalid webhook signature returns HTTP 400, then enable **only** `we_1UYnLwPth1byRSsbKJut6qQf` and verify a real signed delivery in Stripe Workbench. A Checkout redirect alone does not grant access.
6. Set `BILLING_ENABLED = "true"` only in a later reviewed activation deployment after the above checks pass. Keep automatic tax separately disabled until the tax prerequisites below are met. Keep CI/deploy credentials at Cap-go org level and all runtime secrets out of git.

The Capve portal allows billing address/name/email/tax-ID updates, payment method changes, invoice history/downloads, and switching only between Capve's two prices. Upgrades are prorated and invoiced immediately; downgrades and cancellations take effect at period end. Plan changes during a trial preserve the trial. Subscription Billing generates invoices automatically; do not create a second invoice for a subscription charge.

Checkout collects a billing address and business tax ID, saves the Customer's address/name, uses flexible subscription billing and preserves the existing remaining trial. The signed webhook retrieves current subscription state before updating access. A paid invoice, Checkout completion, or success redirect alone cannot unlock reporting. Invoice/Checkout reconciliation does not advance the subscription-event timestamp, so those independent event streams cannot suppress later subscription updates. Migration 0028 adds a separate reconciliation revision: every successful webhook update increments it, and handlers retry if another handler has changed the revision since they read the account. This also prevents invoice/Checkout snapshots from overwriting one another. Apply the migration before deploying the updated handler.

### Legal links and merchant identity

The live Capve portal links to `https://capve.app/privacy` and `https://capve.app/terms`. The website's shared footer also links to `/imprint`; all three pages reuse the company details in `src/pages/Legal.tsx`.

Stripe's account record identifies **CodepushGo, LLC**, a US LLC, at 131 Continental Dr, Suite 305, Newark, DE 19713, United States. The confirmed public support contact is `support@capgo.app`, telephone `+17759865200`. The website's Privacy Policy, Terms and imprint use these details; the earlier Digital Shift OÜ details were incorrect. No registration or tax identification number is published because Stripe did not return one.

The account business profile already names Capve and links to `https://capve.app/`. The account-level statement descriptor and card prefix are still `CAPGO`, and the account support URL is empty. Both Products now specify `CAPVE` for subscription statements, but this does not change the account prefix. An authenticated update with the merchant's own API key was rejected by Stripe: the Account update endpoint only supports connected accounts, not the merchant's own account. Set the account descriptor/prefix to `CAPVE` and support URL to `https://capve.app/imprint` in the authenticated Dashboard before activation. Account-level Checkout policy URLs also require Dashboard review; the dedicated portal policy links are configured and verified separately.

Stripe currently reports charges/payouts enabled, but its requirements list contains outstanding Atlas formation fields. Do not treat those as completed verification: review them in Stripe's Dashboard. Do not invent officers, share counts, formation elections or terms acceptance values. Billing and automatic tax remain disabled; no account legal identity, tax origin, bank details or formation data were changed by this update. Runtime secrets are encrypted Worker bindings and are never returned by the admin status API.

### Tax activation

Stripe Tax Settings already have an active head-office configuration and account default tax code. No tax registrations were recorded when inspected. The existing account-wide settings were preserved. Both new Prices have unspecified tax behavior and the Products inherit the existing account tax category; confirm that classification and tax-inclusive/exclusive treatment before collecting tax. Creating these resources does not establish tax compliance.

Keep `STRIPE_AUTOMATIC_TAX = "false"` until the merchant confirms its actual registrations, product category and advertised price tax treatment. Recording a registration in Stripe does not register the business with a tax authority. Once confirmed, add the appropriate existing registrations, validate a sandbox tax calculation and its `taxability_reason`, then enable automatic tax in a separate reviewed deployment. No registration was invented or added by this setup.

## Existing-account activation and delayed rollout

Prepare Stripe and Bento before applying the billing migrations, then enable billing in the same launch window so existing owners receive their full 14 days. New accounts keep their signup-based trial dates.

Migration 0024 captures the pre-billing account IDs in `billing_rollout_accounts`. If deployment happens before setup is ready, keep billing disabled and run the one-time corrective migration `scripts/reset-rollout-trials.sql` immediately before first activation. Do this for any delay that would shorten existing owners' usable trial, and always if the original 14-day window has expired.

First review the exact affected accounts:

```sql
SELECT u.id, u.email, b.trial_started_at, b.trial_ends_at
FROM account_billing b JOIN users u ON u.id = b.account_id
JOIN billing_rollout_accounts r ON r.account_id = b.account_id
WHERE b.stripe_subscription_id IS NULL
  AND b.trial_ends_at - b.trial_started_at = 14 * 86400000;
```

After reviewing that cohort, Martin applies the correction using:

```sh
bunx wrangler d1 execute velo-db --remote --env production --file scripts/reset-rollout-trials.sql
```

The SQL returns the affected IDs and new dates. Verify those dates, then enable billing immediately. It resets only unsubscribed accounts in the frozen cohort that still have the standard 14-day duration. Medialab's three-year trial and other custom-duration overrides are preserved; accounts registered after migration are excluded. This is a one-time launch operation: running it again restarts eligible trials again, so do not add it to routine deployment. If an earlier version of migration 0024 was already applied without the cohort table, reconstruct the cohort from the original deployment's account snapshot and review its IDs before running this correction; do not infer membership from display names.

## Medialab's three-year trial

Medialab's confirmed account is `usr_f26ae7acc0337df4`, owned by `team.mediapath@gmail.com`.

Migration `0025_medialab_trial.sql` sets its trial start to the migration time and its end to three calendar years later. Both ID and email must match. It does not change other accounts or the plan's click allowance. The migration runs once through the normal deployment workflow. No production D1 account has been modified by this setup.

After deployment, verify the stored trial end for this account before enabling billing.

Medialab is the beta customer and must be **unlimited**. Migration `0034_unlimited_accounts.sql` adds `account_billing.unlimited` and sets it to 1 for this account (ID and email must both match). Unlimited accounts never lock reports for the click allowance or trial expiry, and receive no trial or traffic-limit emails. `/app/billing` shows "Your unlimited plan". On November 27, 2026 Medialab hit 1,096,895 clicks against Starter's 1,000,000 because only the trial had been extended; its stored plan was switched to `pro` as an immediate stopgap before this migration. To comp another account, add a reviewed migration that sets `unlimited = 1` for its exact ID and email.

For any later, explicitly authorized extension, `scripts/extend-trial.mjs` accepts an exact reviewed account ID. It defaults to local D1; `--remote` explicitly targets production. It exits nonzero if the account does not exist. Running it again grants a fresh three years, so it is not part of routine deployment.

This date override survives deployments. Reminder scheduling uses the stored interval, so Medialab's midpoint is around 18 months, not day 7. Extending a trial changes its event keys and suppresses old expiry schedules because Bento flows below have no delayed steps.

## Verification checklist

- Use Stripe test mode and a test account. Verify Starter and Pro signup, email verification, Checkout, webhook confirmation, portal upgrades, cancellation at period end, failed payment and recovery.
- Send an invalid webhook signature and confirm HTTP 400. Replay an older event and verify current subscription state wins. A success redirect alone must not unlock reports.
- Set trial expiry in the test DB. Confirm charts, logs, CSV and MCP report calls return 402 while `/r`, `/c`, `/lp`, `/click`, and convert continue recording.
- Cross the allowance, upgrade, and verify reports unlock after webhook confirmation. Verify next UTC month's allowance resets without restarting an expired trial.
- Confirm selected team accounts use the owner's subscription and allowance. Only a verified owner session can open Checkout or the portal; team members, API tokens and support impersonation cannot.
- Confirm Bento receives each event and sends the configured email, including recovery after an API failure. Trial email cron runs every 15 minutes in separate invocations, reserves a 50-query D1 budget including lease, page, cursor, event delivery and failure recovery writes, and persists its cursor. It reads pages of up to 50 owners but processes at most three per invocation under the conservative per-account reservation. Delivery timing depends on the full scan duration.
