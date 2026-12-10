import type { MiddlewareHandler } from "hono";
import { PLANS, isPlanId, type BillingStatus } from "../../shared/billing";
import type { Env } from "../types";
import { requireUser } from "./access";

export type BillingRow = {
  account_id: string;
  plan: string;
  trial_started_at: number;
  trial_ends_at: number;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  subscription_status: string | null;
  subscription_ends_at: number | null;
  unlimited: number;
};

export async function billingRow(env: Env, accountId: string): Promise<BillingRow> {
  const existing = await env.DB.prepare("SELECT * FROM account_billing WHERE account_id = ?")
    .bind(accountId).first<BillingRow>();
  if (existing) return existing;
  await env.DB.prepare(`INSERT OR IGNORE INTO account_billing
    (account_id, trial_started_at, trial_ends_at)
    SELECT id, created_at, created_at + ? FROM users WHERE id = ?`)
    .bind(14 * 86400_000, accountId).run();
  const row = await env.DB.prepare("SELECT * FROM account_billing WHERE account_id = ?")
    .bind(accountId).first<BillingRow>();
  if (!row) throw new Error("Billing account not found");
  return row;
}

export async function billingStatus(env: Env, accountId: string, now = Date.now()): Promise<BillingStatus> {
  const period = new Date(now).toISOString().slice(0, 7);
  // Read billing + monthly usage in one read-only D1 round trip (no write on every GET).
  const [billingRes, usageRes] = await env.DB.batch([
    env.DB.prepare("SELECT * FROM account_billing WHERE account_id = ?").bind(accountId),
    env.DB.prepare("SELECT clicks FROM billing_usage WHERE account_id = ? AND period = ?").bind(accountId, period),
  ]);
  const existing = (billingRes.results?.[0] as BillingRow | undefined) ?? null;
  const row = existing ?? await billingRow(env, accountId);
  const plan = PLANS.find((p) => p.id === row.plan) ?? PLANS[0];
  const usage = (usageRes.results?.[0] as { clicks: number } | undefined) ?? null;
  const clicks = usage?.clicks ?? 0;
  const enabled = env.BILLING_ENABLED === "true";
  const subscribed = ["active", "trialing"].includes(row.subscription_status ?? "") &&
    row.subscription_ends_at !== null && row.subscription_ends_at > now;
  const unlimited = row.unlimited === 1;
  const reason = !enabled || unlimited ? null : clicks > plan.clicks ? "traffic_limit" :
    !subscribed && row.trial_ends_at <= now ? "trial_expired" : null;
  let lockedSummary: { clicks: number; conversions: number } | null = null;
  if (reason !== null) {
    const summary = await env.DB.prepare(
      `SELECT
        (SELECT COUNT(*) FROM clicks c JOIN programs p ON p.id = c.program_id WHERE p.user_id = ? AND c.is_bot = 0) AS clicks,
        (SELECT COUNT(*) FROM conversions v JOIN programs p ON p.id = v.program_id WHERE p.user_id = ?) AS conversions`,
    )
      .bind(accountId, accountId)
      .first<{ clicks: number; conversions: number }>();
    if (summary && (summary.clicks > 0 || summary.conversions > 0)) {
      lockedSummary = { clicks: Number(summary.clicks ?? 0), conversions: Number(summary.conversions ?? 0) };
    }
  }
  return {
    enabled, plan: isPlanId(row.plan) ? row.plan : "starter", trialEndsAt: row.trial_ends_at,
    subscriptionStatus: row.subscription_status, unlimited, clicks, clickLimit: plan.clicks, period,
    reportsAllowed: reason === null, reason,
    checkoutReady: !!(env.STRIPE_SECRET_KEY && env.STRIPE_PRICE_STARTER && env.STRIPE_PRICE_PRO),
    annualReady: !!(env.STRIPE_PRICE_STARTER_ANNUAL && env.STRIPE_PRICE_PRO_ANNUAL),
    hasCustomer: !!row.stripe_customer_id,
    lockedSummary,
  };
}

/** Mounted only on reporting reads. Tracking writes never depend on Stripe or Bento. */
export const requireReports: MiddlewareHandler<{ Bindings: Env }> = async (c, next) => {
  const session = await requireUser(c);
  if (!session) return c.json({ error: "Unauthorized" }, 401);
  if (c.env.BILLING_ENABLED === "true") {
    const billing = await billingStatus(c.env, session.account_id);
    if (!billing.reportsAllowed) return c.json({
      error: billing.reason === "traffic_limit"
        ? "Monthly click allowance exceeded. Upgrade to view reports. Traffic continues."
        : "Your trial or subscription has ended. Subscribe to view reports. Traffic continues.",
      code: "reports_locked", billing,
    }, 402);
    c.header("Cache-Control", "no-store");
  }
  await next();
};
