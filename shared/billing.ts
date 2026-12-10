export const PLANS = [
  { id: "starter", name: "Starter", monthlyCents: 2900, annualCents: 27600, clicks: 2_000_000 },
  { id: "pro", name: "Pro", monthlyCents: 7900, annualCents: 75600, clicks: 60_000_000 },
] as const;

export type PlanId = (typeof PLANS)[number]["id"];
export type BillingInterval = "month" | "year";

export const FOUNDING_OFFER = {
  code: "FOUNDING50",
  discountPercent: 50,
  spots: 25,
} as const;

export function isPlanId(value: unknown): value is PlanId {
  return PLANS.some((plan) => plan.id === value);
}

export function isBillingInterval(value: unknown): value is BillingInterval {
  return value === "month" || value === "year";
}

export function formatUsd(cents: number): string {
  const dollars = cents / 100;
  return Number.isInteger(dollars) ? `$${dollars}` : `$${dollars.toFixed(2)}`;
}

export type BillingStatus = {
  enabled: boolean;
  plan: PlanId;
  trialEndsAt: number;
  subscriptionStatus: string | null;
  /** Comped account: no click allowance or trial expiry applies. */
  unlimited: boolean;
  clicks: number;
  clickLimit: number;
  period: string;
  reportsAllowed: boolean;
  reason: "trial_expired" | "traffic_limit" | null;
  checkoutReady: boolean;
  annualReady?: boolean;
  hasCustomer: boolean;
  /** Lightweight summary shown on the locked-reports card so users see data waiting. */
  lockedSummary?: { clicks: number; conversions: number } | null;
};
