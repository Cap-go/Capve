import Stripe from "stripe";
import type { Env } from "../types";
import { billingRow } from "./billing";

const STRIPE_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const STRIPE_MAX_NAME_LENGTH = 256;
const STRIPE_MAX_METADATA_VALUE_LENGTH = 500;

function boundStripeName(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  return Array.from(trimmed).slice(0, STRIPE_MAX_NAME_LENGTH).join("");
}

export const STRIPE_CUSTOMER_SYNC_BATCH_SIZE = 10;
export const STRIPE_CUSTOMER_SYNC_QUERY_BUDGET = 32;
const FIXED_SYNC_QUERY_OVERHEAD = 2; // 1 page read + up to 1 max-attempt lookup on first failure
const PER_ACCOUNT_SYNC_QUERY_RESERVATION = 3; // optional billing row insert + update + optional race re-read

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
  countQuery?: () => void,
): Promise<string> {
  countQuery?.();
  const updated = await db
    .prepare("UPDATE account_billing SET stripe_customer_id = ? WHERE account_id = ? AND stripe_customer_id IS NULL")
    .bind(customerId, accountId)
    .run();
  if (!updated.meta.changes) {
    countQuery?.();
    const current = await db
      .prepare("SELECT stripe_customer_id FROM account_billing WHERE account_id = ?")
      .bind(accountId)
      .first<{ stripe_customer_id: string | null }>();
    if (current?.stripe_customer_id) return current.stripe_customer_id;
  }
  return customerId;
}

async function createOrResolveStripeCustomer(
  stripe: Stripe,
  accountId: string,
  user: { email: string; name: string | null },
  checkExisting: boolean,
): Promise<string> {
  if (checkExisting) {
    const existing = await findExistingStripeCustomer(stripe, accountId, user.email);
    if (existing) return existing;
  }

  const hasValidEmail = STRIPE_EMAIL_RE.test(user.email);
  const boundedName = boundStripeName(user.name);
  const fallbackName = boundStripeName(user.name || user.email);
  const createWithoutEmail = () =>
    stripe.customers.create(
      {
        ...(fallbackName ? { name: fallbackName } : {}),
        metadata: {
          capve_account_id: accountId,
          account_email: user.email.slice(0, STRIPE_MAX_METADATA_VALUE_LENGTH),
        },
      },
      { idempotencyKey: `capve-customer-${accountId}-noemail` },
    );

  if (!hasValidEmail) {
    return (await createWithoutEmail()).id;
  }

  try {
    const created = await stripe.customers.create(
      {
        email: user.email,
        ...(boundedName ? { name: boundedName } : {}),
        metadata: { capve_account_id: accountId },
      },
      { idempotencyKey: `capve-customer-${accountId}` },
    );
    return created.id;
  } catch (error) {
    if (error instanceof Stripe.errors.StripeIdempotencyError) {
      const existing = await findExistingStripeCustomer(stripe, accountId, user.email);
      if (existing) return existing;
      throw error;
    }
    if (isEmailRejectedError(error)) {
      return (await createWithoutEmail()).id;
    }
    throw error;
  }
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

  const customerId = await createOrResolveStripeCustomer(
    stripeClient(env),
    accountId,
    user,
    Boolean(options.checkExisting),
  );
  return persistStripeCustomerId(env.DB, accountId, customerId);
}

export async function syncMissingStripeCustomers(
  env: Env,
  limit = STRIPE_CUSTOMER_SYNC_BATCH_SIZE,
  queryBudget = STRIPE_CUSTOMER_SYNC_QUERY_BUDGET,
): Promise<{ synced: number; failed: number; queriesUsed: number }> {
  if (!stripeCustomerSyncEnabled(env)) return { synced: 0, failed: 0, queriesUsed: 0 };
  const maxAccounts = Math.min(
    limit,
    Math.floor((queryBudget - FIXED_SYNC_QUERY_OVERHEAD) / PER_ACCOUNT_SYNC_QUERY_RESERVATION),
  );
  if (maxAccounts <= 0) return { synced: 0, failed: 0, queriesUsed: 0 };

  let queriesUsed = 0;
  const countQuery = () => {
    queriesUsed++;
  };

  countQuery();
  const page = await env.DB
    .prepare(
      `SELECT u.id, u.email, u.name, ab.account_id IS NOT NULL AS has_billing_row
       FROM users u
       LEFT JOIN account_billing ab ON ab.account_id = u.id
       WHERE ab.stripe_customer_id IS NULL
       ORDER BY COALESCE(ab.stripe_sync_attempted_at, 0) ASC, u.created_at ASC, u.id ASC
       LIMIT ?`,
    )
    .bind(maxAccounts)
    .all<{ id: string; email: string; name: string | null; has_billing_row: number }>();

  if (!page.results.length) return { synced: 0, failed: 0, queriesUsed };

  const stripe = stripeClient(env);
  let synced = 0;
  let failed = 0;
  let nextRetryAt: number | null = null;
  for (const row of page.results) {
    const reserveForMax = nextRetryAt === null ? 1 : 0;
    if (queriesUsed + PER_ACCOUNT_SYNC_QUERY_RESERVATION + reserveForMax > queryBudget) break;

    let hasBillingRow = row.has_billing_row === 1;
    try {
      if (!hasBillingRow) {
        countQuery();
        await env.DB
          .prepare(
            `INSERT OR IGNORE INTO account_billing (account_id, trial_started_at, trial_ends_at)
             SELECT id, created_at, created_at + ? FROM users WHERE id = ?`,
          )
          .bind(14 * 86400_000, row.id)
          .run();
        hasBillingRow = true;
      }
      const customerId = await createOrResolveStripeCustomer(stripe, row.id, row, true);
      await persistStripeCustomerId(env.DB, row.id, customerId, countQuery);
      synced++;
    } catch (error) {
      failed++;
      try {
        if (nextRetryAt === null) {
          countQuery();
          const maxRow = await env.DB
            .prepare(
              "SELECT COALESCE(MAX(stripe_sync_attempted_at), 0) AS max_attempted FROM account_billing WHERE stripe_customer_id IS NULL",
            )
            .first<{ max_attempted: number }>();
          nextRetryAt = Math.max(Date.now(), Number(maxRow?.max_attempted ?? 0) + 1);
        }
        if (!hasBillingRow) {
          countQuery();
          await env.DB
            .prepare(
              `INSERT OR IGNORE INTO account_billing (account_id, trial_started_at, trial_ends_at)
               SELECT id, created_at, created_at + ? FROM users WHERE id = ?`,
            )
            .bind(14 * 86400_000, row.id)
            .run();
        }
        countQuery();
        await env.DB
          .prepare(
            "UPDATE account_billing SET stripe_sync_attempted_at = ? WHERE account_id = ? AND stripe_customer_id IS NULL",
          )
          .bind(nextRetryAt++, row.id)
          .run();
      } catch {
        // Never allow retry bookkeeping failures to abort remaining accounts.
      }
      console.error("[stripe-customers] Failed to sync Stripe customer", {
        accountId: row.id,
        error,
      });
    }
  }
  return { synced, failed, queriesUsed };
}
