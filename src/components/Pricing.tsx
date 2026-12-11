import { Link } from "react-router-dom";
import { PLANS, formatMonthlyDollars, type PlanId } from "../../shared/billing";

const PLAN_SUBTITLE: Record<PlanId, string> = {
  test: "For testing new offers",
  starter: "For active media buyers",
  pro: "For high-volume teams",
};

const TRACKING = [
  "Unlimited campaigns & offers",
  "S2S postbacks (Clicks, Reg & FTD)",
  "Automatic Spend API sync",
  "Revenue, profit & ROI reports",
];

export function Pricing({
  onChoose,
  busy = false,
  disabled = false,
  heading = "h2",
}: {
  onChoose?: (plan: PlanId) => void;
  busy?: boolean;
  /** Keeps the plan label and blocks checkout, for example until email is verified. */
  disabled?: boolean;
  /** The pricing page renders this as its page title. */
  heading?: "h1" | "h2";
}) {
  const Heading = heading;
  return (
    <section id="pricing" className="mx-auto w-full max-w-6xl px-4 py-12 sm:px-6" aria-labelledby="pricing-heading">
      <Heading
        id="pricing-heading"
        className={heading === "h1" ? "mk-h1" : "text-3xl font-semibold tracking-tight sm:text-4xl"}
      >
        Track clicks, registrations and FTDs.
      </Heading>
      <p className="mt-3 text-[var(--velo-muted)]">
        14-day free trial, no card required. Every feature included — clicks only, no overage fees.
      </p>
      <div className="mt-8 grid items-stretch gap-4 sm:gap-5 md:grid-cols-3">
        {PLANS.map((plan) => (
          <article
            key={plan.id}
            className={`card flex min-w-0 flex-col p-5 sm:p-6 ${plan.id === "starter" ? "border-[var(--velo-ink)] ring-1 ring-[var(--velo-ink)]" : ""}`}
          >
            <div className="flex items-center justify-between gap-3">
              <h3 className="text-xl font-semibold">{plan.name}</h3>
              {plan.id === "starter" && (
                <span className="rounded-full bg-[var(--velo-ink)] px-2.5 py-0.5 text-xs font-semibold text-[#b4f042]">
                  Popular
                </span>
              )}
            </div>
            <p className="mt-1 text-sm text-[var(--velo-muted)]">{PLAN_SUBTITLE[plan.id]}</p>
            <p className="mt-4">
              <span className="text-3xl font-semibold tracking-tight lg:text-4xl">${formatMonthlyDollars(plan.monthlyCents)}</span>
              <span className="text-[var(--velo-muted)]"> / month</span>
            </p>
            <p className="mt-2 font-medium">{plan.clicks.toLocaleString("en-US")} clicks per calendar month</p>
            <ul className="mb-6 mt-4 space-y-2 text-sm">
              {TRACKING.map((item) => (
                <li className="mk-check" key={item}>
                  {item}
                </li>
              ))}
            </ul>
            {onChoose ? (
              <button className="btn btn-primary mt-auto min-h-12" type="button" disabled={busy || disabled} onClick={() => onChoose(plan.id)}>
                {busy ? "Opening Stripe…" : `Choose ${plan.name}`}
              </button>
            ) : (
              <Link className="btn btn-primary mt-auto min-h-12" to={`/register?plan=${plan.id}`}>Start {plan.name} trial</Link>
            )}
          </article>
        ))}
      </div>
      <p className="mt-5 text-xs text-[var(--velo-muted)]">USD, billed monthly.</p>
    </section>
  );
}
