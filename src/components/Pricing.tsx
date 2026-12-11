import { Link } from "react-router-dom";
import { PLANS, formatMonthlyDollars, type PlanId } from "../../shared/billing";

const PLAN_COPY: Record<PlanId, string> = {
  test: "Run a real campaign on Capve for $19. Track clicks, registrations and FTDs, and see your cost per result. Every feature is included.",
  starter: "For affiliates running several campaigns. Bring your programs into one view, send registration and FTD postbacks, import spend from Adcash and PropellerAds every hour, and compare ROI by campaign, zone and creative.",
  pro: "For high-volume media buying. 60 million clicks a month, with unlimited campaigns and team members, routing rules, zone blacklist rules, ROI and spend alerts, and the API and MCP server for AI assistants.",
};

const INCLUDED = [
  "Every feature, routing to MCP",
  "Unlimited campaigns and team members",
  "No overage fees, tracking never stops",
];

export function Pricing({
  onChoose,
  busy = false,
  heading = "h2",
}: {
  onChoose?: (plan: PlanId) => void;
  busy?: boolean;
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
      <p className="mt-3 max-w-2xl text-[var(--velo-muted)]">
        14-day free trial, no card required. Every plan includes campaigns, routing, team access, the API and MCP.
        Plans differ by how many clicks you can report each month.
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
            <p className="mt-5">
              <span className="text-3xl font-semibold tracking-tight lg:text-4xl">${formatMonthlyDollars(plan.monthlyCents)}</span>
              <span className="text-[var(--velo-muted)]"> / month</span>
            </p>
            <p className="mt-3 font-medium">{plan.clicks.toLocaleString("en-US")} clicks per calendar month</p>
            <p className="mt-3 text-sm text-[var(--velo-muted)]">{PLAN_COPY[plan.id]}</p>
            <ul className="mb-6 mt-4 space-y-2 text-sm">
              {INCLUDED.map((item) => (
                <li className="mk-check" key={item}>
                  {item}
                </li>
              ))}
            </ul>
            {onChoose ? (
              <button className="btn btn-primary mt-auto min-h-12" type="button" disabled={busy} onClick={() => onChoose(plan.id)}>
                {busy ? "Opening Stripe…" : `Choose ${plan.name}`}
              </button>
            ) : (
              <Link className="btn btn-primary mt-auto min-h-12" to={`/register?plan=${plan.id}`}>Start {plan.name} trial</Link>
            )}
          </article>
        ))}
      </div>
      <p className="mt-5 text-sm text-[var(--velo-muted)]">
        No card needed to try Capve. After your trial, or if you exceed your plan's click allowance,
        reports are locked. Traffic keeps redirecting and clicks and conversions keep recording.
        Upgrade or wait for the monthly allowance to reset to restore reports with an active subscription.
      </p>
      <p className="mt-3 text-xs text-[var(--velo-muted)]">
        USD, billed monthly. The trial includes the click allowance of the plan you pick at signup.
      </p>
    </section>
  );
}
