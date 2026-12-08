import Stripe from "stripe";
import type { Env } from "../types";
import { billingRow } from "./billing";

const STRIPE_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function stripeClient(env: Env): Stripe {
  if (!env.STRIPE_SECRET_KEY) throw new Error("Stripe is not configured");
  return new Stripe(env.STRIPE_SECRET_KEY, { httpClient: Stripe.createFetchHttpClient(), maxNetworkRetries: 2 });
}

export function stripeCustomerSyncEnabled(env: Env): boolean {
  return env.BILLING_ENABLED === "true" && Boolean(env.STRIPE_SECRET_KEY?.trim());
}

function isEmailRejectedError(error: unknown): boolean {
  return (
    error instanceof Stripe.errors.StripeInvalidRequestError &&
    error.statusCode === 400 &&
    error.param === "email"
  );
}

async function findExistingStripeCustomer(
  stripe: Stripe,
  accountId: string,
  email: string,
): Promise<string | null> {
  if (!STRIPE_EMAIL_RE.test(email)) return null;
  const listed = await stripe.customers.list({ email, limit: 100 });
  const matches = listed.data.filter(
    (customer) => !customer.deleted && customer.metadata?.capve_account_id === accountId,
  );
  if (!matches.length) return null;
  matches.sort((a, b) => a.created - b.created);
  return matches[0].id;
}

async function persistStripeCustomerId(
  db: D1Database,
  accountId: string,
  customerId: string,
): Promise<string> {
  const updated = await db
    .prepare("UPDATE account_billing SET stripe_customer_id = ? WHERE account_id = ? AND stripe_customer_id IS NULL")
    .bind(customerId, accountId)
    .run();
  if (!updated.meta.changes) {
    const current = await db
      .prepare("SELECT stripe_customer_id FROM account_billing WHERE account_id = ?")
      .bind(accountId)
      .first<{ stripe_customer_id: string | null }>();
    if (current?.stripe_customer_id) return current.stripe_customer_id;
  }
  return customerId;
}

export async function ensureStripeCustomer(
  env: Env,
  accountId: string,
  options: { checkExisting?: boolean } = {},
): Promise<string> {
  const row = await billingRow(env, accountId);
  if (row.stripe_customer_id) return row.stripe_customer_id;

  const user = await env.DB
    .prepare("SELECT email, name FROM users WHERE id = ?")
    .bind(accountId)
    .first<{ email: string; name: string | null }>();
  if (!user) throw new Error("User not found");

  const stripe = stripeClient(env);
  if (options.checkExisting) {
    const existing = await findExistingStripeCustomer(stripe, accountId, user.email);
    if (existing) return persistStripeCustomerId(env.DB, accountId, existing);
  }

  const hasValidEmail = STRIPE_EMAIL_RE.test(user.email);
  const createWithoutEmail = () =>
    stripe.customers.create(
      {
        name: user.name || user.email,
        metadata: { capve_account_id: accountId, account_email: user.email },
      },
      { idempotencyKey: `capve-customer-${accountId}-noemail` },
    );

  let customerId: string;
  if (!hasValidEmail) {
    customerId = (await createWithoutEmail()).id;
  } else {
    try {
      const created = await stripe.customers.create(
        {
          email: user.email,
          ...(user.name ? { name: user.name } : {}),
          metadata: { capve_account_id: accountId },
        },
        { idempotencyKey: `capve-customer-${accountId}` },
      );
      customerId = created.id;
    } catch (error) {
      if (error instanceof Stripe.errors.StripeIdempotencyError) {
        const existing = await findExistingStripeCustomer(stripe, accountId, user.email);
        if (existing) {
          customerId = existing;
        } else {
          throw error;
        }
      } else if (isEmailRejectedError(error)) {
        customerId = (await createWithoutEmail()).id;
      } else {
        throw error;
      }
    }
  }

  return persistStripeCustomerId(env.DB, accountId, customerId);
}

export const STRIPE_CUSTOMER_SYNC_BATCH_SIZE = 20;

export async function syncMissingStripeCustomers(
  env: Env,
  limit = STRIPE_CUSTOMER_SYNC_BATCH_SIZE,
): Promise<{ synced: number; failed: number }> {
  if (!stripeCustomerSyncEnabled(env)) return { synced: 0, failed: 0 };
  const page = await env.DB
    .prepare(
      `SELECT u.id
       FROM users u
       LEFT JOIN account_billing ab ON ab.account_id = u.id
       WHERE ab.stripe_customer_id IS NULL
       ORDER BY COALESCE(ab.stripe_sync_attempted_at, 0) ASC, u.created_at ASC, u.id ASC
       LIMIT ?`,
    )
    .bind(limit)
    .all<{ id: string }>();

  let synced = 0;
  let failed = 0;
  let nextRetryAt: number | null = null;
  for (const row of page.results) {
    try {
      await ensureStripeCustomer(env, row.id, { checkExisting: true });
      synced++;
    } catch (error) {
      failed++;
      if (nextRetryAt === null) {
        const maxRow = await env.DB
          .prepare("SELECT COALESCE(MAX(stripe_sync_attempted_at), 0) AS max_attempted FROM account_billing WHERE stripe_customer_id IS NULL")
          .first<{ max_attempted: number }>();
        nextRetryAt = Math.max(Date.now(), Number(maxRow?.max_attempted ?? 0) + 1);
      }
      await billingRow(env, row.id).catch(() => undefined);
      await env.DB
        .prepare(
          "UPDATE account_billing SET stripe_sync_attempted_at = ? WHERE account_id = ? AND stripe_customer_id IS NULL",
        )
        .bind(nextRetryAt++, row.id)
        .run()
        .catch(() => undefined);
      console.error("[stripe-customers] Failed to sync Stripe customer", {
        accountId: row.id,
        error,
      });
    }
  }
  return { synced, failed };
}
