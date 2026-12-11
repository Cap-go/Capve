import { useState } from "react";
import { Link } from "react-router-dom";
import {
  FOUNDING_OFFER,
  PLANS,
  formatUsd,
  type BillingInterval,
  type PlanId,
} from "../../shared/billing";
import { trackGoal } from "../lib/analytics";
import { MCP_TOOL_COUNT } from "../marketing/content/features";

const PLAN_NOTES: Record<PlanId, { audience: string; highlight: string }> = {
  starter: {
    audience: "For solo media buyers and growing affiliate campaigns.",
    highlight: "Unlimited seats, custom HTTPS domains, and full AI/MCP — zero VPS maintenance.",
  },
  pro: {
    audience: "For scaling buyers, iGaming teams and high-volume sources.",
    highlight: "60M real clicks for almost half of Binom v2 ($149 + VPS) or Voluum Profit ($149), and less than half of RedTrack Solo ($169) or Binom Cloud ($299).",
  },
};

const INCLUDED = [
  `Every feature: Ask Capve AI copilot, ${MCP_TOOL_COUNT} MCP tools & ad-network controls`,
  "Unlimited campaigns, offers, landers and team seats (no seat tax)",
  "Real clicks only — flagged bots, LP clicks & conversions are free",
  "No overage fees — redirects and postbacks never stop",
];

export function Pricing({
  onChoose,
  busy = false,
  heading = "h2",
  annualAvailable = true,
  defaultInterval = "month",
  showFoundingOffer = false,
}: {
  onChoose?: (plan: PlanId, interval: BillingInterval) => void;
  busy?: boolean;
  /** The pricing page renders this as its page title. */
  heading?: "h1" | "h2";
  /** Inside /app/billing, hide the annual toggle until annual Stripe prices are configured. */
  annualAvailable?: boolean;
  defaultInterval?: BillingInterval;
  /** Show the Founding 25 offer banner and founding rate only on the dedicated /pricing page. */
  showFoundingOffer?: boolean;
}) {
  const Heading = heading;
  const [interval, setInterval] = useState<BillingInterval>(defaultInterval);
  const effectiveInterval: BillingInterval = annualAvailable ? interval : "month";
  const foundingMonthlyCents = (plan: (typeof PLANS)[number]) => {
    const baseCents = effectiveInterval === "year" ? Math.round(plan.annualCents / 12) : plan.monthlyCents;
    return Math.round((baseCents * (100 - FOUNDING_OFFER.discountPercent)) / 100);
  };
  const starterFoundingBanner = formatUsd(foundingMonthlyCents(PLANS[0]));
  const proFoundingBanner = formatUsd(foundingMonthlyCents(PLANS[1]));

  return (
    <section id="pricing" className="mx-auto w-full max-w-6xl px-4 py-12 sm:px-6" aria-labelledby="pricing-heading">
      <div className="flex flex-wrap items-end justify-between gap-6">
        <div className="max-w-2xl">
          <Heading
            id="pricing-heading"
            className={heading === "h1" ? "mk-h1" : "text-3xl font-semibold tracking-tight sm:text-4xl"}
          >
            Simple pricing. Every feature. No seat tax.
          </Heading>
          <p className="mt-3 text-[var(--velo-muted)]">
            Start with a 14-day free trial — no card required. Every plan includes unlimited seats,
            built-in AI, ad-network controls, API and MCP.
          </p>
        </div>
        {annualAvailable && (
          <div
            className="inline-flex items-center rounded-full border border-[var(--velo-border)] bg-white p-1 text-sm"
            role="group"
            aria-label="Billing interval"
          >
            <button
              type="button"
              onClick={() => setInterval("month")}
              className={`cursor-pointer rounded-full px-3.5 py-1.5 font-medium transition-[color,background-color,opacity,scale] duration-150 ease-[var(--ease-out)] active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100 ${
                effectiveInterval === "month"
                  ? "bg-[var(--velo-ink)] text-white active:opacity-90"
                  : "text-[var(--velo-muted)] hover:text-[var(--velo-ink)] active:bg-black/5 active:text-[var(--velo-ink)]"
              }`}
              aria-pressed={effectiveInterval === "month"}
            >
              Monthly
            </button>
            <button
              type="button"
              onClick={() => setInterval("year")}
              className={`cursor-pointer rounded-full px-3.5 py-1.5 font-medium transition-[color,background-color,opacity,scale] duration-150 ease-[var(--ease-out)] active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100 ${
                effectiveInterval === "year"
                  ? "bg-[var(--velo-ink)] text-white active:opacity-90"
                  : "text-[var(--velo-muted)] hover:text-[var(--velo-ink)] active:bg-black/5 active:text-[var(--velo-ink)]"
              }`}
              aria-pressed={effectiveInterval === "year"}
            >
              Annual <span className="ml-1 text-xs font-semibold text-[#5f8214]">Save 20%</span>
            </button>
          </div>
        )}
      </div>

      {showFoundingOffer && (
        <div className="mt-6 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[#c9e87c] bg-[#f6fce6] px-5 py-3.5 text-sm">
          <p className="text-[var(--velo-ink)]">
            <strong className="font-semibold">Founding {FOUNDING_OFFER.spots} Offer:</strong>{" "}
            Use code <code className="rounded bg-white px-1.5 py-0.5 font-mono text-xs font-semibold">{FOUNDING_OFFER.code}</code>{" "}
            at checkout for <strong>{FOUNDING_OFFER.discountPercent}% off for life</strong> ({starterFoundingBanner}/mo Starter · {proFoundingBanner}/mo Pro{effectiveInterval === "year" ? ", billed annually" : ""})
            + free 1-on-1 campaign migration &amp; 30-day money-back guarantee.
          </p>
          {!onChoose && (
            <Link
              className="font-semibold underline underline-offset-4 hover:opacity-80"
              to={`/register?plan=starter&interval=${effectiveInterval}`}
              onClick={() => trackGoal("founding_offer_click")}
            >
              Claim founding rate →
            </Link>
          )}
        </div>
      )}

      <div className="mt-8 grid gap-6 md:grid-cols-2">
        {PLANS.map((plan) => {
          const displayCents =
            effectiveInterval === "year" ? Math.round(plan.annualCents / 12) : plan.monthlyCents;
          const foundingCents = Math.round((displayCents * (100 - FOUNDING_OFFER.discountPercent)) / 100);
          return (
            <article
              key={plan.id}
              className={`card flex flex-col p-6 sm:p-8 ${plan.id === "pro" ? "border-[var(--velo-ink)] ring-1 ring-[var(--velo-ink)]" : ""}`}
            >
              <div className="flex items-center justify-between gap-3">
                <h3 className="text-xl font-semibold">{plan.name}</h3>
                {plan.id === "pro" && (
                  <span className="rounded-full bg-[var(--velo-ink)] px-2.5 py-0.5 text-xs font-semibold text-[#b4f042]">
                    30× the clicks · Best value
                  </span>
                )}
              </div>
              <p className="mt-1 text-sm text-[var(--velo-muted)]">{PLAN_NOTES[plan.id].audience}</p>
              <p className="mt-5 flex flex-wrap items-baseline gap-x-2">
                <span className="text-4xl font-semibold tracking-tight">{formatUsd(displayCents)}</span>
                <span className="text-[var(--velo-muted)]">/ month</span>
                {effectiveInterval === "year" && (
                  <span className="text-xs text-[var(--velo-muted)]">
                    billed {formatUsd(plan.annualCents)}/year
                  </span>
                )}
              </p>
              {showFoundingOffer && (
                <p className="mt-1.5 text-xs font-medium text-[#4a660f]">
                  {formatUsd(foundingCents)}/mo locked for life with {FOUNDING_OFFER.code}
                </p>
              )}
              <p className="mt-3 font-medium">
                {plan.clicks.toLocaleString("en-US")} real clicks per calendar month
              </p>
              <ul className="mb-6 mt-4 space-y-2 text-sm">
                {INCLUDED.map((item) => (
                  <li className="mk-check" key={item}>
                    {item}
                  </li>
                ))}
              </ul>
              <p className="mb-6 mt-auto text-sm text-[var(--velo-muted)]">{PLAN_NOTES[plan.id].highlight}</p>
              {onChoose ? (
                <button
                  className="btn btn-primary min-h-12"
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    trackGoal("checkout_start", { plan: plan.id, interval: effectiveInterval });
                    onChoose(plan.id, effectiveInterval);
                  }}
                >
                  {busy ? "Opening Stripe…" : `Subscribe to ${plan.name}`}
                </button>
              ) : (
                <Link
                  className="btn btn-primary min-h-12"
                  to={`/register?plan=${plan.id}&interval=${effectiveInterval}`}
                  onClick={() => trackGoal("pricing_plan_click", { plan: plan.id, interval: effectiveInterval })}
                >
                  Start {plan.name} 14-day free trial
                </Link>
              )}
            </article>
          );
        })}
      </div>
      <p className="mt-5 text-sm text-[var(--velo-muted)]">
        No card needed to try Capve. Flagged bots, LP clicks, postbacks and conversions are never billed.
        After your trial, or if you exceed your plan's click allowance, reports pause while redirects and conversion recording keep running.
      </p>
      <p className="mt-3 text-xs text-[var(--velo-muted)]">
        USD, taxes excluded where applicable. Trial includes Starter's 2M-click allowance, or Pro's 60M-click allowance if selected at signup.
      </p>
    </section>
  );
}
