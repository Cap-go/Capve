import { oauthReturnTo } from "../lib/oauth";
import { FOUNDING_OFFER, isBillingInterval, isPlanId } from "../../shared/billing";
import { FormEvent, useEffect, useRef, useState } from "react";
import { Link, Navigate, useNavigate } from "react-router-dom";
import { ErrorBox, Field, Shell } from "../components/ui";
import { trackGoal } from "../lib/analytics";
import { api } from "../lib/api";
import { useAuth } from "../lib/auth";

export function LoginPage() {
  const { user, setUser } = useAuth();
  const navigate = useNavigate();
  const returnTo = oauthReturnTo(window.location.search, window.location.origin);
  useEffect(() => {
    if (user && returnTo) window.location.assign(returnTo);
  }, [user, returnTo]);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  if (user) return returnTo ? <p className="p-6">Continuing to authorization…</p> : <Navigate to="/app" replace />;

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const { user: next } = await api.login(email, password);
      setUser(next);
      if (!returnTo) navigate("/app");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Login failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Shell
      cta={
        <Link className="btn btn-ghost" to={returnTo ? `/register?returnTo=${encodeURIComponent(returnTo)}` : "/register"}>
          Create account
        </Link>
      }
    >
      <div className="mx-auto max-w-md px-6 py-16">
        <h1 className="text-3xl font-semibold">Sign in</h1>
        <p className="mt-2 text-[var(--velo-muted)]">Access your Capve dashboard.</p>
        <form className="card mt-8 space-y-4 p-6" onSubmit={onSubmit}>
          <Field label="Email" type="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
          <Field label="Password" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
          <div className="text-right text-sm">
            <Link className="underline" to="/forgot-password">
              Forgot password?
            </Link>
          </div>
          <ErrorBox message={error} />
          <button className="btn btn-primary w-full" type="submit" disabled={busy}>
            {busy ? "Signing in…" : "Sign in"}
          </button>
        </form>
      </div>
    </Shell>
  );
}

export function RegisterPage() {
  const { user, setUser } = useAuth();
  const navigate = useNavigate();
  const returnTo = oauthReturnTo(window.location.search, window.location.origin);
  useEffect(() => {
    if (user && returnTo) window.location.assign(returnTo);
  }, [user, returnTo]);
  const params = new URLSearchParams(window.location.search);
  const selectedPlan = params.get("plan");
  const selectedInterval = params.get("interval");
  const plan = isPlanId(selectedPlan) ? selectedPlan : "starter";
  useEffect(() => {
    if (!isBillingInterval(selectedInterval)) return;
    try {
      window.sessionStorage.setItem("capve.preferred_interval", selectedInterval);
    } catch {
      // Ignore private-mode storage rejections.
    }
  }, [selectedInterval]);
  const [name, setName] = useState("");
  const [emailTips, setEmailTips] = useState(false);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  if (user) return returnTo ? <p className="p-6">Continuing to authorization…</p> : <Navigate to="/app/getting-started" replace />;

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const { user: next } = await api.register({ email, password, name: name || undefined, plan, emailTips });
      trackGoal("signup_completed", { plan });
      setUser(next);
      if (!returnTo) navigate("/app/getting-started");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Registration failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Shell
      cta={
        <Link className="btn btn-ghost" to={returnTo ? `/login?returnTo=${encodeURIComponent(returnTo)}` : "/login"}>
          Sign in
        </Link>
      }
    >
      <div className="mx-auto max-w-md px-6 py-16">
        <h1 className="text-3xl font-semibold">Create account</h1>
        <p className="mt-2 text-[var(--velo-muted)]">
          Try {plan === "pro" ? "Pro ($79/mo · 60M real clicks)" : "Starter ($29/mo · 2M real clicks)"} free for 14 days. No card required.
        </p>
        <p className="mt-2 rounded-lg border border-[#c9e87c] bg-[#f6fce6] px-3 py-2 text-xs text-[var(--velo-ink)]">
          <strong>Founding {FOUNDING_OFFER.spots}:</strong> Use code <span className="mono font-semibold">{FOUNDING_OFFER.code}</span> when subscribing for {FOUNDING_OFFER.discountPercent}% off for life.
        </p>
        <form className="card mt-8 space-y-4 p-6" onSubmit={onSubmit}>
          <Field label="Name" autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} />
          <Field label="Email" type="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
          <Field label="Password" type="password" autoComplete="new-password" required minLength={8} value={password} onChange={(e) => setPassword(e.target.value)} />
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" checked={emailTips} onChange={(e) => setEmailTips(e.target.checked)} />
            Email me setup tips to help track my first conversion. Unsubscribe anytime.
          </label>
          <ErrorBox message={error} />
          <p className="text-sm text-[var(--velo-muted)]">
            By creating an account, you agree to the{" "}
            <Link className="underline" to="/terms">
              Terms of Service
            </Link>{" "}
            and{" "}
            <Link className="underline" to="/privacy">
              Privacy Policy
            </Link>
            .
          </p>
          <button className="btn btn-primary w-full" type="submit" disabled={busy}>
            {busy ? "Creating…" : "Create account"}
          </button>
        </form>
      </div>
    </Shell>
  );
}

export function ForgotPasswordPage() {
  const [email, setEmail] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const res = await api.forgotPassword(email);
      setMessage(res.message);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Request failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Shell cta={<Link className="btn btn-ghost" to="/login">Back to sign in</Link>}>
      <div className="mx-auto max-w-md px-6 py-16">
        <h1 className="text-3xl font-semibold">Reset password</h1>
        <p className="mt-2 text-[var(--velo-muted)]">We will email you a reset link.</p>
        <form className="card mt-8 space-y-4 p-6" onSubmit={onSubmit}>
          <Field label="Email" type="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
          <ErrorBox message={error} />
          {message ? <p className="text-sm">{message}</p> : null}
          <button className="btn btn-primary w-full" type="submit" disabled={busy}>
            {busy ? "Sending…" : "Send reset link"}
          </button>
        </form>
      </div>
    </Shell>
  );
}

export function ResetPasswordPage() {
  const { setUser } = useAuth();
  const navigate = useNavigate();
  const token = new URLSearchParams(window.location.search).get("token") ?? "";
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const { user } = await api.resetPassword(token, password);
      setUser(user);
      navigate("/app");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Reset failed");
    } finally {
      setBusy(false);
    }
  }

  if (!token) {
    return (
      <Shell>
        <div className="mx-auto max-w-md px-6 py-16">
          <ErrorBox message="Missing reset token. Request a new link from the forgot password page." />
        </div>
      </Shell>
    );
  }

  return (
    <Shell cta={<Link className="btn btn-ghost" to="/login">Sign in</Link>}>
      <div className="mx-auto max-w-md px-6 py-16">
        <h1 className="text-3xl font-semibold">Choose a new password</h1>
        <form className="card mt-8 space-y-4 p-6" onSubmit={onSubmit}>
          <Field label="New password" type="password" autoComplete="new-password" required minLength={8} value={password} onChange={(e) => setPassword(e.target.value)} />
          <ErrorBox message={error} />
          <button className="btn btn-primary w-full" type="submit" disabled={busy}>
            {busy ? "Saving…" : "Update password"}
          </button>
        </form>
      </div>
    </Shell>
  );
}

export function VerifyEmailPage() {
  const { user, loading, refresh } = useAuth();
  const navigate = useNavigate();
  const token = new URLSearchParams(window.location.search).get("token") ?? "";
  const [state, setState] = useState<"working" | "done" | "error">(token ? "working" : "error");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const started = useRef(false);

  useEffect(() => {
    if (!token || started.current) return;
    started.current = true;
    api
      .verifyEmail(token)
      .then(async () => {
        trackGoal("email_verified");
        await refresh();
        setState("done");
      })
      .catch((err) => {
        setError(err instanceof Error ? err.message : "Verification failed");
        setState("error");
      });
  }, [token]);

  useEffect(() => {
    if (state !== "done") return;
    const timer = window.setTimeout(() => navigate("/app/getting-started", { replace: true }), 1200);
    return () => window.clearTimeout(timer);
  }, [state, navigate]);

  async function resendVerification() {
    setBusy(true);
    setNotice("");
    try {
      const res = await api.resendVerification();
      setNotice(res.already_verified ? "Your email is already verified." : "Verification email sent. Check your inbox.");
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "Could not send the email");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Shell cta={<Link className="btn btn-ghost" to="/app/getting-started">Dashboard</Link>}>
      <div className="mx-auto max-w-md px-6 py-16">
        <h1 className="text-3xl font-semibold">Verify email</h1>
        {state === "working" ? (
          <p className="mt-4 text-[var(--velo-muted)]">Verifying…</p>
        ) : state === "done" ? (
          <p className="mt-4">
            Your email is verified.{" "}
            <Link className="underline" to="/app/getting-started">
              Continue setup
            </Link>
            .
          </p>
        ) : (
          <div className="mt-4 space-y-3">
            {error ? <ErrorBox message={error} /> : (
              <p className="text-[var(--velo-muted)]">Verify your email to accept a team invite.</p>
            )}
            {loading ? null : user ? (
              <>
                {notice ? <p className="text-sm">{notice}</p> : null}
                <button className="btn btn-primary" disabled={busy} onClick={resendVerification} type="button">
                  {busy ? "Sending…" : "Resend verification email"}
                </button>
              </>
            ) : (
              <p className="text-sm text-[var(--velo-muted)]">
                {token ? "Sign in and use “Resend email” on the dashboard to get a new link." : "Sign in to resend the verification email."}
              </p>
            )}
          </div>
        )}
      </div>
    </Shell>
  );
}
