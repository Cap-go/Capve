import { onboardingEmails } from "./onboarding-emails";
import { billingEmails, BILLING_EMAIL_MIN_QUERIES, BILLING_EMAIL_QUERY_BUDGET } from "./billing-emails";
import {
  STRIPE_CUSTOMER_SYNC_BATCH_SIZE,
  STRIPE_CUSTOMER_SYNC_QUERY_BUDGET,
  syncMissingStripeCustomers,
} from "../lib/stripe-customer";
import { purgeOAuth } from "../lib/oauth";
import type { Env } from "../types";
import { runRetention } from "../lib/retention";
import { automationJob } from "./alerts";
import { pausedTrafficAlertsJob } from "./paused-alerts";
import { runCostWork, syncAllSourceCosts } from "./cost-sync";
import { STATUS_SYNC_CRON, syncCampaignStatuses } from "./status-sync";
import { retryHostnameCleanup } from "../lib/tracking-domain-cleanup";
import { CLICK_ARCHIVE_CRON, runClickArchiveCron } from "./archive-clicks";
import { syncWaeBillingUsage } from "../lib/click-archive";
import { isWaeReadReady } from "../lib/wae-clicks";

/** One unit of scheduled work. */
export type ScheduledJob = {
  name: string;
  run: (env: Env, controller: ScheduledController) => Promise<unknown>;
};

/**
 * Scheduled jobs, keyed by cron expression. Keys must match `[triggers] crons` in
 * wrangler.toml (top level and env.production). To add a job: create
 * worker/cron/<job>.ts exporting a ScheduledJob and list it under its cron below.
 * `runScheduled` is the Worker's single `scheduled` handler.
 */
/**
 * Shares the 50-query Workers Free D1 budget between Stripe customer backfill and billing emails
 * sequentially so both jobs together never exceed BILLING_EMAIL_QUERY_BUDGET.
 */
export async function runBillingCron(env: Env, now = Date.now()): Promise<void> {
  let queriesUsed = 0;
  try {
    const sync = await syncMissingStripeCustomers(
      env,
      STRIPE_CUSTOMER_SYNC_BATCH_SIZE,
      STRIPE_CUSTOMER_SYNC_QUERY_BUDGET,
    );
    queriesUsed = sync.queriesUsed;
  } catch (err) {
    console.error("[cron] stripe-customers failed", err);
    queriesUsed = STRIPE_CUSTOMER_SYNC_QUERY_BUDGET;
  }
  if (isWaeReadReady(env)) {
    const waeBudget = Math.max(0, Math.min(15, BILLING_EMAIL_QUERY_BUDGET - queriesUsed - BILLING_EMAIL_MIN_QUERIES));
    if (waeBudget > 0) {
      try {
        const wae = await syncWaeBillingUsage(env, now, { maxQueries: waeBudget });
        queriesUsed += wae.queriesUsed;
      } catch (err) {
        console.error("[cron] wae-billing-usage failed", err);
        queriesUsed += waeBudget;
      }
    }
  }
  await billingEmails(env, now, Math.max(0, BILLING_EMAIL_QUERY_BUDGET - queriesUsed));
}

export const CRON_JOBS: Record<string, ScheduledJob[]> = {
  "* * * * *": [{ name: "cost-work-recovery", run: runCostWork }],
  // Every 15 minutes: automation rules (zone blacklist, ROI/spend alerts)
  // and one-per-day alerts for paused campaigns that still receive traffic.
  "*/15 * * * *": [automationJob, pausedTrafficAlertsJob],
  "7,22,37,52 * * * *": [{ name: "onboarding-emails", run: (env) => onboardingEmails(env) }],
  // Separate invocation so billing's D1 query budget is independent of automation.
  "2,17,32,47 * * * *": [{ name: "billing-cron", run: (env) => runBillingCron(env) }],
  // Hourly: pull today's and yesterday's spend from traffic source cost APIs (Adcash, ...), and
  // retry deleting Cloudflare custom hostnames left without a tracking domain.
  "17 * * * *": [
    { name: "cost-sync", run: (env) => syncAllSourceCosts(env) },
    { name: "tracking-domain-cleanup", run: (env) => retryHostnameCleanup(env) },
  ],
  // Every 10 minutes (own invocation): archive completed WAE days to R2 in
  // resumable oldest-first batches and run pending WAE/R2 cost & LP repairs.
  [CLICK_ARCHIVE_CRON]: [{ name: "archive-clicks", run: (env) => runClickArchiveCron(env) }],
  // Daily: postback delivery log pruning and OAuth token cleanup.
  "17 3 * * *": [
    { name: "retention", run: (env) => runRetention(env) },
    { name: "oauth-retention", run: (env) => purgeOAuth(env.DB) },
  ],
  // Daily, separate invocation: copy linked Adcash and PropellerAds campaign status
  // onto Capve. Not hourly. Does not share retention's D1 query budget.
  [STATUS_SYNC_CRON]: [{ name: "status-sync", run: (env) => syncCampaignStatuses(env) }],
};

export async function runScheduled(
  controller: ScheduledController,
  env: Env,
  ctx: ExecutionContext,
): Promise<void> {
  for (const job of CRON_JOBS[controller.cron] ?? []) {
    ctx.waitUntil(
      job.run(env, controller).catch((err) => {
        console.error(`[cron] ${job.name} failed`, err);
      }),
    );
  }
}
