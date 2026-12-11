export const PLANS = [
  { id: "test", name: "Test", monthlyCents: 1900, clicks: 1_000_000 },
  { id: "starter", name: "Starter", monthlyCents: 4900, clicks: 5_000_000 },
  { id: "pro", name: "Pro", monthlyCents: 14950, clicks: 60_000_000 },
] as const;
export type PlanId = (typeof PLANS)[number]["id"];
export function isPlanId(value: unknown): value is PlanId {
  return PLANS.some((plan) => plan.id === value);
}
/** Whole dollars when the monthly price has no cents. */
export function formatMonthlyDollars(cents: number): string {
  const dollars = cents / 100;
  return Number.isInteger(dollars) ? String(dollars) : dollars.toFixed(2);
}
/** Concise Capve entry price for comparison tables. */
export const ENTRY_PRICE_SUMMARY = "$19/month, 1M clicks; Starter $49/month, 5M clicks";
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
  hasCustomer: boolean;
};
