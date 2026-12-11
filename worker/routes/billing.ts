import { Hono } from "hono";
import Stripe from "stripe";
import { isBillingInterval, isPlanId, type BillingInterval, type PlanId } from "../../shared/billing";
import type { Env } from "../types";
import { requireUser, resolveIdentity } from "../lib/access";
import { billingRow, billingStatus } from "../lib/billing";
import { ensureStripeCustomer, stripeClient } from "../lib/stripe-customer";

export { stripeClient };

const billing = new Hono<{ Bindings: Env }>();
billing.get("/", async (c) => {
  const session = await requireUser(c);
  if (!session) return c.json({ error: "Unauthorized" }, 401);
  c.header("Cache-Control", "no-store");
  return c.json(await billingStatus(c.env, session.account_id));
});

billing.use("/checkout", ownerOnly);
billing.use("/portal", ownerOnly);
async function ownerOnly(c: import("hono").Context<{ Bindings: Env }>, next: import("hono").Next) {
  const session = await requireUser(c);
  const identity = await resolveIdentity(c);
  if (!session || !identity) return c.json({ error: "Sign in to manage billing" }, 401);
  if (session.role !== "owner" || session.impersonating || identity.id !== session.account_id)
    return c.json({ error: "Only the account owner can manage billing" }, 403);
  if (!identity.email_verified) return c.json({ error: "Verify your email before subscribing" }, 403);
  const origin = c.req.header("origin");
  if (origin && origin !== new URL(c.env.APP_URL).origin) return c.json({ error: "Invalid origin" }, 403);
  if (c.env.BILLING_ENABLED !== "true" || !c.env.STRIPE_SECRET_KEY)
    return c.json({ error: "Billing is not enabled on this install" }, 503);
  await next();
}

function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === name) {
      try {
        const val = decodeURIComponent(part.slice(idx + 1).trim());
        if (/^[a-zA-Z0-9._-]{1,128}$/.test(val)) return val;
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

function parseCheckoutMetadata(raw: string | null | undefined, fallbackAccountId: string): Record<string, string> {
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === "string") out[k] = v;
        }
        if (out.capve_account_id) return out;
      }
    } catch {
      // Fall back to account id only.
    }
  }
  return { capve_account_id: fallbackAccountId };
}

function resolvePriceId(env: Env, plan: PlanId, interval: BillingInterval): string | undefined {
  if (interval === "year") {
    return plan === "starter" ? env.STRIPE_PRICE_STARTER_ANNUAL : env.STRIPE_PRICE_PRO_ANNUAL;
  }
  return plan === "starter" ? env.STRIPE_PRICE_STARTER : env.STRIPE_PRICE_PRO;
}

function planForStripePrice(env: Env, priceId: string | undefined): PlanId | null {
  if (!priceId) return null;
  if ([env.STRIPE_PRICE_STARTER, env.STRIPE_PRICE_STARTER_ANNUAL, env.STRIPE_PRICE_STARTER_LEGACY].includes(priceId)) {
    return "starter";
  }
  if ([env.STRIPE_PRICE_PRO, env.STRIPE_PRICE_PRO_ANNUAL, env.STRIPE_PRICE_PRO_LEGACY].includes(priceId)) {
    return "pro";
  }
  return null;
}

billing.post("/checkout", async (c) => {
  const session = await requireUser(c);
  if (!session) return c.json({ error: "Unauthorized" }, 401);
  const body: unknown = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object" || !("plan" in body) || !isPlanId(body.plan))
    return c.json({ error: "Choose a valid plan" }, 400);
  const rawInterval = "interval" in body ? (body as { interval?: unknown }).interval : undefined;
  if (rawInterval !== undefined && !isBillingInterval(rawInterval))
    return c.json({ error: "Choose a valid billing interval" }, 400);
  const interval: BillingInterval = rawInterval ?? "month";
  const priceId = resolvePriceId(c.env, body.plan, interval);
  if (!priceId) return c.json({ error: "This plan is not configured yet" }, 503);
  const planKey = interval === "year" ? `${body.plan}:year` : body.plan;
  const row = await billingRow(c.env, session.account_id);
  if (row.stripe_subscription_id && !["canceled", "incomplete_expired"].includes(row.subscription_status ?? ""))
    return c.json({ error: "Use Manage subscription to change your existing plan" }, 409);
  const stripe = stripeClient(c.env);
  const customer = await ensureStripeCustomer(c.env, session.account_id, { checkExisting: true });
  // Stripe can have a subscription before its webhook reaches D1.
  const subscriptions = await stripe.subscriptions.list({ customer, status: "all", limit: 100 });
  if (subscriptions.data.some((sub) => !["canceled", "incomplete_expired"].includes(sub.status)))
    return c.json({ error: "A subscription already exists. Use Manage subscription." }, 409);
  type CheckoutRow = {
    request_id: string;
    plan: string;
    trial_end: number | null;
    expires_at: number;
    session_id: string | null;
    metadata_json?: string | null;
  };
  let attempt = await c.env.DB.prepare("SELECT * FROM billing_checkouts WHERE account_id = ?")
    .bind(session.account_id).first<CheckoutRow>();
  if (attempt?.session_id) {
    const previous = await stripe.checkout.sessions.retrieve(attempt.session_id, { expand: ["line_items"] });
    const previousSubscription = typeof previous.subscription === "string" ? previous.subscription : previous.subscription?.id;
    const ended = previousSubscription === row.stripe_subscription_id &&
      ["canceled", "incomplete_expired"].includes(row.subscription_status ?? "");
    if (previous.status === "complete" && !ended)
      return c.json({ error: "Payment received. Waiting for Stripe confirmation." }, 409);
    const previousPriceId = previous.line_items?.data?.[0]?.price?.id;
    if (previous.status === "open" && attempt.plan === planKey && previousPriceId === priceId)
      return c.json({ url: previous.url });
    if (previous.status === "open") await stripe.checkout.sessions.expire(previous.id);
    await c.env.DB.prepare("DELETE FROM billing_checkouts WHERE account_id = ? AND request_id = ?")
      .bind(session.account_id, attempt.request_id).run();
    attempt = null;
  }
  if (attempt && attempt.expires_at <= Date.now()) {
    await c.env.DB.prepare("DELETE FROM billing_checkouts WHERE account_id = ? AND request_id = ?")
      .bind(session.account_id, attempt.request_id).run();
    attempt = null;
  }
  // If a prior attempt lost its Stripe response (session_id IS NULL) and the user switches
  // plan or interval, check Stripe for an already-created session so we can expire an open
  // one before switching; if Stripe is still failing or no session is found yet, preserve
  // the reservation so the existing 409 idempotency guard stays intact.
  if (attempt && !attempt.session_id && attempt.plan !== planKey) {
    try {
      const endedSubs = new Set(
        subscriptions.data
          .filter((sub) => ["canceled", "incomplete_expired"].includes(sub.status))
          .map((sub) => sub.id),
      );
      if (row.stripe_subscription_id && ["canceled", "incomplete_expired"].includes(row.subscription_status ?? "")) {
        endedSubs.add(row.stripe_subscription_id);
      }
      const existingSessions = await stripe.checkout.sessions.list({ customer, limit: 10 });
      // Check for any unconfirmed completed checkout before expiring open sessions.
      for (const prev of existingSessions.data) {
        const prevSub = typeof prev.subscription === "string" ? prev.subscription : prev.subscription?.id;
        const ended = prevSub ? endedSubs.has(prevSub) : false;
        if (prev.status === "complete" && !ended)
          return c.json({ error: "Payment received. Waiting for Stripe confirmation." }, 409);
      }
      let expiredOpen = false;
      for (const prev of existingSessions.data) {
        if (prev.status === "open") {
          await stripe.checkout.sessions.expire(prev.id);
          expiredOpen = true;
        }
      }
      if (expiredOpen) {
        await c.env.DB.prepare("DELETE FROM billing_checkouts WHERE account_id = ? AND request_id = ? AND session_id IS NULL")
          .bind(session.account_id, attempt.request_id).run();
        attempt = null;
      }
    } catch {
      // Keep the reservation intact and let the 409 guard below handle it.
    }
  }
  const now = Date.now();
  const cookieHeader = c.req.header("cookie");
  const datafastVisitorId = readCookie(cookieHeader, "datafast_visitor_id");
  const datafastSessionId = readCookie(cookieHeader, "datafast_session_id");
  const initialMetadata: Record<string, string> = {
    capve_account_id: session.account_id,
    ...(datafastVisitorId ? { datafast_visitor_id: datafastVisitorId } : {}),
    ...(datafastSessionId ? { datafast_session_id: datafastSessionId } : {}),
  };
  await c.env.DB.prepare(`INSERT OR IGNORE INTO billing_checkouts
    (account_id, request_id, plan, trial_end, expires_at, metadata_json) VALUES (?, ?, ?, ?, ?, ?)`)
    .bind(session.account_id, crypto.randomUUID(), planKey,
      row.trial_ends_at > now ? Math.max(Math.ceil(row.trial_ends_at / 1000), Math.ceil(now / 1000) + 48 * 3600 + 60) : null,
      now + 24 * 3600_000, JSON.stringify(initialMetadata)).run();
  attempt = await c.env.DB.prepare("SELECT * FROM billing_checkouts WHERE account_id = ?")
    .bind(session.account_id).first<CheckoutRow>();
  if (!attempt || attempt.plan !== planKey) return c.json({ error: "Another checkout is opening. Try again shortly." }, 409);
  // Stripe limits subscription trials to 730 days. Longer courtesy trials stay in D1.
  if (attempt.trial_end && attempt.trial_end > Math.ceil(now / 1000) + 730 * 86400)
    return c.json({ error: "Your extended trial is already active. Subscribe closer to its end." }, 400);
  const automaticTax = c.env.STRIPE_AUTOMATIC_TAX === "true";
  const checkoutMetadata = parseCheckoutMetadata(attempt.metadata_json, session.account_id);
  let checkout: Stripe.Checkout.Session;
  try {
    checkout = await stripe.checkout.sessions.create({
      customer, mode: "subscription", client_reference_id: session.account_id,
      line_items: [{ price: priceId, quantity: 1 }],
      allow_promotion_codes: true,
      billing_address_collection: automaticTax ? "required" : "auto",
      ...(automaticTax ? { tax_id_collection: { enabled: true } } : {}),
      customer_update: { address: "auto", name: "auto" },
      automatic_tax: { enabled: automaticTax },
      metadata: checkoutMetadata,
      integration_identifier: `capve_checkout_${Array.from(attempt.request_id.replaceAll("-", "").slice(0, 8),
        (digit) => String.fromCharCode(97 + parseInt(digit, 16))).join("")}`,
      success_url: `${c.env.APP_URL}/app/billing?checkout=success`,
      cancel_url: `${c.env.APP_URL}/app/billing`,
      subscription_data: {
        billing_mode: { type: "flexible" },
        metadata: checkoutMetadata,
        ...(attempt.trial_end ? { trial_end: attempt.trial_end } : {}),
      },
    }, { idempotencyKey: `capve-checkout-${attempt.request_id}` });
  } catch (error) {
    // Only a definitive validation rejection is safe to abandon. A missing response
    // or server error may mean Stripe created the session; retain its retry key.
    if (error instanceof Stripe.errors.StripeInvalidRequestError && error.statusCode === 400) {
      await c.env.DB.prepare("DELETE FROM billing_checkouts WHERE account_id = ? AND request_id = ? AND session_id IS NULL")
        .bind(session.account_id, attempt.request_id).run();
      return c.json({ error: "Stripe rejected this checkout. Choose a plan and try again, or contact support." }, 400);
    }
    throw error;
  }
  await c.env.DB.prepare("UPDATE billing_checkouts SET session_id = ? WHERE account_id = ? AND request_id = ?")
    .bind(checkout.id, session.account_id, attempt.request_id).run();
  return c.json({ url: checkout.url });
});

billing.post("/portal", async (c) => {
  const session = await requireUser(c);
  if (!session) return c.json({ error: "Unauthorized" }, 401);
  const row = await billingRow(c.env, session.account_id);
  if (!row.stripe_customer_id) return c.json({ error: "No billing account yet" }, 400);
  const portal = await stripeClient(c.env).billingPortal.sessions.create({
    ...(c.env.STRIPE_PORTAL_CONFIGURATION ? { configuration: c.env.STRIPE_PORTAL_CONFIGURATION } : {}),
    customer: row.stripe_customer_id, return_url: `${c.env.APP_URL}/app/billing`,
  });
  return c.json({ url: portal.url });
});

billing.post("/webhook", async (c) => {
  if (!c.env.STRIPE_WEBHOOK_SECRET || !c.env.STRIPE_SECRET_KEY)
    return c.json({ error: "Webhook not configured" }, 503);
  const stripe = stripeClient(c.env);
  let event: Stripe.Event;
  try {
    event = await stripe.webhooks.constructEventAsync(
      await c.req.text(), c.req.header("stripe-signature") ?? "", c.env.STRIPE_WEBHOOK_SECRET,
      undefined, Stripe.createSubtleCryptoProvider(),
    );
  } catch {
    return c.json({ error: "Invalid Stripe signature" }, 400);
  }
  let subscriptionId: string | null = null;
  let eventCustomerId: string | null = null;
  const object = event.data.object;
  const idOf = (value: string | { id: string } | null): string | null =>
    typeof value === "string" ? value : value?.id ?? null;
  switch (event.type) {
    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.deleted": {
      const subscription = object as Stripe.Subscription;
      subscriptionId = subscription.id;
      eventCustomerId = idOf(subscription.customer);
      break;
    }
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded":
    case "checkout.session.async_payment_failed": {
      const checkout = object as Stripe.Checkout.Session;
      if (checkout.mode !== "subscription") return c.json({ received: true });
      subscriptionId = idOf(checkout.subscription);
      eventCustomerId = idOf(checkout.customer);
      break;
    }
    case "invoice.paid":
    case "invoice.payment_failed":
    case "invoice.payment_action_required":
    case "invoice.finalization_failed": {
      const invoice = object as Stripe.Invoice;
      subscriptionId = idOf(invoice.parent?.subscription_details?.subscription ?? null);
      eventCustomerId = idOf(invoice.customer);
      break;
    }
    default:
      return c.json({ received: true });
  }
  if (!subscriptionId || !eventCustomerId) return c.json({ received: true });
  const known = await c.env.DB.prepare("SELECT account_id, stripe_subscription_id, subscription_status, stripe_event_created, reconciliation_revision FROM account_billing WHERE stripe_customer_id = ?")
    .bind(eventCustomerId).first<{ account_id: string; stripe_subscription_id: string | null; subscription_status: string | null; stripe_event_created: number; reconciliation_revision: number }>();
  if (!known) return c.json({ received: true });
  // Retrieve current state: a paid invoice or Checkout completion alone never grants access.
  const sub = await stripe.subscriptions.retrieve(subscriptionId);
  if (idOf(sub.customer) !== eventCustomerId) return c.json({ error: "Subscription customer mismatch" }, 400);
  const item = sub.items.data[0];
  const plan = planForStripePrice(c.env, item?.price.id);
  // Never let events for an old subscription replace its successor.
  if (known.stripe_subscription_id && known.stripe_subscription_id !== sub.id &&
      !["canceled", "incomplete_expired"].includes(known.subscription_status ?? ""))
    return c.json({ received: true });
  const endsAt = sub.status === "trialing" ? sub.trial_end : item?.current_period_end;
  const subscriptionEvent = event.type.startsWith("customer.subscription.");
  const updated = await c.env.DB.prepare(`UPDATE account_billing SET
    plan = COALESCE(?, plan), stripe_subscription_id = ?, subscription_status = ?,
    subscription_ends_at = ?, stripe_event_created = MAX(stripe_event_created, ?),
    reconciliation_revision = reconciliation_revision + 1,
    trial_ends_at = CASE WHEN ? IS NOT NULL AND ? > trial_ends_at THEN ? ELSE trial_ends_at END
    WHERE account_id = ? AND stripe_event_created <= ?
      AND (? = 1 OR stripe_event_created = ?)
      AND COALESCE(stripe_subscription_id, '') = COALESCE(?, '')
      AND reconciliation_revision = ?`)
    .bind(plan, sub.id, plan ? sub.status : "unrecognized_price", endsAt ? endsAt * 1000 : null,
      subscriptionEvent ? event.created : 0, sub.trial_end, (sub.trial_end ?? 0) * 1000, (sub.trial_end ?? 0) * 1000,
      known.account_id, subscriptionEvent ? event.created : known.stripe_event_created,
      subscriptionEvent ? 1 : 0, known.stripe_event_created, known.stripe_subscription_id, known.reconciliation_revision).run();
  // Retry a lost race, but acknowledge a genuinely stale subscription event.
  if (!updated.meta.changes && (!subscriptionEvent || known.stripe_event_created <= event.created))
    return c.json({ error: "Subscription changed; retry event" }, 503);
  if (["invoice.payment_failed", "invoice.payment_action_required", "invoice.finalization_failed"].includes(event.type)) {
    // Stripe owns payment recovery; log references only, never invoice details or payment URLs.
    console.warn("Capve billing invoice requires attention", { eventId: event.id, type: event.type,
      accountId: known.account_id, subscriptionId: sub.id });
  }
  return c.json({ received: true });
});

export { billing };
