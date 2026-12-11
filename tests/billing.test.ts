import { sendEmail, resetPasswordEmail, verifyEmailEmail } from "../worker/lib/email";
import Stripe from "stripe";
import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { beforeAll, describe, expect, it, vi, afterEach } from "vitest";
import worker from "../worker";
import type { Env } from "../worker/types";
import { billingRow, billingStatus } from "../worker/lib/billing";
import { ensureStripeCustomer, syncMissingStripeCustomers } from "../worker/lib/stripe-customer";
import { billingEmails, BILLING_EMAIL_BATCH_SIZE, BILLING_EMAIL_QUERY_BUDGET } from "../worker/cron/billing-emails";
import { runBillingCron } from "../worker/cron";
import type { BillingStatus } from "../shared/billing";
import { initSql } from "./schema";
import { registerTestUser } from "./helpers";
import migration from "../migrations/0024_billing.sql?raw";
import botExclusionMigration from "../migrations/0046_billing_exclude_bots.sql?raw";
import medialabMigration from "../migrations/0025_medialab_trial.sql?raw";
import unlimitedMigration from "../migrations/0034_unlimited_accounts.sql?raw";
import resetRolloutTrials from "../scripts/reset-rollout-trials.sql?raw";

const billingEnv: Env = { ...env, APP_URL: "http://localhost:5173", BILLING_ENABLED: "true" };
let headers: Record<string, string>;
let accountId: string;
let programId: string;
let affiliateCode: string;
let secret: string;
async function call(path: string, init: RequestInit = {}, bindings = billingEnv) {
  const ctx = createExecutionContext();
  const response = await worker.fetch(new Request(`http://localhost${path}`, { ...init, headers: { ...headers, ...init.headers } }), bindings, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

beforeAll(async () => {
  for (const statement of initSql.split(";").map((s) => s.trim()).filter(Boolean)) await env.DB.prepare(statement).run();
  // Exercise the production trigger (with bot exclusion), not a mock of usage accounting.
  const trigger = migration.slice(migration.indexOf("CREATE TRIGGER"), migration.indexOf("END;") + 4);
  await env.DB.prepare(trigger).run();
  await env.DB.prepare("DROP TRIGGER IF EXISTS billing_count_click").run();
  const botFreeTrigger = botExclusionMigration.slice(
    botExclusionMigration.indexOf("CREATE TRIGGER"),
    botExclusionMigration.indexOf("END;") + 4,
  );
  await env.DB.prepare(botFreeTrigger).run();
  ({ authHeaders: headers } = await registerTestUser());
  const me = await call("/api/auth/me");
  const identity = await me.json<{ user: { id: string } }>();
  accountId = identity.user.id;
  const result = await call("/api/programs", { method: "POST", body: JSON.stringify({ name: "Billing", destination_url: "https://merchant.example.com" }) });
  const created = await result.json<{ program: { id: string }; convert_secret: string }>();
  programId = created.program.id; secret = created.convert_secret;
  const affiliate = await call(`/api/programs/${programId}/affiliates`, { method: "POST", body: JSON.stringify({ name: "Partner" }) });
  affiliateCode = (await affiliate.json<{ affiliate: { code: string } }>()).affiliate.code;
});
afterEach(() => vi.restoreAllMocks());

describe("hosted billing", () => {
  it("gives 14 days from signup and locks reporting reads when the trial ends, while traffic and conversions continue", async () => {
    const initial = await (await call("/api/billing")).json<BillingStatus>();
    expect(initial.trialEndsAt - Date.now()).toBeGreaterThan(13.99 * 86400_000);
    expect(initial.reportsAllowed).toBe(true);
    await env.DB.prepare("UPDATE account_billing SET trial_ends_at = 1 WHERE account_id = ?").bind(accountId).run();
    for (const path of ["/api/reports/campaigns", "/api/reports/grouped?by=country", "/api/reports/campaigns.csv", "/api/reports/drilldown", `/api/programs/${programId}/stats`, `/api/campaigns/${programId}/clicks`, `/api/programs/${programId}/conversions`]) {
      expect((await call(path)).status, path).toBe(402);
    }
    expect((await call("/api/programs")).status).toBe(200);
    expect((await call(`/api/programs/${programId}/tracking`)).status).toBe(200);
    const affiliates = await call(`/api/programs/${programId}/affiliates`);
    expect(affiliates.status).toBe(200);
    expect(await affiliates.json()).toMatchObject({ affiliates: [{ name: "Partner", code: affiliateCode }] });
    const click = await call(`/r/${affiliateCode}`, { redirect: "manual" });
    expect(click.status).toBe(302);
    const convert = await call("/api/v1/convert", { method: "POST", headers: { "X-Program-Secret": secret }, body: JSON.stringify({ affiliate_code: affiliateCode, order_id: "billing-test", amount: 1 }) });
    expect(convert.status).toBeLessThan(300);
    expect((await call(`/api/programs/${programId}/stats`, {}, { ...billingEnv, BILLING_ENABLED: "false" })).status).toBe(200);
  });

  it("counts real clicks durably, excludes bots, locks only above the allowance, and unlocks on upgrade and next month", async () => {
    const humanHeaders = { "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36" };
    await call(`/r/${affiliateCode}`, { redirect: "manual", headers: humanHeaders });
    const month = new Date().toISOString().slice(0, 7);
    const usage = await env.DB.prepare("SELECT clicks FROM billing_usage WHERE account_id = ? AND period = ?").bind(accountId, month).first<{ clicks: number }>();
    expect(usage?.clicks).toBe(1);
    await env.DB.prepare("UPDATE account_billing SET subscription_status = 'active', subscription_ends_at = ?, plan = 'test' WHERE account_id = ?").bind(Date.now() + 31 * 86400_000, accountId).run();
    await env.DB.prepare("UPDATE billing_usage SET clicks = 1000000 WHERE account_id = ? AND period = ?").bind(accountId, month).run();
    expect((await billingStatus(billingEnv, accountId)).clickLimit).toBe(1_000_000);
    expect((await billingStatus(billingEnv, accountId)).reportsAllowed).toBe(true);
    // Flagged bot clicks must not consume monthly click allowance.
    await call(`/r/${affiliateCode}`, { redirect: "manual", headers: { "User-Agent": "Googlebot/2.1" } });
    expect((await billingStatus(billingEnv, accountId)).clicks).toBe(1_000_000);
    expect((await billingStatus(billingEnv, accountId)).reportsAllowed).toBe(true);
    // Real human click pushes usage over the Test allowance.
    await call(`/r/${affiliateCode}`, { redirect: "manual", headers: humanHeaders });
    const locked = await billingStatus(billingEnv, accountId);
    expect(locked.reason).toBe("traffic_limit");
    expect(locked.clicks).toBe(1_000_001);
    await env.DB.prepare("DELETE FROM clicks WHERE program_id = ?").bind(programId).run();
    expect((await billingStatus(billingEnv, accountId)).clicks).toBe(1_000_001);
    await env.DB.prepare("UPDATE account_billing SET plan = 'starter' WHERE account_id = ?").bind(accountId).run();
    expect((await billingStatus(billingEnv, accountId)).clickLimit).toBe(5_000_000);
    expect((await billingStatus(billingEnv, accountId)).reportsAllowed).toBe(true);
    await env.DB.prepare("UPDATE billing_usage SET clicks = 5000000 WHERE account_id = ? AND period = ?").bind(accountId, month).run();
    expect((await billingStatus(billingEnv, accountId)).reportsAllowed).toBe(true);
    await call(`/r/${affiliateCode}`, { redirect: "manual", headers: humanHeaders });
    expect((await billingStatus(billingEnv, accountId)).reason).toBe("traffic_limit");
    await env.DB.prepare("UPDATE account_billing SET plan = 'pro' WHERE account_id = ?").bind(accountId).run();
    expect((await billingStatus(billingEnv, accountId)).clickLimit).toBe(60_000_000);
    expect((await billingStatus(billingEnv, accountId)).reportsAllowed).toBe(true);
    await env.DB.prepare("UPDATE billing_usage SET clicks = 60000000 WHERE account_id = ? AND period = ?").bind(accountId, month).run();
    expect((await billingStatus(billingEnv, accountId)).reportsAllowed).toBe(true);
    await call(`/r/${affiliateCode}`, { redirect: "manual", headers: humanHeaders });
    expect((await billingStatus(billingEnv, accountId)).reason).toBe("traffic_limit");
    const nextMonth = new Date(); nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1, 1);
    expect((await billingStatus(billingEnv, accountId, nextMonth.getTime())).clicks).toBe(0);
  });

  it("never locks reports or sends trial emails for an unlimited account", async () => {
    const now = Date.now();
    const month = new Date(now).toISOString().slice(0, 7);
    await env.DB.prepare("UPDATE account_billing SET unlimited = 1, plan = 'starter', subscription_status = NULL, trial_ends_at = ? WHERE account_id = ?")
      .bind(now - 86400_000, accountId).run();
    await env.DB.prepare("INSERT INTO billing_usage (account_id, period, clicks) VALUES (?, ?, 500000000) ON CONFLICT (account_id, period) DO UPDATE SET clicks = excluded.clicks")
      .bind(accountId, month).run();
    const status = await billingStatus(billingEnv, accountId, now);
    expect(status).toMatchObject({ unlimited: true, reportsAllowed: true, reason: null, clicks: 500_000_000 });
    expect((await call(`/api/programs/${programId}/stats`)).status).toBe(200);
    await env.DB.prepare("DELETE FROM billing_email_events WHERE account_id = ?").bind(accountId).run();
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ results: 1 }));
    await billingEmails({ ...billingEnv, BENTO_SITE_UUID: "test-site", BENTO_PUBLISHABLE_KEY: "test-public", BENTO_SECRET_KEY: "test-secret" }, now);
    const sent = fetch.mock.calls.map(([, init]) => String((init as RequestInit | undefined)?.body ?? "")).join("\n");
    expect(sent).not.toContain("capve_trial_");
    expect(sent).not.toContain("capve_traffic_limit_reached");
    await env.DB.prepare("UPDATE account_billing SET unlimited = 0, trial_ends_at = ? WHERE account_id = ?").bind(now + 14 * 86400_000, accountId).run();
    await env.DB.prepare("DELETE FROM billing_usage WHERE account_id = ?").bind(accountId).run();
    await env.DB.prepare("DELETE FROM billing_email_events WHERE account_id = ?").bind(accountId).run();
    await env.DB.prepare("UPDATE billing_email_progress SET cursor = '', lease_token = NULL, lease_until = 0 WHERE id = 1").run().catch(() => undefined);
  });

  it("honors a three-year DB trial and schedules its midpoint from the actual dates", async () => {
    const now = Date.now();
    const end = new Date(now); end.setUTCFullYear(end.getUTCFullYear() + 3);
    await env.DB.prepare("UPDATE account_billing SET trial_started_at = ?, trial_ends_at = ?, subscription_status = NULL, plan = 'starter' WHERE account_id = ?")
      .bind(now, end.getTime(), accountId).run();
    await env.DB.prepare("DELETE FROM billing_usage WHERE account_id = ?").bind(accountId).run();
    expect((await billingStatus(billingEnv, accountId, now + 15 * 86400_000)).reportsAllowed).toBe(true);
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ results: 1 }));
    const mailEnv = { ...billingEnv, BENTO_SITE_UUID: "test-site", BENTO_PUBLISHABLE_KEY: "test-public", BENTO_SECRET_KEY: "test-secret" };
    await billingEmails(mailEnv, now);
    await billingEmails(mailEnv, now + 7 * 86400_000);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(String(fetch.mock.calls[0][1]?.body)).toContain("capve_trial_started");
    await billingEmails(mailEnv, now + (end.getTime() - now) / 2 + 1);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(String(fetch.mock.calls[1][1]?.body)).toContain("capve_trial_midway");
  });


  it("applies signed subscription updates and cannot unlock from a delayed stale event", async () => {
    await env.DB.prepare("UPDATE account_billing SET stripe_customer_id = 'cus_test', trial_ends_at = 1 WHERE account_id = ?").bind(accountId).run();
    const stripeEnv = { ...billingEnv, STRIPE_SECRET_KEY: "sk_test_fake", STRIPE_WEBHOOK_SECRET: "whsec_test", STRIPE_PRICE_PRO: "price_pro" };
    let subscription = { id: "sub_test", object: "subscription", customer: "cus_test", status: "active", trial_end: null,
      items: { data: [{ price: { id: "price_pro" }, current_period_end: Math.floor(Date.now() / 1000) + 86400 }] } };
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json(subscription));
    const stripe = new Stripe("sk_test_fake");
    async function webhook(created: number) {
      const payload = JSON.stringify({ id: `evt_${created}`, object: "event", created, type: "customer.subscription.updated", data: { object: subscription } });
      const signature = await stripe.webhooks.generateTestHeaderStringAsync({ payload, secret: "whsec_test", cryptoProvider: Stripe.createSubtleCryptoProvider() });
      const ctx = createExecutionContext();
      const response = await worker.fetch(new Request("http://localhost/api/billing/webhook", {
        method: "POST", headers: { "stripe-signature": signature }, body: payload,
      }), stripeEnv, ctx);
      await waitOnExecutionContext(ctx);
      return response;
    }
    expect((await webhook(200)).status).toBe(200);
    expect((await billingStatus(stripeEnv, accountId)).reportsAllowed).toBe(true);
    expect((await billingStatus(stripeEnv, accountId)).plan).toBe("pro");
    subscription = { ...subscription, status: "canceled" };
    expect((await webhook(300)).status).toBe(200);
    expect((await billingStatus(stripeEnv, accountId)).reportsAllowed).toBe(false);
    expect((await webhook(100)).status).toBe(200);
    expect((await billingStatus(stripeEnv, accountId)).reportsAllowed).toBe(false);
  });

  it("reconciles invoice recovery and failed payments without advancing the subscription event watermark", async () => {
    await env.DB.prepare(`UPDATE account_billing SET stripe_customer_id = 'cus_invoice',
      stripe_subscription_id = 'sub_invoice', stripe_event_created = 500, trial_ends_at = 1,
      subscription_status = 'past_due' WHERE account_id = ?`).bind(accountId).run();
    const configured = { ...billingEnv, STRIPE_SECRET_KEY: "sk_test_fake", STRIPE_WEBHOOK_SECRET: "whsec_test", STRIPE_PRICE_PRO: "price_pro" };
    let subscription = { id: "sub_invoice", object: "subscription", customer: "cus_invoice", status: "active", trial_end: null,
      items: { data: [{ price: { id: "price_pro" }, current_period_end: Math.floor(Date.now() / 1000) + 86400 }] } };
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json(subscription));
    const stripe = new Stripe("sk_test_fake");
    async function deliver(type: string, customer = "cus_invoice") {
      const payload = JSON.stringify({ id: "evt_invoice", object: "event", created: 900, type,
        data: { object: { id: "in_test", object: "invoice", customer,
          parent: { type: "subscription_details", subscription_details: { subscription: "sub_invoice" } } } } });
      const signature = await stripe.webhooks.generateTestHeaderStringAsync({ payload, secret: "whsec_test", cryptoProvider: Stripe.createSubtleCryptoProvider() });
      return call("/api/billing/webhook", { method: "POST", headers: { "stripe-signature": signature }, body: payload }, configured);
    }
    expect((await deliver("invoice.paid")).status).toBe(200);
    expect((await billingStatus(configured, accountId)).reportsAllowed).toBe(true);
    expect((await env.DB.prepare("SELECT stripe_event_created FROM account_billing WHERE account_id = ?").bind(accountId)
      .first<{ stripe_event_created: number }>())?.stripe_event_created).toBe(500);
    subscription = { ...subscription, status: "past_due" };
    expect((await deliver("invoice.payment_failed")).status).toBe(200);
    expect((await billingStatus(configured, accountId)).reportsAllowed).toBe(false);
    // A delayed paid invoice cannot reactivate a currently past-due subscription.
    expect((await deliver("invoice.paid")).status).toBe(200);
    expect((await billingStatus(configured, accountId)).reportsAllowed).toBe(false);
    subscription = { ...subscription, status: "active" };
    expect((await deliver("invoice.payment_action_required")).status).toBe(200);
    expect((await deliver("invoice.finalization_failed")).status).toBe(200);
    expect((await deliver("invoice.paid", "cus_other")).status).toBe(200);
    subscription = { ...subscription, customer: "cus_other" };
    expect((await deliver("invoice.paid")).status).toBe(400);
    subscription = { ...subscription, customer: "cus_invoice" };
    subscription = { ...subscription, items: { data: [{ ...subscription.items.data[0], price: { id: "price_unrelated" } }] } };
    expect((await deliver("invoice.paid")).status).toBe(200);
    expect((await billingStatus(configured, accountId)).reportsAllowed).toBe(false);
  });

  it.each(["invoice.paid", "customer.subscription.updated"])("retries %s if another webhook wins the subscription-ID race", async (type) => {
    await env.DB.prepare(`UPDATE account_billing SET stripe_customer_id = 'cus_race',
      stripe_subscription_id = NULL, stripe_event_created = 500, trial_ends_at = 1 WHERE account_id = ?`).bind(accountId).run();
    const configured = { ...billingEnv, STRIPE_SECRET_KEY: "sk_test_fake", STRIPE_WEBHOOK_SECRET: "whsec_test", STRIPE_PRICE_PRO: "price_pro" };
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      await env.DB.prepare("UPDATE account_billing SET stripe_event_created = 600, stripe_subscription_id = 'sub_race', subscription_status = 'canceled' WHERE account_id = ?").bind(accountId).run();
      return Response.json({ id: "sub_race", customer: "cus_race", status: "active", trial_end: null,
        items: { data: [{ price: { id: "price_pro" }, current_period_end: Math.floor(Date.now() / 1000) + 86400 }] } });
    });
    const payload = JSON.stringify({ id: "evt_race", object: "event", created: 900, type,
      data: { object: type === "invoice.paid" ? { id: "in_race", object: "invoice", customer: "cus_race",
        parent: { subscription_details: { subscription: "sub_race" } } } :
        { id: "sub_race", object: "subscription", customer: "cus_race" } } });
    const signature = await new Stripe("sk_test_fake").webhooks.generateTestHeaderStringAsync({ payload, secret: "whsec_test", cryptoProvider: Stripe.createSubtleCryptoProvider() });
    expect((await call("/api/billing/webhook", { method: "POST", headers: { "stripe-signature": signature }, body: payload }, configured)).status).toBe(503);
    expect((await billingRow(configured, accountId)).subscription_status).toBe("canceled");
    expect((await billingStatus(configured, accountId)).reportsAllowed).toBe(false);
  });

  it.each(["invoice.paid", "checkout.session.completed"].flatMap((type) => [
    { type, older: "active", latest: "past_due" },
    { type, older: "past_due", latest: "active" },
  ]))("retries overlapping $type snapshots from $older to $latest", async ({ type, older, latest }) => {
    await env.DB.prepare(`UPDATE account_billing SET stripe_customer_id = 'cus_overlap',
      stripe_subscription_id = 'sub_overlap', stripe_event_created = 500, trial_ends_at = 1,
      reconciliation_revision = 0 WHERE account_id = ?`).bind(accountId).run();
    const configured = { ...billingEnv, STRIPE_SECRET_KEY: "sk_test_fake", STRIPE_WEBHOOK_SECRET: "whsec_test", STRIPE_PRICE_PRO: "price_pro" };
    const stripe = new Stripe("sk_test_fake");
    async function deliver(eventType: string, eventId: string) {
      const object = eventType.startsWith("invoice.") ? { id: "in_overlap", object: "invoice", customer: "cus_overlap",
        parent: { subscription_details: { subscription: "sub_overlap" } } } :
        { id: "cs_overlap", object: "checkout.session", mode: "subscription", customer: "cus_overlap", subscription: "sub_overlap" };
      const payload = JSON.stringify({ id: eventId, object: "event", created: 900, type: eventType, data: { object } });
      const signature = await stripe.webhooks.generateTestHeaderStringAsync({ payload, secret: "whsec_test", cryptoProvider: Stripe.createSubtleCryptoProvider() });
      return call("/api/billing/webhook", { method: "POST", headers: { "stripe-signature": signature }, body: payload }, configured);
    }
    let retrievals = 0;
    let competingResponse: Response | undefined;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      const first = ++retrievals === 1;
      // A second handler commits its newer snapshot while the first retrieval is in flight.
      if (first) competingResponse = await deliver("invoice.paid", "evt_newer_snapshot");
      return Response.json({ id: "sub_overlap", object: "subscription", customer: "cus_overlap", status: first ? older : latest,
        trial_end: null, items: { data: [{ price: { id: "price_pro" }, current_period_end: Math.floor(Date.now() / 1000) + 86400 }] } });
    });
    expect((await deliver(type, "evt_older_snapshot")).status).toBe(503);
    expect(competingResponse?.status).toBe(200);
    expect((await billingRow(configured, accountId)).subscription_status).toBe(latest);
    expect((await billingStatus(configured, accountId)).reportsAllowed).toBe(latest === "active");
    expect(await env.DB.prepare("SELECT stripe_event_created, reconciliation_revision FROM account_billing WHERE account_id = ?")
      .bind(accountId).first()).toEqual({ stripe_event_created: 500, reconciliation_revision: 1 });
    expect((await deliver(type, "evt_older_snapshot")).status).toBe(200);
    expect((await billingStatus(configured, accountId)).reportsAllowed).toBe(latest === "active");
    expect(await env.DB.prepare("SELECT stripe_event_created, reconciliation_revision FROM account_billing WHERE account_id = ?")
      .bind(accountId).first()).toEqual({ stripe_event_created: 500, reconciliation_revision: 2 });
  });

  it("does not grant access from Checkout completion when the subscription is incomplete", async () => {
    await env.DB.prepare("UPDATE account_billing SET stripe_customer_id = 'cus_checkout', trial_ends_at = 1 WHERE account_id = ?").bind(accountId).run();
    const configured = { ...billingEnv, STRIPE_SECRET_KEY: "sk_test_fake", STRIPE_WEBHOOK_SECRET: "whsec_test", STRIPE_PRICE_PRO: "price_pro" };
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ id: "sub_checkout", object: "subscription",
      customer: "cus_checkout", status: "incomplete", trial_end: null,
      items: { data: [{ price: { id: "price_pro" }, current_period_end: Math.floor(Date.now() / 1000) + 86400 }] } }));
    for (const type of ["checkout.session.completed", "checkout.session.async_payment_succeeded", "checkout.session.async_payment_failed"]) {
      const payload = JSON.stringify({ id: "evt_checkout", object: "event", created: 900, type,
        data: { object: { id: "cs_test", object: "checkout.session", mode: "subscription", customer: "cus_checkout", subscription: "sub_checkout" } } });
      const signature = await new Stripe("sk_test_fake").webhooks.generateTestHeaderStringAsync({ payload, secret: "whsec_test", cryptoProvider: Stripe.createSubtleCryptoProvider() });
      expect((await call("/api/billing/webhook", { method: "POST", headers: { "stripe-signature": signature }, body: payload }, configured)).status).toBe(200);
      expect((await billingStatus(configured, accountId)).reportsAllowed).toBe(false);
    }
  });

  it("uses the dedicated portal configuration for invoice and subscription self-service", async () => {
    await env.DB.prepare("UPDATE account_billing SET stripe_customer_id = 'cus_portal' WHERE account_id = ?").bind(accountId).run();
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ url: "https://billing.stripe.com/session" }));
    const response = await call("/api/billing/portal", { method: "POST" }, { ...billingEnv,
      STRIPE_SECRET_KEY: "sk_test_fake", STRIPE_PORTAL_CONFIGURATION: "bpc_capve" });
    expect(response.status).toBe(200);
    expect(new URLSearchParams(String(fetch.mock.calls[0][1]?.body)).get("configuration")).toBe("bpc_capve");
  });

  it.each(["false", "true"])("reuses Checkout, preserves the trial and honors automatic tax=%s", async (automaticTax) => {
    const configured = { ...billingEnv, STRIPE_SECRET_KEY: "sk_test_fake", STRIPE_PRICE_STARTER: "price_starter", STRIPE_AUTOMATIC_TAX: automaticTax };
    const checkoutBodies: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes("/customers/search") || (url.includes("/customers") && (init?.method ?? "GET") === "GET")) {
        return Response.json({ data: [] });
      }
      if (url.includes("/customers")) return Response.json({ id: "cus_checkout" });
      if (url.includes("/subscriptions")) return Response.json({ data: [] });
      if (init?.method === "POST") checkoutBodies.push(String(init.body));
      return Response.json({
        id: "cs_test",
        url: "https://checkout.stripe.com/test",
        status: "open",
        line_items: { data: [{ price: { id: "price_starter" } }] },
      });
    });
    const first = await call("/api/billing/checkout", {
      method: "POST",
      headers: { Cookie: `${headers.Cookie}; datafast_visitor_id=df_vis_123; datafast_session_id=df_sess_456` },
      body: JSON.stringify({ plan: "starter" }),
    }, configured);
    expect(first.status).toBe(200);
    expect((await call("/api/billing/checkout", { method: "POST", body: JSON.stringify({ plan: "starter" }) }, configured)).status).toBe(200);
    expect(checkoutBodies).toHaveLength(1);
    expect(checkoutBodies[0]).toContain("trial_end");
    expect(checkoutBodies[0]).toContain("price_starter");
    const params = new URLSearchParams(checkoutBodies[0]);
    expect(params.get("allow_promotion_codes")).toBe("true");
    expect(params.get("billing_address_collection")).toBe(automaticTax === "true" ? "required" : "auto");
    expect(params.get("customer_update[address]")).toBe("auto");
    expect(params.get("tax_id_collection[enabled]")).toBe(automaticTax === "true" ? "true" : null);
    expect(params.get("automatic_tax[enabled]")).toBe(automaticTax);
    expect(params.get("metadata[datafast_visitor_id]")).toBe("df_vis_123");
    expect(params.get("metadata[datafast_session_id]")).toBe("df_sess_456");
    expect(params.get("subscription_data[billing_mode][type]")).toBe("flexible");
    expect(params.get("integration_identifier")).toMatch(/^capve_checkout_[a-z]{8}$/);
    expect(params.has("payment_method_types")).toBe(false);
  });

  it("expires and replaces an open Checkout session when the configured plan Price ID changes", async () => {
    await env.DB.prepare("DELETE FROM billing_checkouts WHERE account_id = ?").bind(accountId).run();
    await env.DB.prepare("INSERT INTO billing_checkouts (account_id, request_id, plan, expires_at, session_id) VALUES (?, 'old_price_req', 'starter', ?, 'cs_old_price')")
      .bind(accountId, Date.now() + 86400_000).run();
    const configured = { ...billingEnv, STRIPE_SECRET_KEY: "sk_test_fake", STRIPE_PRICE_STARTER: "price_starter_new" };
    const expired: string[] = [];
    const createdBodies: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes("/customers/search") || (url.includes("/customers") && (init?.method ?? "GET") === "GET")) {
        return Response.json({ data: [] });
      }
      if (url.includes("/customers")) return Response.json({ id: "cus_price_change" });
      if (url.includes("/subscriptions")) return Response.json({ data: [] });
      if (url.includes("/cs_old_price/expire")) {
        expired.push("cs_old_price");
        return Response.json({ id: "cs_old_price", status: "expired" });
      }
      if (url.includes("/cs_old_price")) {
        return Response.json({
          id: "cs_old_price",
          url: "https://checkout.stripe.com/old",
          status: "open",
          line_items: { data: [{ price: { id: "price_starter_old" } }] },
        });
      }
      if (init?.method === "POST") createdBodies.push(String(init.body));
      return Response.json({
        id: "cs_new_price",
        url: "https://checkout.stripe.com/new-price",
        status: "open",
        line_items: { data: [{ price: { id: "price_starter_new" } }] },
      });
    });
    const res = await call("/api/billing/checkout", { method: "POST", body: JSON.stringify({ plan: "starter" }) }, configured);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ url: "https://checkout.stripe.com/new-price" });
    expect(expired).toEqual(["cs_old_price"]);
    expect(createdBodies).toHaveLength(1);
    expect(createdBodies[0]).toContain("price_starter_new");
    await env.DB.prepare("DELETE FROM billing_checkouts WHERE account_id = ?").bind(accountId).run();
  });

  it("recovers a pending Checkout reservation (session_id NULL) when the configured plan Price ID changes", async () => {
    await env.DB.prepare("DELETE FROM billing_checkouts WHERE account_id = ?").bind(accountId).run();
    await env.DB.prepare("INSERT INTO billing_checkouts (account_id, request_id, plan, expires_at, session_id) VALUES (?, 'pending_old_price', 'starter', ?, NULL)")
      .bind(accountId, Date.now() + 86400_000).run();
    const configured = { ...billingEnv, STRIPE_SECRET_KEY: "sk_test_fake", STRIPE_PRICE_STARTER: "price_starter_v2" };
    const expired: string[] = [];
    const idempotencyKeys: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes("/customers/search") || (url.includes("/customers") && (init?.method ?? "GET") === "GET")) {
        return Response.json({ data: [] });
      }
      if (url.includes("/customers")) return Response.json({ id: "cus_pending_price" });
      if (url.includes("/subscriptions")) return Response.json({ data: [] });
      if (url.includes("/checkout/sessions") && (init?.method ?? "GET") === "GET") {
        return Response.json({ data: [{ id: "cs_orphan_old_price", status: "open", subscription: null }] });
      }
      if (url.includes("/cs_orphan_old_price/expire")) {
        expired.push("cs_orphan_old_price");
        return Response.json({ id: "cs_orphan_old_price", status: "expired" });
      }
      const idem = new Headers(init?.headers).get("idempotency-key");
      if (idem) idempotencyKeys.push(idem);
      return Response.json({
        id: "cs_v2",
        url: "https://checkout.stripe.com/v2",
        status: "open",
        line_items: { data: [{ price: { id: "price_starter_v2" } }] },
      });
    });
    const res = await call("/api/billing/checkout", { method: "POST", body: JSON.stringify({ plan: "starter" }) }, configured);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ url: "https://checkout.stripe.com/v2" });
    expect(expired).toEqual(["cs_orphan_old_price"]);
    expect(idempotencyKeys).toHaveLength(1);
    expect(idempotencyKeys[0]).not.toBe("capve-checkout-pending_old_price");
    await env.DB.prepare("DELETE FROM billing_checkouts WHERE account_id = ?").bind(accountId).run();
  });

  it("excludes synthetic Capve Funnel Test sample clicks from billing_usage", async () => {
    const month = new Date().toISOString().slice(0, 7);
    const before = await env.DB.prepare("SELECT clicks FROM billing_usage WHERE account_id = ? AND period = ?")
      .bind(accountId, month).first<{ clicks: number }>();
    const res = await call(`/api/programs/${programId}/test-funnel`, { method: "POST" }, billingEnv);
    expect(res.status).toBe(201);
    const after = await env.DB.prepare("SELECT clicks FROM billing_usage WHERE account_id = ? AND period = ?")
      .bind(accountId, month).first<{ clicks: number }>();
    expect(after?.clicks ?? 0).toBe(before?.clicks ?? 0);
    const cleared = await call(`/api/programs/${programId}/test-funnel`, { method: "DELETE" }, billingEnv);
    expect(cleared.status).toBe(200);
  });

  it("ignores malformed analytics cookies and keeps checkout metadata stable across idempotent retries", async () => {
    await env.DB.prepare("DELETE FROM billing_checkouts WHERE account_id = ?").bind(accountId).run();
    await env.DB.prepare("UPDATE account_billing SET stripe_subscription_id = NULL, subscription_status = NULL WHERE account_id = ?").bind(accountId).run();
    const configured = { ...billingEnv, STRIPE_SECRET_KEY: "sk_test_fake", STRIPE_PRICE_STARTER: "price_starter" };
    const checkoutBodies: string[] = [];
    let failCheckout = true;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes("/customers/search") || (url.includes("/customers") && (init?.method ?? "GET") === "GET")) {
        return Response.json({ data: [] });
      }
      if (url.includes("/customers")) return Response.json({ id: "cus_retry_meta" });
      if (url.includes("/subscriptions")) return Response.json({ data: [] });
      if (init?.method === "POST") {
        checkoutBodies.push(String(init.body));
        // First request simulates a transient 500 where billing_checkouts retains its request_id.
        if (failCheckout) return Response.json({ error: { type: "api_error", message: "Upstream hiccup" } }, { status: 500 });
        return Response.json({ id: "cs_retry_ok", url: "https://checkout.stripe.com/retry", status: "open" });
      }
      return Response.json({ id: "cs_retry_ok", url: "https://checkout.stripe.com/retry", status: "open" });
    });
    // First attempt has malformed visitor cookie (must not 500 on decodeURIComponent) + valid session cookie.
    const first = await call("/api/billing/checkout", {
      method: "POST",
      headers: { Cookie: `${headers.Cookie}; datafast_visitor_id=%E0%A4%A; datafast_session_id=df_sess_orig` },
      body: JSON.stringify({ plan: "starter" }),
    }, configured);
    expect(first.status).toBe(500);
    failCheckout = false;
    // Retry arrives with a different cookie value; it MUST replay the persisted metadata snapshot for the same idempotency key.
    const second = await call("/api/billing/checkout", {
      method: "POST",
      headers: { Cookie: `${headers.Cookie}; datafast_visitor_id=df_vis_new; datafast_session_id=df_sess_changed` },
      body: JSON.stringify({ plan: "starter" }),
    }, configured);
    expect(second.status).toBe(200);
    expect(checkoutBodies.length).toBeGreaterThanOrEqual(2);
    const firstParams = new URLSearchParams(checkoutBodies[0]);
    const lastParams = new URLSearchParams(checkoutBodies[checkoutBodies.length - 1]);
    expect(firstParams.get("metadata[datafast_visitor_id]")).toBeNull();
    expect(firstParams.get("metadata[datafast_session_id]")).toBe("df_sess_orig");
    expect(lastParams.get("metadata[datafast_visitor_id]")).toBeNull();
    expect(lastParams.get("metadata[datafast_session_id]")).toBe("df_sess_orig");
    await env.DB.prepare("DELETE FROM billing_checkouts WHERE account_id = ?").bind(accountId).run();
  });

  it("recovers a pending checkout reservation before switching plans", async () => {
    await env.DB.prepare("DELETE FROM billing_checkouts WHERE account_id = ?").bind(accountId).run();
    await env.DB.prepare("UPDATE account_billing SET stripe_subscription_id = NULL, subscription_status = NULL WHERE account_id = ?").bind(accountId).run();
    await env.DB.prepare("INSERT INTO billing_checkouts (account_id, request_id, plan, expires_at, session_id) VALUES (?, 'pending-month', 'starter', ?, NULL)")
      .bind(accountId, Date.now() + 86400_000).run();
    const configured = {
      ...billingEnv,
      STRIPE_SECRET_KEY: "sk_test_fake",
      STRIPE_PRICE_STARTER: "price_starter",
      STRIPE_PRICE_PRO: "price_pro",
    };
    expect((await call("/api/billing/checkout", {
      method: "POST",
      body: JSON.stringify({ plan: "starter", interval: "year" }),
    }, configured)).status).toBe(400);
    const expired: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes("/customers/search") || (url.includes("/customers") && (init?.method ?? "GET") === "GET")) {
        return Response.json({ data: [] });
      }
      if (url.includes("/customers")) return Response.json({ id: "cus_switch_interval" });
      if (url.includes("/subscriptions")) {
        return Response.json({
          data: [
            { id: "sub_hist_1", status: "canceled" },
            { id: "sub_hist_2", status: "canceled" },
          ],
        });
      }
      if (url.includes("/checkout/sessions") && (init?.method ?? "GET") === "GET") {
        return Response.json({
          data: [
            { id: "cs_hist_1", status: "complete", subscription: "sub_hist_1" },
            { id: "cs_orphan_open", status: "open", subscription: null },
          ],
        });
      }
      if (url.includes("/cs_orphan_open/expire")) {
        expired.push("cs_orphan_open");
        return Response.json({ id: "cs_orphan_open", status: "expired" });
      }
      return Response.json({ id: "cs_pro_new", url: "https://checkout.stripe.com/pro", status: "open" });
    });
    const res = await call("/api/billing/checkout", {
      method: "POST",
      body: JSON.stringify({ plan: "pro" }),
    }, configured);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ url: "https://checkout.stripe.com/pro" });
    expect(expired).toEqual(["cs_orphan_open"]);
    await env.DB.prepare("DELETE FROM billing_checkouts WHERE account_id = ?").bind(accountId).run();
  });

  it("reconciles existing bot clicks out of billing_usage in migration 0046", async () => {
    const month = new Date().toISOString().slice(0, 7);
    const now = Date.now();
    const aff = await env.DB.prepare("SELECT id FROM affiliates WHERE code = ?").bind(affiliateCode).first<{ id: string }>();
    await env.DB.prepare("DELETE FROM clicks WHERE program_id = ?").bind(programId).run();
    // Simulate legacy pre-0046 state: 5 total clicks recorded in billing_usage (2 retained bots + 3 real/pruned).
    await env.DB.prepare("INSERT INTO billing_usage (account_id, period, clicks) VALUES (?, ?, 5) ON CONFLICT (account_id, period) DO UPDATE SET clicks = 5")
      .bind(accountId, month).run();
    await env.DB.prepare("INSERT INTO clicks (id, program_id, affiliate_id, is_unique, is_bot, created_at) VALUES (?, ?, ?, 1, 1, ?), (?, ?, ?, 1, 1, ?)")
      .bind("clk_bot_reconcile_1", programId, aff!.id, now, "clk_bot_reconcile_2", programId, aff!.id, now).run();
    const updateSql = botExclusionMigration.slice(
      botExclusionMigration.indexOf("UPDATE billing_usage"),
      botExclusionMigration.indexOf("));") + 3,
    );
    await env.DB.prepare(updateSql).run();
    const after = await env.DB.prepare("SELECT clicks FROM billing_usage WHERE account_id = ? AND period = ?")
      .bind(accountId, month).first<{ clicks: number }>();
    expect(after?.clicks).toBe(3);
    await env.DB.prepare("DELETE FROM clicks WHERE id IN ('clk_bot_reconcile_1', 'clk_bot_reconcile_2')").run();
  });

  it("allows subscribing again after a completed Checkout's subscription was canceled", async () => {
    await env.DB.prepare("UPDATE account_billing SET stripe_customer_id = 'cus_return', stripe_subscription_id = 'sub_old', subscription_status = 'canceled' WHERE account_id = ?").bind(accountId).run();
    await env.DB.prepare("INSERT INTO billing_checkouts (account_id, request_id, plan, expires_at, session_id) VALUES (?, 'old', 'starter', ?, 'cs_old')")
      .bind(accountId, Date.now() + 86400_000).run();
    const configured = { ...billingEnv, STRIPE_SECRET_KEY: "sk_test_fake", STRIPE_PRICE_STARTER: "price_starter" };
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/subscriptions")) return Response.json({ data: [{ id: "sub_old", status: "canceled" }] });
      if (url.includes("/cs_old")) return Response.json({ id: "cs_old", status: "complete", subscription: "sub_old" });
      return Response.json({ id: "cs_new", url: "https://checkout.stripe.com/new", status: "open" });
    });
    const response = await call("/api/billing/checkout", { method: "POST", body: JSON.stringify({ plan: "starter" }) }, configured);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ url: "https://checkout.stripe.com/new" });
  });

  it("retries a rejected Bento event and does not resend after acceptance", async () => {
    const mailEnv = { ...billingEnv, BENTO_SITE_UUID: "test-site", BENTO_PUBLISHABLE_KEY: "test-public", BENTO_SECRET_KEY: "test-secret" };
    const fetch = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("temporarily unavailable", { status: 503 }))
      .mockImplementation(async () => Response.json({ results: 1 }));
    await billingEmails(mailEnv);
    await billingEmails(mailEnv);
    await billingEmails(mailEnv);
    expect(fetch).toHaveBeenCalledTimes(2);
    const rows = await env.DB.prepare("SELECT delivered_at FROM billing_email_events WHERE account_id = ?").bind(accountId).all<{ delivered_at: number | null }>();
    expect(rows.results).toHaveLength(1);
    expect(rows.results[0].delivered_at).not.toBeNull();
  });

  it("disables Bento tracking on verification and password-reset emails", async () => {
    const mailEnv = { ...billingEnv, BENTO_SITE_UUID: "test-site", BENTO_PUBLISHABLE_KEY: "test-public", BENTO_SECRET_KEY: "test-secret" };
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ results: 1 }));
    for (const makeMail of [resetPasswordEmail, verifyEmailEmail]) {
      await sendEmail(mailEnv, { to: "seed@example.com", ...makeMail("https://capve.app", "private-token") });
    }
    expect(fetch).toHaveBeenCalledTimes(2);
    for (const [, init] of fetch.mock.calls) {
      const payload = JSON.parse(String(init?.body));
      expect(payload.emails[0].html_body).toContain('disable_click');
      expect(payload.emails[0].html_body).toContain('disable_open');
      expect(payload.emails[0].html_body).toContain('disable_utms');
      expect(payload.emails[0].html_body).toContain('private-token');
      expect(payload.emails[0].transactional).toBe(true);
    }
  });

  it.each([400, 500])("releases only definitively rejected Stripe checkout reservations (HTTP %i)", async (status) => {
    const configured = { ...billingEnv, STRIPE_SECRET_KEY: "sk_test_fake", STRIPE_PRICE_STARTER: "price_starter", STRIPE_PRICE_PRO: "price_pro" };
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes("/customers/search") || (url.includes("/customers") && (init?.method ?? "GET") === "GET")) {
        return Response.json({ data: [] });
      }
      if (url.includes("/customers")) return Response.json({ id: "cus_failed" });
      if (url.includes("/subscriptions")) return Response.json({ data: [] });
      return Response.json({ error: { type: status === 400 ? "invalid_request_error" : "api_error", message: "Checkout failed" } }, {
        status, headers: { "Stripe-Should-Retry": "false" },
      });
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const response = await call("/api/billing/checkout", { method: "POST", body: JSON.stringify({ plan: "starter" }) }, configured);
    expect(response.status).toBe(status);
    const attempt = await env.DB.prepare("SELECT request_id FROM billing_checkouts WHERE account_id = ?").bind(accountId).first();
    expect(attempt === null).toBe(status === 400);
    if (status === 500) {
      expect((await call("/api/billing/checkout", { method: "POST", body: JSON.stringify({ plan: "pro" }) }, configured)).status).toBe(409);
    }
  });

  it("grants the Medialab migration only to its confirmed ID and email", async () => {
    const id = "usr_f26ae7acc0337df4";
    await env.DB.prepare("INSERT INTO users (id, email, created_at) VALUES (?, 'other@example.com', ?)").bind(id, Date.now()).run();
    const original = await billingRow(billingEnv, id);
    await env.DB.prepare(medialabMigration).run();
    expect((await billingRow(billingEnv, id)).trial_ends_at).toBe(original.trial_ends_at);
    await env.DB.prepare("UPDATE users SET email = 'team.mediapath@gmail.com' WHERE id = ?").bind(id).run();
    const unaffected = await billingRow(billingEnv, accountId);
    await env.DB.prepare(medialabMigration).run();
    const updated = await billingRow(billingEnv, id);
    const expected = new Date(updated.trial_started_at); expected.setUTCFullYear(expected.getUTCFullYear() + 3);
    expect(updated.trial_ends_at).toBe(expected.getTime());
    expect((await billingRow(billingEnv, accountId)).trial_ends_at).toBe(unaffected.trial_ends_at);
    const grant = unlimitedMigration.slice(unlimitedMigration.indexOf("UPDATE account_billing"));
    await env.DB.prepare("UPDATE users SET email = 'other@example.com' WHERE id = ?").bind(id).run();
    await env.DB.prepare(grant).run();
    expect((await billingRow(billingEnv, id)).unlimited).toBe(0);
    await env.DB.prepare("UPDATE users SET email = 'team.mediapath@gmail.com' WHERE id = ?").bind(id).run();
    await env.DB.prepare(grant).run();
    expect((await billingRow(billingEnv, id)).unlimited).toBe(1);
    expect((await billingRow(billingEnv, accountId)).unlimited).toBe(0);
    expect((await billingStatus(billingEnv, id)).unlimited).toBe(true);
  });

  it("corrects delayed rollout trials without resetting new accounts, subscribers or courtesy overrides", async () => {
    const now = Date.now();
    const oldStart = now - 30 * 86400_000;
    for (const [suffix, days, subscribed, cohort] of [
      ["existing", 14, false, true], ["new", 14, false, false],
      ["courtesy", 1095, false, true], ["paid", 14, true, true],
    ] as const) {
      const id = `usr_rollout_${suffix}`;
      await env.DB.prepare("INSERT INTO users (id, email, created_at) VALUES (?, ?, ?)")
        .bind(id, `${suffix}@rollout.example.com`, oldStart).run();
      await env.DB.prepare(`INSERT INTO account_billing
        (account_id, trial_started_at, trial_ends_at, stripe_subscription_id) VALUES (?, ?, ?, ?)`)
        .bind(id, oldStart, oldStart + days * 86400_000, subscribed ? "sub_rollout" : null).run();
      if (cohort) await env.DB.prepare("INSERT INTO billing_rollout_accounts (account_id) VALUES (?)").bind(id).run();
    }
    const result = await env.DB.prepare(resetRolloutTrials).all<{ account_id: string; trial_started_at: number; trial_ends_at: number }>();
    expect(result.results).toHaveLength(1);
    expect(result.results[0].account_id).toBe("usr_rollout_existing");
    expect(result.results[0].trial_started_at).toBeGreaterThanOrEqual(now - 1000);
    expect(result.results[0].trial_ends_at - result.results[0].trial_started_at).toBe(14 * 86400_000);
    for (const suffix of ["new", "courtesy", "paid"]) {
      const row = await billingRow(billingEnv, `usr_rollout_${suffix}`);
      expect(row.trial_started_at).toBe(oldStart);
    }
  });

  it("bounds billing-email scans and resumes with a durable cursor across invocations", async () => {
    await env.DB.prepare("UPDATE users SET email_verified = 0").run();
    const now = Date.now();
    await env.DB.batch(Array.from({ length: BILLING_EMAIL_BATCH_SIZE + 1 }, (_, i) =>
      env.DB.prepare("INSERT INTO users (id, email, email_verified, created_at) VALUES (?, ?, 1, ?)")
        .bind(`usr_batch_${String(i).padStart(3, "0")}`, `batch-${i}@example.com`, now)));
    // Every account emits both a trial event and an overage event: the largest event set.
    await env.DB.batch(Array.from({ length: BILLING_EMAIL_BATCH_SIZE + 1 }, (_, i) =>
      env.DB.prepare("INSERT INTO billing_usage (account_id, period, clicks) VALUES (?, ?, ?)")
        .bind(`usr_batch_${String(i).padStart(3, "0")}`, new Date(now).toISOString().slice(0, 7), 5_000_001)));
    const mailEnv = { ...billingEnv, BENTO_SITE_UUID: "test-site", BENTO_PUBLISHABLE_KEY: "test-public", BENTO_SECRET_KEY: "test-secret" };
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ results: 1 }));
    const prepare = vi.spyOn(env.DB, "prepare");
    const run = async () => {
      const before = prepare.mock.calls.length;
      await billingEmails(mailEnv, now);
      expect(prepare.mock.calls.length - before).toBeLessThanOrEqual(BILLING_EMAIL_QUERY_BUDGET);
      return env.DB.prepare("SELECT cursor, lease_token FROM billing_email_progress WHERE id = 1")
        .first<{ cursor: string; lease_token: string | null }>();
    };
    expect(await run()).toMatchObject({ cursor: "usr_batch_002", lease_token: null });
    expect(fetch).toHaveBeenCalledTimes(6);
    let completed = false;
    for (let i = 0; i < BILLING_EMAIL_BATCH_SIZE; i++) {
      if ((await run())?.cursor === "") { completed = true; break; }
    }
    expect(completed).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(2 * (BILLING_EMAIL_BATCH_SIZE + 1));
    // A full second sweep claims no already-delivered events, under the same budget.
    for (let i = 0; i < BILLING_EMAIL_BATCH_SIZE; i++) {
      if ((await run())?.cursor === "") break;
    }
    expect(fetch).toHaveBeenCalledTimes(2 * (BILLING_EMAIL_BATCH_SIZE + 1));
    // The scan writes one page of accounts per invocation. GitHub runners have
    // exceeded the default 5s limit without the assertions failing.
  }, 20_000);

  it("rejects unsigned webhooks, invalid plans and cross-origin checkout", async () => {
    const configured = { ...billingEnv, STRIPE_SECRET_KEY: "sk_test_fake", STRIPE_WEBHOOK_SECRET: "whsec_fake" };
    expect((await call("/api/billing/webhook", { method: "POST", body: "{}" }, configured)).status).toBe(400);
    expect((await call("/api/billing/checkout", { method: "POST", body: JSON.stringify({ plan: "unknown" }) }, configured)).status).toBe(400);
    expect((await call("/api/billing/checkout", { method: "POST", headers: { Origin: "https://attacker.example" }, body: "{}" }, configured)).status).toBe(403);
  });

  it("creates a Stripe customer asynchronously on registration without blocking signup on Stripe failures", async () => {
    const stripeCalls: Array<{ url: string; method: string; body: string; idempotencyKey: string | null }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes("api.stripe.com/v1/customers")) {
        const headers = new Headers(init?.headers);
        stripeCalls.push({
          url,
          method: init?.method ?? "GET",
          body: String(init?.body ?? ""),
          idempotencyKey: headers.get("idempotency-key"),
        });
        if (String(init?.body ?? "").includes("fail-stripe%40example.com")) {
          return new Response("upstream unavailable", { status: 500 });
        }
        return Response.json({ id: "cus_async_signup" });
      }
      return Response.json({ results: 1 });
    });

    const configured: Env = { ...billingEnv, STRIPE_SECRET_KEY: "sk_test_fake" };
    const register = async (email: string, name: string, bindings: Env) => {
      const ctx = createExecutionContext();
      const response = await worker.fetch(
        new Request("http://localhost/api/auth/register", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email, password: "password1234", name }),
        }),
        bindings,
        ctx,
      );
      await waitOnExecutionContext(ctx);
      return response;
    };

    const okRes = await register("async-signup@example.com", "A".repeat(300), configured);
    expect(okRes.status).toBe(201);
    const okUser = (await okRes.json<{ user: { id: string } }>()).user;
    const okBilling = await env.DB
      .prepare("SELECT stripe_customer_id FROM account_billing WHERE account_id = ?")
      .bind(okUser.id)
      .first<{ stripe_customer_id: string | null }>();
    expect(okBilling?.stripe_customer_id).toBe("cus_async_signup");
    expect(stripeCalls).toHaveLength(1);
    const params = new URLSearchParams(stripeCalls[0].body);
    expect(params.get("email")).toBe("async-signup@example.com");
    expect(params.get("name")).toBe("A".repeat(256));
    expect(params.get("metadata[capve_account_id]")).toBe(okUser.id);
    expect(stripeCalls[0].idempotencyKey).toBe(`capve-customer-${okUser.id}`);

    // A Stripe error in waitUntil must never fail registration.
    const failRes = await register("fail-stripe@example.com", "Fail User", configured);
    expect(failRes.status).toBe(201);
    const failUser = (await failRes.json<{ user: { id: string } }>()).user;
    const failBilling = await env.DB
      .prepare("SELECT stripe_customer_id FROM account_billing WHERE account_id = ?")
      .bind(failUser.id)
      .first<{ stripe_customer_id: string | null }>();
    expect(failBilling?.stripe_customer_id).toBeNull();

    // When billing is disabled, registration must not contact Stripe.
    const beforeDisabled = stripeCalls.length;
    const disabledRes = await register("selfhosted@example.com", "Self Hosted", {
      ...configured,
      BILLING_ENABLED: "false",
    });
    expect(disabledRes.status).toBe(201);
    expect(stripeCalls.length).toBe(beforeDisabled);
  });

  it("backfills missing Stripe customers, reuses existing matches, and handles invalid legacy emails", async () => {
    const now = Date.now();
    // Clean up any leftover unsynced rows from earlier tests so our batch is deterministic.
    await env.DB.prepare("UPDATE account_billing SET stripe_customer_id = 'cus_existing_other' WHERE stripe_customer_id IS NULL").run();
    await env.DB.prepare(`INSERT OR IGNORE INTO account_billing (account_id, trial_started_at, trial_ends_at, stripe_customer_id)
      SELECT id, created_at, created_at + 1209600000, 'cus_existing_other' FROM users`).run();

    await env.DB.batch([
      env.DB.prepare("INSERT INTO users (id, email, name, email_verified, created_at) VALUES (?, ?, ?, 0, ?)")
        .bind("usr_sync_legacy", "operator@instance", null, now),
      env.DB.prepare("INSERT INTO users (id, email, name, email_verified, created_at) VALUES (?, ?, ?, 0, ?)")
        .bind("usr_sync_legacy_existing", "legacy-existing@instance", null, now + 1),
      env.DB.prepare("INSERT INTO users (id, email, name, email_verified, created_at) VALUES (?, ?, ?, 1, ?)")
        .bind("usr_sync_existing", "already-in-stripe@example.com", "Existing", now + 2),
      env.DB.prepare("INSERT INTO users (id, email, name, email_verified, created_at) VALUES (?, ?, ?, 0, ?)")
        .bind("usr_sync_bad_tld", "probe@blockaid.invalid", null, now + 3),
      env.DB.prepare("INSERT INTO users (id, email, name, email_verified, created_at) VALUES (?, ?, ?, 1, ?)")
        .bind("usr_sync_fresh", "fresh-backfill@example.com", "Fresh User", now + 4),
    ]);

    const createdRequests: Array<{ body: string; idempotencyKey: string | null }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/v1/customers/search" && (init?.method ?? "GET") === "GET") {
        if (url.searchParams.get("query")?.includes("usr_sync_legacy_existing")) {
          return Response.json({
            data: [{ id: "cus_reused_noemail", created: 90, metadata: { capve_account_id: "usr_sync_legacy_existing" } }],
          });
        }
        return Response.json({ data: [] });
      }
      if (url.pathname === "/v1/customers" && (init?.method ?? "GET") === "GET") {
        if (url.searchParams.get("email") === "already-in-stripe@example.com") {
          return Response.json({
            data: [{ id: "cus_reused_1", created: 100, metadata: { capve_account_id: "usr_sync_existing" } }],
          });
        }
        return Response.json({ data: [] });
      }
      if (url.pathname === "/v1/customers" && init?.method === "POST") {
        const body = String(init.body ?? "");
        const idempotencyKey = new Headers(init.headers).get("idempotency-key");
        createdRequests.push({ body, idempotencyKey });
        const params = new URLSearchParams(body);
        if (params.get("email") === "probe@blockaid.invalid") {
          return Response.json(
            { error: { type: "invalid_request_error", param: "email", message: "Invalid email address" } },
            { status: 400 },
          );
        }
        return Response.json({ id: `cus_for_${params.get("metadata[capve_account_id]")}` });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const configured: Env = { ...billingEnv, STRIPE_SECRET_KEY: "sk_test_fake" };
    const result = await syncMissingStripeCustomers(configured, 10);
    expect(result).toMatchObject({ synced: 5, failed: 0 });

    const rows = await env.DB
      .prepare("SELECT account_id, stripe_customer_id FROM account_billing WHERE account_id IN (?, ?, ?, ?, ?) ORDER BY account_id")
      .bind("usr_sync_legacy", "usr_sync_legacy_existing", "usr_sync_existing", "usr_sync_bad_tld", "usr_sync_fresh")
      .all<{ account_id: string; stripe_customer_id: string | null }>();
    expect(rows.results).toEqual([
      { account_id: "usr_sync_bad_tld", stripe_customer_id: "cus_for_usr_sync_bad_tld" },
      { account_id: "usr_sync_existing", stripe_customer_id: "cus_reused_1" },
      { account_id: "usr_sync_fresh", stripe_customer_id: "cus_for_usr_sync_fresh" },
      { account_id: "usr_sync_legacy", stripe_customer_id: "cus_for_usr_sync_legacy" },
      { account_id: "usr_sync_legacy_existing", stripe_customer_id: "cus_reused_noemail" },
    ]);

    // Legacy invalid email never sent an email param to Stripe, and .invalid retried without email using -noemail key.
    const legacyCall = createdRequests.find((r) => r.idempotencyKey === "capve-customer-usr_sync_legacy-noemail");
    expect(legacyCall).toBeDefined();
    expect(new URLSearchParams(legacyCall!.body).has("email")).toBe(false);
    const badTldFallback = createdRequests.find((r) => r.idempotencyKey === "capve-customer-usr_sync_bad_tld-noemail");
    expect(badTldFallback).toBeDefined();
    expect(new URLSearchParams(badTldFallback!.body).has("email")).toBe(false);

    // Calling ensureStripeCustomer again is a no-op once persisted.
    const beforeAgain = createdRequests.length;
    expect(await ensureStripeCustomer(configured, "usr_sync_fresh")).toBe("cus_for_usr_sync_fresh");
    expect(createdRequests.length).toBe(beforeAgain);

    // Search failure must abort reconciliation instead of creating a duplicate customer.
    await env.DB
      .prepare("INSERT INTO users (id, email, name, email_verified, created_at) VALUES (?, ?, ?, 0, ?)")
      .bind("usr_sync_search_err", "search-fail@instance", null, now + 5)
      .run();
    const beforeSearchErr = createdRequests.length;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/v1/customers/search") {
        return new Response("search unavailable", { status: 503 });
      }
      if (url.pathname === "/v1/customers" && init?.method === "POST") {
        createdRequests.push({ body: String(init.body ?? ""), idempotencyKey: null });
        return Response.json({ id: "cus_should_not_create" });
      }
      return Response.json({ data: [] });
    });
    expect(await syncMissingStripeCustomers(configured, 10)).toMatchObject({ synced: 0, failed: 1 });
    expect(createdRequests.length).toBe(beforeSearchErr);
  });

  it("reconciles an existing Stripe customer during checkout instead of creating a duplicate", async () => {
    await env.DB
      .prepare("UPDATE account_billing SET stripe_customer_id = NULL, stripe_subscription_id = NULL, subscription_status = NULL WHERE account_id = ?")
      .bind(accountId)
      .run();
    await env.DB.prepare("DELETE FROM billing_checkouts WHERE account_id = ?").bind(accountId).run();
    const configured = { ...billingEnv, STRIPE_SECRET_KEY: "sk_test_fake", STRIPE_PRICE_STARTER: "price_starter" };
    let createCalls = 0;
    let checkoutCustomer: string | null = null;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/v1/customers" && (init?.method ?? "GET") === "GET") {
        return Response.json({
          data: [{ id: "cus_reconciled_checkout", created: 100, metadata: { capve_account_id: accountId } }],
        });
      }
      if (url.pathname === "/v1/customers" && init?.method === "POST") {
        createCalls++;
        return Response.json({ id: "cus_duplicate" });
      }
      if (url.pathname === "/v1/subscriptions") return Response.json({ data: [] });
      if (url.pathname === "/v1/checkout/sessions" && init?.method === "POST") {
        checkoutCustomer = new URLSearchParams(String(init.body ?? "")).get("customer");
        return Response.json({ id: "cs_reconciled", url: "https://checkout.stripe.com/reconciled", status: "open" });
      }
      return Response.json({ data: [] });
    });

    const response = await call("/api/billing/checkout", { method: "POST", body: JSON.stringify({ plan: "starter" }) }, configured);
    expect(response.status).toBe(200);
    expect(createCalls).toBe(0);
    expect(checkoutCustomer).toBe("cus_reconciled_checkout");
  });

  it("rotates failed accounts out of the backfill batch so later accounts are not starved", async () => {
    const now = Date.now();
    await env.DB.prepare("UPDATE account_billing SET stripe_customer_id = 'cus_existing_other' WHERE stripe_customer_id IS NULL").run();
    await env.DB.prepare(`INSERT OR IGNORE INTO account_billing (account_id, trial_started_at, trial_ends_at, stripe_customer_id)
      SELECT id, created_at, created_at + 1209600000, 'cus_existing_other' FROM users`).run();

    await env.DB.batch([
      env.DB.prepare("INSERT INTO users (id, email, name, email_verified, created_at) VALUES (?, ?, ?, 1, ?)")
        .bind("usr_rot_fail", "rot-fail@example.com", "Rot Fail", now),
      env.DB.prepare("INSERT INTO users (id, email, name, email_verified, created_at) VALUES (?, ?, ?, 1, ?)")
        .bind("usr_rot_ok", "rot-ok@example.com", "Rot Ok", now + 1),
    ]);

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if ((url.pathname === "/v1/customers" || url.pathname === "/v1/customers/search") && (init?.method ?? "GET") === "GET") {
        return Response.json({ data: [] });
      }
      if (url.pathname === "/v1/customers" && init?.method === "POST") {
        const params = new URLSearchParams(String(init?.body ?? ""));
        if (params.get("email") === "rot-fail@example.com") {
          return new Response("upstream unavailable", { status: 500 });
        }
        return Response.json({ id: `cus_for_${params.get("metadata[capve_account_id]")}` });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const configured: Env = { ...billingEnv, STRIPE_SECRET_KEY: "sk_test_fake" };
    // Batch size 1: first tick fails on usr_rot_fail and rotates it behind untouched accounts.
    expect(await syncMissingStripeCustomers(configured, 1)).toMatchObject({ synced: 0, failed: 1 });
    // Second tick must pick usr_rot_ok instead of retrying usr_rot_fail indefinitely.
    expect(await syncMissingStripeCustomers(configured, 1)).toMatchObject({ synced: 1, failed: 0 });
    const okRow = await env.DB
      .prepare("SELECT stripe_customer_id FROM account_billing WHERE account_id = ?")
      .bind("usr_rot_ok")
      .first<{ stripe_customer_id: string | null }>();
    expect(okRow?.stripe_customer_id).toBe("cus_for_usr_rot_ok");
  });

  it("keeps combined Stripe backfill and billing-email cron within the 50-query Workers Free budget", async () => {
    const now = Date.now();
    await env.DB.prepare("UPDATE account_billing SET stripe_customer_id = 'cus_existing_other' WHERE stripe_customer_id IS NULL").run();
    await env.DB.prepare(`INSERT OR IGNORE INTO account_billing (account_id, trial_started_at, trial_ends_at, stripe_customer_id)
      SELECT id, created_at, created_at + 1209600000, 'cus_existing_other' FROM users`).run();
    await env.DB.prepare("UPDATE billing_email_progress SET cursor = '', lease_token = NULL, lease_until = 0 WHERE id = 1").run();

    // Seed 15 unsynced verified accounts (more than one batch) with no account_billing rows yet.
    await env.DB.batch(
      Array.from({ length: 15 }, (_, i) =>
        env.DB
          .prepare("INSERT INTO users (id, email, name, email_verified, created_at) VALUES (?, ?, ?, 1, ?)")
          .bind(`usr_budget_${String(i).padStart(2, "0")}`, `budget-${i}@example.com`, `Budget ${i}`, now + i),
      ),
    );

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if ((url.pathname === "/v1/customers" || url.pathname === "/v1/customers/search") && (init?.method ?? "GET") === "GET") {
        return Response.json({ data: [] });
      }
      if (url.pathname === "/v1/customers" && init?.method === "POST") {
        const params = new URLSearchParams(String(init?.body ?? ""));
        return Response.json({ id: `cus_budget_${params.get("metadata[capve_account_id]")}` });
      }
      return Response.json({ results: 1 });
    });

    const combinedEnv: Env = {
      ...billingEnv,
      STRIPE_SECRET_KEY: "sk_test_fake",
      BENTO_SITE_UUID: "test-site",
      BENTO_PUBLISHABLE_KEY: "test-public",
      BENTO_SECRET_KEY: "test-secret",
    };

    const prepare = vi.spyOn(env.DB, "prepare");
    const before = prepare.mock.calls.length;
    await runBillingCron(combinedEnv, now);
    const firstQueries = prepare.mock.calls.length - before;
    expect(firstQueries).toBeLessThanOrEqual(BILLING_EMAIL_QUERY_BUDGET);

    const syncedAfterFirst = await env.DB
      .prepare("SELECT COUNT(*) AS count FROM account_billing WHERE account_id LIKE 'usr_budget_%' AND stripe_customer_id IS NOT NULL")
      .first<{ count: number }>();
    expect(syncedAfterFirst?.count).toBe(10);

    // Second invocation syncs the remaining 5 accounts and still stays within 50 queries.
    const beforeSecond = prepare.mock.calls.length;
    await runBillingCron(combinedEnv, now);
    expect(prepare.mock.calls.length - beforeSecond).toBeLessThanOrEqual(BILLING_EMAIL_QUERY_BUDGET);

    const syncedAfterSecond = await env.DB
      .prepare("SELECT COUNT(*) AS count FROM account_billing WHERE account_id LIKE 'usr_budget_%' AND stripe_customer_id IS NOT NULL")
      .first<{ count: number }>();
    expect(syncedAfterSecond?.count).toBe(15);

    // Stop starting new Stripe accounts once the per-run wall-clock deadline has elapsed.
    await env.DB
      .prepare("INSERT INTO users (id, email, name, email_verified, created_at) VALUES (?, ?, ?, 1, ?)")
      .bind("usr_budget_deadline", "deadline@example.com", "Deadline", now + 99)
      .run();
    expect(await syncMissingStripeCustomers(combinedEnv, 10, 32, 0)).toMatchObject({ synced: 0, failed: 0 });
  });

  it("checks out Test, Starter and Pro and refuses the retired Starter price", async () => {
    await env.DB.prepare("DELETE FROM billing_checkouts WHERE account_id = ?").bind(accountId).run();
    await env.DB.prepare("UPDATE account_billing SET stripe_customer_id = 'cus_plans', stripe_subscription_id = NULL, subscription_status = NULL WHERE account_id = ?").bind(accountId).run();
    const configured = { ...billingEnv, STRIPE_SECRET_KEY: "sk_test_fake", STRIPE_PRICE_TEST: "price_test", STRIPE_PRICE_STARTER: "price_starter", STRIPE_PRICE_PRO: "price_pro" };
    expect((await billingStatus(configured, accountId)).checkoutReady).toBe(true);
    const legacy = { ...configured, STRIPE_PRICE_STARTER: "price_1UUFc0Pth1byRSsbw73wF7yf" };
    expect((await billingStatus(legacy, accountId)).checkoutReady).toBe(false);
    const prices: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes("/expire")) return Response.json({ id: "cs", status: "expired" });
      if (url.includes("/checkout/sessions/") && (init?.method ?? "GET") === "GET") {
        return Response.json({ id: "cs", status: "open", url: "https://checkout.stripe.com/open", subscription: null });
      }
      if (url.includes("/subscriptions")) return Response.json({ data: [] });
      if (url.includes("/checkout/sessions") && init?.method === "POST") {
        prices.push(new URLSearchParams(String(init.body)).get("line_items[0][price]") ?? "");
        return Response.json({ id: `cs_${prices.length}`, url: "https://checkout.stripe.com/new", status: "open" });
      }
      return Response.json({ data: [] });
    });
    for (const plan of ["test", "starter", "pro"] as const) {
      const response = await call("/api/billing/checkout", { method: "POST", body: JSON.stringify({ plan }) }, configured);
      expect(response.status, plan).toBe(200);
    }
    expect(prices).toEqual(["price_test", "price_starter", "price_pro"]);
    expect((await call("/api/billing/checkout", { method: "POST", body: JSON.stringify({ plan: "starter" }) }, legacy)).status).toBe(503);
    const previous = {
      ...configured,
      STRIPE_PRICE_STARTER: "price_1UlSbgPth1byRSsbuyKd1V3E",
      STRIPE_PRICE_PRO: "price_1UlSbiPth1byRSsblnLlteth",
    };
    expect((await billingStatus(previous, accountId)).checkoutReady).toBe(false);
    expect((await call("/api/billing/checkout", { method: "POST", body: JSON.stringify({ plan: "starter" }) }, previous)).status).toBe(503);
    expect((await call("/api/billing/checkout", { method: "POST", body: JSON.stringify({ plan: "pro" }) }, previous)).status).toBe(503);
  });

  it("maps Test, Starter, Pro and the retired Starter price on subscription webhooks", async () => {
    await env.DB.prepare(`UPDATE account_billing SET stripe_customer_id = 'cus_plans3', stripe_subscription_id = NULL,
      subscription_status = NULL, trial_ends_at = 1, stripe_event_created = 0 WHERE account_id = ?`).bind(accountId).run();
    const configured = { ...billingEnv, STRIPE_SECRET_KEY: "sk_test_fake", STRIPE_WEBHOOK_SECRET: "whsec_test",
      STRIPE_PRICE_TEST: "price_test", STRIPE_PRICE_STARTER: "price_starter_49", STRIPE_PRICE_PRO: "price_pro" };
    const cases = [
      ["price_test", "test", 1_000_000],
      ["price_starter_49", "starter", 5_000_000],
      ["price_pro", "pro", 60_000_000],
      ["price_1UUFc0Pth1byRSsbw73wF7yf", "starter", 5_000_000],
      ["price_1UlSbgPth1byRSsbuyKd1V3E", "starter", 5_000_000],
      ["price_1UlSbhPth1byRSsbRTeL48dw", "starter", 5_000_000],
      ["price_1UlSbiPth1byRSsblnLlteth", "pro", 60_000_000],
      ["price_1UlSbjPth1byRSsbFkWSVtLg", "pro", 60_000_000],
      ["price_1UUFcCPth1byRSsbOwrw6lvS", "pro", 60_000_000],
    ] as const;
    let created = 1000;
    for (const [priceId, plan, limit] of cases) {
      created += 1;
      const subscription = { id: "sub_plans", object: "subscription", customer: "cus_plans3", status: "active", trial_end: null,
        items: { data: [{ price: { id: priceId }, current_period_end: Math.floor(Date.now() / 1000) + 86400 }] } };
      vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json(subscription));
      const payload = JSON.stringify({ id: `evt_plans_${created}`, object: "event", created, type: "customer.subscription.updated", data: { object: subscription } });
      const signature = await new Stripe("sk_test_fake").webhooks.generateTestHeaderStringAsync({ payload, secret: "whsec_test", cryptoProvider: Stripe.createSubtleCryptoProvider() });
      expect((await call("/api/billing/webhook", { method: "POST", headers: { "stripe-signature": signature }, body: payload }, configured)).status).toBe(200);
      const status = await billingStatus(configured, accountId);
      expect(status.plan).toBe(plan);
      expect(status.clickLimit).toBe(limit);
      expect(status.reportsAllowed).toBe(true);
      vi.restoreAllMocks();
    }
    created += 1;
    const unknown = { id: "sub_plans", object: "subscription", customer: "cus_plans3", status: "active", trial_end: null,
      items: { data: [{ price: { id: "price_unknown" }, current_period_end: Math.floor(Date.now() / 1000) + 86400 }] } };
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json(unknown));
    const payload = JSON.stringify({ id: `evt_plans_${created}`, object: "event", created, type: "customer.subscription.updated", data: { object: unknown } });
    const signature = await new Stripe("sk_test_fake").webhooks.generateTestHeaderStringAsync({ payload, secret: "whsec_test", cryptoProvider: Stripe.createSubtleCryptoProvider() });
    expect((await call("/api/billing/webhook", { method: "POST", headers: { "stripe-signature": signature }, body: payload }, configured)).status).toBe(200);
    const locked = await billingStatus(configured, accountId);
    expect(locked.reportsAllowed).toBe(false);
    expect(locked.subscriptionStatus).toBe("unrecognized_price");
    expect(locked.plan).toBe("pro");
  });
});
