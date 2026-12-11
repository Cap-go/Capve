import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { PLANS } from "../shared/billing";
import migration from "../migrations/0047_billing_plans.sql?raw";
import { initSql } from "./schema";

async function exec(sql: string) {
  for (const statement of sql.split(";").map((part) => part.trim()).filter(Boolean)) {
    await env.DB.prepare(statement).run();
  }
}

beforeAll(async () => {
  await exec(initSql);
});

describe("billing plan migration", () => {
  it("keeps Test, Starter and Pro prices and allowances", () => {
    expect(PLANS.map((plan) => ({ id: plan.id, monthlyCents: plan.monthlyCents, clicks: plan.clicks }))).toEqual([
      { id: "test", monthlyCents: 1900, clicks: 1_000_000 },
      { id: "starter", monthlyCents: 4900, clicks: 5_000_000 },
      { id: "pro", monthlyCents: 14950, clicks: 60_000_000 },
    ]);
  });

  it("widens the plan check and preserves existing starter and pro rows", async () => {
    await env.DB.prepare("DROP TABLE account_billing").run();
    await env.DB.prepare(`CREATE TABLE account_billing (
      account_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      plan TEXT NOT NULL DEFAULT 'starter' CHECK (plan IN ('starter', 'pro')),
      trial_started_at INTEGER NOT NULL,
      trial_ends_at INTEGER NOT NULL,
      stripe_customer_id TEXT UNIQUE,
      stripe_subscription_id TEXT UNIQUE,
      subscription_status TEXT,
      subscription_ends_at INTEGER,
      stripe_event_created INTEGER NOT NULL DEFAULT 0,
      reconciliation_revision INTEGER NOT NULL DEFAULT 0,
      unlimited INTEGER NOT NULL DEFAULT 0 CHECK (unlimited IN (0, 1)),
      stripe_sync_attempted_at INTEGER NOT NULL DEFAULT 0
    )`).run();
    await env.DB.prepare("INSERT INTO users (id, email, created_at) VALUES ('usr_plan_starter', 'starter-plan@example.com', 1)").run();
    await env.DB.prepare("INSERT INTO users (id, email, created_at) VALUES ('usr_plan_pro', 'pro-plan@example.com', 2)").run();
    await env.DB.prepare(`INSERT INTO account_billing
      (account_id, plan, trial_started_at, trial_ends_at, stripe_customer_id, unlimited)
      VALUES ('usr_plan_starter', 'starter', 10, 20, 'cus_keep_starter', 0)`).run();
    await env.DB.prepare(`INSERT INTO account_billing
      (account_id, plan, trial_started_at, trial_ends_at, stripe_customer_id, stripe_subscription_id, subscription_status)
      VALUES ('usr_plan_pro', 'pro', 10, 20, 'cus_keep_pro', 'sub_keep_pro', 'active')`).run();
    await expect(env.DB.prepare("UPDATE account_billing SET plan = 'test' WHERE account_id = 'usr_plan_starter'").run()).rejects.toThrow();

    await exec(migration);

    const rows = await env.DB.prepare("SELECT account_id, plan, stripe_customer_id, stripe_subscription_id, subscription_status, unlimited FROM account_billing ORDER BY account_id").all<{
      account_id: string; plan: string; stripe_customer_id: string; stripe_subscription_id: string | null; subscription_status: string | null; unlimited: number;
    }>();
    expect(rows.results).toEqual([
      { account_id: "usr_plan_pro", plan: "pro", stripe_customer_id: "cus_keep_pro", stripe_subscription_id: "sub_keep_pro", subscription_status: "active", unlimited: 0 },
      { account_id: "usr_plan_starter", plan: "starter", stripe_customer_id: "cus_keep_starter", stripe_subscription_id: null, subscription_status: null, unlimited: 0 },
    ]);
    await env.DB.prepare("UPDATE account_billing SET plan = 'test' WHERE account_id = 'usr_plan_starter'").run();
    expect((await env.DB.prepare("SELECT plan FROM account_billing WHERE account_id = 'usr_plan_starter'").first<{ plan: string }>())?.plan).toBe("test");
    await expect(env.DB.prepare("UPDATE account_billing SET plan = 'enterprise' WHERE account_id = 'usr_plan_pro'").run()).rejects.toThrow();
  });
});
