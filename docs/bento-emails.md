# Bento setup and copy

The Capve site was configured on November 16, 2026, separately from the Capgo
site. Site ID: `site_3MWRvwE7xj3QSVJVnkVe8Pr2`. The live **Capve billing notices**
flow (`flow_4Gg2B7AL8ARxs1ejpqmZdoWw`) has eight independent event branches,
one immediate transactional email per branch, and a subscriber-status guard on
each trial branch (`visitor.capve_subscription_status != "active"`). Templates
126028–126035 use the copy below. No delayed sequence is used.

The accepted default sender is **Capve <support@capve.app>**. Bento rejects
`noreply@capve.app` during sender validation. The running Worker has all three
Bento secrets and `EMAIL_FROM = "support@capve.app"`. Sender DKIM and bounce
records were added to the capve.app zone; existing Cloudflare mail records were
preserved. End-to-end test-message delivery still needs verification.

Optional setup guidance has its own [getting-started onboarding flows and templates](onboarding.md). These do not replace trial or authentication emails.

## Sender and API

1. Create/select the Capve site. Authenticate `capve.app` DNS in Bento and add `support@capve.app` as an approved author. Set a monitored reply-to address in Bento.
2. Set Worker secrets `BENTO_SITE_UUID`, `BENTO_PUBLISHABLE_KEY`, and `BENTO_SECRET_KEY` with `bunx wrangler secret put NAME --env production`. Do not put them in git. The client uses Basic auth, a server-side User-Agent, and site_uuid on `/api/v1/batch/events` and `/api/v1/batch/emails`.
3. When all three are set, password reset, email verification and operational alert emails use Bento's transactional API. Existing Cloudflare EMAIL remains a fallback for self-hosted installs with no Bento configuration. Auth mail is sent immediately, not through a sequence. Do not create a second verification or reset flow. Authentication emails include per-send directives disabling click rewriting, open tracking, and UTMs.
4. Lifecycle scans run at minutes 2, 17, 32 and 47 of each hour when billing is enabled, in a separate invocation from automation. Each invocation reserves at most 50 D1 queries, including fixed overhead and worst-case per-account event recovery, It processes at most three verified accounts and stops starting another account after 20 seconds. D1 stores the scan cursor and an overlap lease. A complete scan takes approximately `ceil(verified accounts / 3) × 15 minutes`, or longer if the time budget stops a batch early. They only target verified account owners, not team members. This means an unverified signup may not get a trial email until verification. The trial clock still starts at signup.

## Fields

Each event updates these flat subscriber fields:

- `capve_account_id`
- `capve_plan`, `starter` or `pro`
- `capve_trial_ends_at`, ISO timestamp
- `capve_reports_allowed`, boolean snapshot when the event was emitted
- `capve_subscription_status`, Stripe status or `none`
- `capve_click_limit`
- `capve_monthly_clicks`
- `capve_billing_url`

The event details include `event_key`, `period` and `unique.key`. D1 stores delivery acceptance and leases to avoid concurrent sends. Failed deliveries retry when the scan next reaches that account. A timeout after Bento accepts an event can still cause a retry; add a Bento guard against the same event_key where supported. Do not assume purchase-unique-event reporting guarantees exactly-once workflow email delivery.

## Flow rules

Create an independent event-triggered branch per event below, containing one immediate email. Separate flows are also supported. If Bento requires a sequence, make one single-email sequence per flow with zero delay. Do not create a day-7/day-11 delayed sequence from signup. Capve emits reminders at the correct time using the actual trial dates, including courtesy extensions. A cron delayed across multiple milestones emits only the currently relevant notice rather than sending obsolete reminders together.

For trial-related flows, add a condition excluding `capve_subscription_status = active`. The backend also suppresses these notices for active paid subscriptions. The halfway event occurs at 50% of the stored trial interval, ending occurs within the final three days, and expiry occurs after the stored end. Each milestone is accepted once per account/trial-end combination. Ongoing subscription/traffic notices have their own keys. Do not add promotional follow-ups to these service notices. Optional onboarding tips belong in a separate opt-in marketing flow with an unsubscribe link.

The copy below deliberately uses fixed links, so it can be pasted without custom field Liquid syntax. Preview and test against a seed address before enabling each flow. Use a simple HTML/text template and Bento's standard footer. Receipts and card charge timing come from Stripe.

## Trial started

Event: `capve_trial_started`

Subject: Your Capve trial is ready (plus a 15-min migration offer)

```text
Hey — Martin here, founder of Capve.

Your 14-day free trial is live with every feature unlocked (unlimited seats, Ask Capve AI copilot, direct PropellerAds/Adcash/RichAds/TrafficStars controls, and 122 MCP tools).

Fastest way to see Capve in action (takes 2 minutes):
1. Create one campaign at https://capve.app/app
2. Click "Send test click & conversion" on the Tracking tab to verify the funnel immediately

Moving from Binom, Keitaro, BeMob, RedTrack or Voluum? Just reply to this email with what you're using today and I'll help you mirror your first campaign in parallel in 15 minutes.

Founding 25 offer: if you'd like to lock in 50% off for life ($14.50/mo Starter or $39.50/mo Pro, backed by a 30-day money-back guarantee), use code FOUNDING50 at https://capve.app/app/billing.

— Martin
Founder, Capve (support@capve.app)
```

## Trial halfway

Event: `capve_trial_midway`

Subject: Halfway through your Capve trial — need help migrating a campaign?

```text
Hey — Martin here.

You're halfway through your 14-day Capve trial. Have you connected a live offer postback or tried Ask Capve on your campaign stats yet?
https://capve.app/app

If you're moving from Binom, Keitaro, BeMob or Voluum and want help mapping postbacks or traffic source macros, reply directly to this email and I'll set up your first campaign with you.

When you're ready to keep full reporting access, Starter is $29/mo (2M real clicks, bots excluded) and Pro is $79/mo (60M real clicks) — and code FOUNDING50 locks 50% off for life for our first 25 teams:
https://capve.app/app/billing

— Martin
Founder, Capve
```

## Trial ending

Event: `capve_trial_ending`

Subject: 3 days left on your Capve trial

```text
Hey — quick heads up from Martin.

Your Capve trial ends within three days.

If you have not subscribed yet: redirects and conversion recording will keep running, while reports pause until you pick a plan. You can lock in the Founding 25 rate (50% off for life with code FOUNDING50 — $14.50/mo Starter or $39.50/mo Pro, backed by a 30-day money-back guarantee) at:
https://capve.app/app/billing

Already set up a subscription during your trial? You're all set — your plan will continue automatically, and you can review or change it anytime under Manage subscription at https://capve.app/app/billing.

Questions or need a few extra days to finish a parallel test? Just reply to this email.

— Martin
Founder, Capve
```

## Trial ended

Event: `capve_trial_expired`

Subject: Your Capve trial has ended

```text
Your Capve trial has ended. An active subscription is now required to view reports.

Your tracking links still work. Capve continues recording clicks and conversions.

Choose a plan to restore reports. If you also exceeded your monthly allowance, choose a larger plan or wait for the next month's reset:
https://capve.app/app/billing

The Capve team
```

## Traffic allowance exceeded

Event: `capve_traffic_limit_reached`

Subject: Your Capve monthly click allowance has been exceeded

```text
Your account has exceeded its monthly click allowance, so reports are locked.

Your traffic is still running, and Capve continues recording clicks and conversions. There are no automatic overage charges.

Upgrade your plan to restore reports, or wait until the first of next month UTC for your allowance to reset. Reports also require an active trial or subscription.

Review your usage and plan:
https://capve.app/app/billing

The Capve team
```

## Subscription active

Event: `capve_subscription_active`

Subject: Your Capve subscription is active

```text
Your Capve subscription is active. Reports are available within your plan's monthly click allowance.

View your plan or manage your subscription:
https://capve.app/app/billing

Stripe sends your receipt separately. Your campaign tracking continues as usual.

The Capve team
```

## Payment failed

Event: `capve_payment_failed`

Subject: Update your payment method for Capve

```text
Your Capve subscription needs a payment update.

Open Billing, then choose Manage subscription to update your payment method:
https://capve.app/app/billing

Reports require an active trial or subscription and available click allowance. Your traffic keeps running while you resolve payment.

The Capve team
```

## Subscription canceled

Event: `capve_subscription_canceled`

Subject: Your Capve subscription has ended

```text
Your Capve subscription has ended. An active trial or subscription is required to view reports.

Your tracking links still redirect traffic, and Capve keeps recording clicks and conversions.

You can subscribe again here:
https://capve.app/app/billing

The Capve team
```

## Seed checks before enabling

Use a verified test account and a Bento test mailbox. Confirm the trial-start event arrives after verification, then move that test account's dates to each milestone. Confirm there is one email for each current milestone, none on the next cron, and no outdated trial mail once the paid subscription is active. Test a three-year trial and confirm day 7 does not trigger its halfway email. Test exceeded usage and payment failure separately. Keep all flows immediate so a later trial extension cannot leave queued expiry mail behind.

References: [Bento authentication](https://bentonow.com/docs/authentication), [events](https://bentonow.com/docs/events_api), [emails](https://bentonow.com/docs/emails_api).
