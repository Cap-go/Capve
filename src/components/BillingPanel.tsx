import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { type BillingInterval, type BillingStatus, type PlanId } from "../../shared/billing";
import { trackGoal } from "../lib/analytics";
import { api } from "../lib/api";
import { ErrorBox } from "./ui";
import { Pricing } from "./Pricing";

function readPreferredInterval(): BillingInterval {
  if (typeof window === "undefined") return "month";
  try {
    return window.sessionStorage.getItem("capve.preferred_interval") === "year" ? "year" : "month";
  } catch {
    return "month";
  }
}

export function ReportingLock({
  showLink = true,
  billing,
}: {
  showLink?: boolean;
  billing?: BillingStatus | null;
}) {
  const clicks = billing?.clicks ?? 0;
  return (
    <div className="card my-4 border-[#e5c56b] bg-[#fffdf5] p-5" role="status">
      <h2 className="font-semibold">Reports are locked</h2>
      <p className="mt-2 text-sm">
        Your traffic is still running — redirects, clicks and conversions keep recording.
        {clicks > 0 && billing?.period ? (
          <>
            {" "}
            <strong>{clicks.toLocaleString("en-US")} real clicks</strong> recorded in {billing.period} are waiting in your reports.
          </>
        ) : null}
      </p>
      {showLink && (
        <Link className="btn btn-primary mt-4" to="/app/billing">
          Unlock reports &amp; view plans
        </Link>
      )}
    </div>
  );
}

export function TrialBanner({ billing }: { billing: BillingStatus | null }) {
  if (!billing || !billing.enabled || billing.unlimited || !billing.reportsAllowed) return null;
  if (["active", "trialing"].includes(billing.subscriptionStatus ?? "")) return null;
  const daysLeft = Math.max(0, Math.ceil((billing.trialEndsAt - Date.now()) / 86400_000));
  const label = daysLeft === 0 ? "Trial ends today" : daysLeft === 1 ? "1 day left in free trial" : `${daysLeft} days left in free trial`;
  return (
    <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#c9e87c] bg-[#f6fce6] px-4 py-2.5 text-sm">
      <p className="text-[var(--velo-ink)]">
        <strong>{label}</strong> · {billing.clicks.toLocaleString("en-US")} / {billing.clickLimit.toLocaleString("en-US")} real clicks used this month.
      </p>
      <Link
        className="btn btn-primary"
        to="/app/billing"
        onClick={() => trackGoal("trial_banner_upgrade_click", { days_left: daysLeft })}
      >
        Choose a plan →
      </Link>
    </div>
  );
}

export function BillingPanel({
  billing,
  owner,
  emailVerified = true,
  onRefreshBilling,
}: {
  billing: BillingStatus | null;
  owner: boolean;
  emailVerified?: boolean;
  onRefreshBilling?: () => Promise<BillingStatus | null>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [verifyNotice, setVerifyNotice] = useState("");
  const [verifyingCheckout, setVerifyingCheckout] = useState(() =>
    typeof window !== "undefined" && new URLSearchParams(window.location.search).get("checkout") === "success",
  );
  const [confirmedCheckout, setConfirmedCheckout] = useState(false);
  const confirmedRef = useRef(false);
  const onRefreshBillingRef = useRef(onRefreshBilling);
  onRefreshBillingRef.current = onRefreshBilling;

  function markCheckoutConfirmed(plan: PlanId) {
    if (confirmedRef.current) return;
    confirmedRef.current = true;
    trackGoal("subscription_confirmed", { plan });
    setConfirmedCheckout(true);
    setVerifyingCheckout(false);
    window.history.replaceState({}, "", "/app/billing");
  }

  useEffect(() => {
    const reset = (event: PageTransitionEvent) => {
      if (event.persisted) setBusy(false);
    };
    window.addEventListener("pageshow", reset);
    return () => window.removeEventListener("pageshow", reset);
  }, []);

  useEffect(() => {
    if (!verifyingCheckout || !billing) return;
    if (["active", "trialing"].includes(billing.subscriptionStatus ?? "")) {
      markCheckoutConfirmed(billing.plan);
    }
  }, [verifyingCheckout, billing]);

  // Fast-poll /api/billing right after Stripe redirects back with ?checkout=success.
  useEffect(() => {
    if (!verifyingCheckout) return;
    let cancelled = false;
    let attempts = 0;

    async function poll() {
      while (!cancelled && attempts < 15) {
        attempts += 1;
        try {
          const latest = onRefreshBillingRef.current
            ? await onRefreshBillingRef.current()
            : await api.billing();
          if (cancelled) return;
          if (latest && ["active", "trialing"].includes(latest.subscriptionStatus ?? "")) {
            markCheckoutConfirmed(latest.plan);
            return;
          }
        } catch {
          // Retry until webhook finishes or attempts expire.
        }
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
      if (!cancelled) {
        setVerifyingCheckout(false);
        window.history.replaceState({}, "", "/app/billing");
      }
    }
    void poll();
    return () => {
      cancelled = true;
    };
  }, [verifyingCheckout]);

  async function openStripe(plan?: PlanId, interval: BillingInterval = "month") {
    setBusy(true);
    setError("");
    try {
      const result = plan ? await api.billingCheckout(plan, interval) : await api.billingPortal();
      if (!result.url) throw new Error("Stripe did not return a checkout URL");
      window.location.assign(result.url);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not open Stripe");
      setBusy(false);
    }
  }

  async function resendVerification() {
    setBusy(true);
    setVerifyNotice("");
    try {
      const res = await api.resendVerification();
      setVerifyNotice(res.already_verified ? "Your email is verified — reload to subscribe." : "Verification email sent. Check your inbox.");
    } catch (err) {
      setVerifyNotice(err instanceof Error ? err.message : "Could not send verification email");
    } finally {
      setBusy(false);
    }
  }

  if (!billing) return <p role="status">Loading billing…</p>;
  if (!billing.enabled) return <p>Billing is disabled on this installation. Reports are available.</p>;

  const hasActiveSub = Boolean(
    billing.subscriptionStatus && !["canceled", "incomplete_expired"].includes(billing.subscriptionStatus),
  );

  return (
    <div className="space-y-5">
      {verifyingCheckout && (
        <div className="card border-[#c9e87c] bg-[#f6fce6] p-4 text-sm" role="status">
          <strong>Payment received.</strong> Confirming your subscription with Stripe — this page updates automatically in a few seconds…
        </div>
      )}
      {confirmedCheckout && (
        <div className="card border-[#c9e87c] bg-[#f6fce6] p-4 text-sm" role="status">
          {billing.reportsAllowed ? (
            <>
              <strong>Subscription active!</strong> Welcome aboard — all reports and features are unlocked. Need help migrating a campaign? Reply to your welcome email or reach out at <span className="mono">support@capve.app</span>.
            </>
          ) : (
            <>
              <strong>Subscription active!</strong> Your {billing.plan} subscription is confirmed, but reports remain locked because this month&apos;s clicks ({billing.clicks.toLocaleString("en-US")}) exceed your plan&apos;s {billing.clickLimit.toLocaleString("en-US")} click allowance. Upgrade in Manage subscription or wait for the monthly reset.
            </>
          )}
        </div>
      )}

      <div className="card p-5">
        <h2 className="text-xl font-semibold">{billing.unlimited ? "Your unlimited plan" : `Your ${billing.plan} plan`}</h2>
        {billing.unlimited ? (
          <p className="mt-3">{billing.clicks.toLocaleString()} real clicks in {billing.period}, UTC. No click limit.</p>
        ) : (
          <>
            <p className="mt-3">
              {billing.clicks.toLocaleString()} / {billing.clickLimit.toLocaleString()} real clicks in {billing.period}, UTC{" "}
              <span className="text-sm text-[var(--velo-muted)]">(flagged bots excluded)</span>.
            </p>
            <p className="mt-2">Trial ends {new Date(billing.trialEndsAt).toLocaleDateString()}.</p>
          </>
        )}
        <p className="mt-2">Subscription: {billing.subscriptionStatus ?? "not subscribed"}.</p>
        {billing.reportsAllowed ? <p className="mt-2">Reports are available.</p> : <ReportingLock showLink={false} billing={billing} />}
        <p className="mt-3 text-sm text-[var(--velo-muted)]">
          Stripe confirms subscription changes by webhook. This screen refreshes automatically.
        </p>
        {owner && billing.hasCustomer && (
          <button className="btn btn-secondary mt-4" disabled={busy} type="button" onClick={() => openStripe()}>
            Manage subscription
          </button>
        )}
      </div>

      {owner && !emailVerified && !hasActiveSub && (
        <div className="card border-[#e5c56b] bg-[#fffdf5] p-5 text-sm">
          <p className="font-semibold">Verify your email to subscribe</p>
          <p className="mt-1 text-[var(--velo-muted)]">
            Stripe Checkout requires a verified account email so receipts and billing notices reach you.
          </p>
          {verifyNotice && <p className="mt-2 font-medium">{verifyNotice}</p>}
          <button className="btn btn-secondary mt-3" disabled={busy} type="button" onClick={resendVerification}>
            {busy ? "Sending…" : "Resend verification email"}
          </button>
        </div>
      )}

      <ErrorBox message={error} />
      {!owner ? (
        <p>Ask the account owner to manage the subscription.</p>
      ) : !billing.checkoutReady ? (
        <p>Stripe setup is pending. Contact the installation administrator.</p>
      ) : hasActiveSub ? (
        <p>Change plans, update your payment method, or cancel in Manage subscription.</p>
      ) : (
        <Pricing
          busy={busy || !emailVerified}
          annualAvailable={billing.annualReady ?? false}
          defaultInterval={readPreferredInterval()}
          onChoose={(plan, interval) => openStripe(plan, interval)}
        />
      )}
    </div>
  );
}
