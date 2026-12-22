import { lazy, Suspense, useEffect, useState } from "react";
import { api, SESSION_RETRYING_LABEL, sessionView } from "./lib/api";
import { useAuth } from "./lib/auth";
import { isOnboardingDoneCached, markOnboardingDoneCached, markSetupGuideSettledCached } from "./lib/cache";
import { DOC_CONTENT } from "./lib/docs-content";
import { BrowserRouter, Navigate, Route, Routes, useLocation, useParams } from "react-router-dom";
import { DocsLayout } from "./components/DocsLayout";
import { AuthProvider } from "./lib/auth";
import { isSetupGuideSettled, resumeGettingStartedOnEntry } from "../shared/onboarding";
import { DASHBOARD_PATHS, dashboardEntryHref, legacyDashboardRedirect, type DashboardView } from "./lib/dashboard-route";
import {
  ForgotPasswordPage,
  LoginPage,
  RegisterPage,
  ResetPasswordPage,
  VerifyEmailPage,
} from "./pages/Auth";
import { ImprintPage, PrivacyPage, TermsPage } from "./pages/Legal";
import { NotFoundPage } from "./pages/NotFound";
import {
  CompareIndexPage,
  ComparePage,
  MigrateIndexPage,
  MigratePage,
} from "./marketing/pages/CompetitorPages";
import {
  FeaturePage,
  FeaturesIndexPage,
  SolutionPage,
  SolutionsIndexPage,
} from "./marketing/pages/FeaturePages";
import { FeaturedPage } from "./marketing/pages/FeaturedPage";
import { HomePage } from "./marketing/pages/HomePage";
import { IntegrationsPage } from "./marketing/pages/IntegrationsPage";
import { PricingPage } from "./marketing/pages/PricingPage";
import { SecurityPage } from "./marketing/pages/SecurityPage";
import { RouteMeta } from "./marketing/RouteMeta";

// The dashboard, its assistant and the OAuth consent screen are split out so the
// prerendered marketing and docs pages don't download and parse them.
const DashboardPage = lazy(() => import("./pages/Dashboard").then((m) => ({ default: m.DashboardPage })));
const OAuthConsentPage = lazy(() => import("./pages/OAuthConsent").then((m) => ({ default: m.OAuthConsentPage })));
const AssistantChat = lazy(() => import("./components/AssistantChat").then((m) => ({ default: m.AssistantChat })));

/** Blank app background while a split chunk loads (usually well under 300ms, so no spinner). */
const appFallback = <div className="app-frame" aria-busy="true" />;

function AppAssistant() {
  const { pathname } = useLocation();
  if (!pathname.startsWith("/app")) return null;
  return (
    <Suspense fallback={null}>
      <AssistantChat />
    </Suspense>
  );
}

export function App() {
  return (
    <AuthProvider>
      <BrowserRouter>
        <AppRoutes />
        <AppAssistant />
      </BrowserRouter>
    </AuthProvider>
  );
}

/** Every route. scripts/prerender.tsx renders the same tree inside a StaticRouter. */
export function AppRoutes() {
  return (
    <>
      <RouteMeta />
      <Routes>
        <Route path="/" element={<HomePage />} />
        <Route path="/pricing" element={<PricingPage />} />
        <Route path="/integrations" element={<IntegrationsPage />} />
        <Route path="/features" element={<FeaturesIndexPage />} />
        <Route path="/features/:slug" element={<FeaturePage />} />
        <Route path="/solutions" element={<SolutionsIndexPage />} />
        <Route path="/solutions/:slug" element={<SolutionPage />} />
        <Route path="/compare" element={<CompareIndexPage />} />
        <Route path="/compare/:slug" element={<ComparePage />} />
        <Route path="/migrate" element={<MigrateIndexPage />} />
        <Route path="/migrate/:slug" element={<MigratePage />} />
        <Route path="/security" element={<SecurityPage />} />
        <Route path="/featured" element={<FeaturedPage />} />
        <Route path="/imprint" element={<ImprintPage />} />
        <Route path="/privacy" element={<PrivacyPage />} />
        <Route path="/terms" element={<TermsPage />} />
        <Route path="/oauth/consent" element={<Suspense fallback={appFallback}><OAuthConsentPage /></Suspense>} />
        <Route path="/login" element={<LoginPage />} />
        <Route path="/register" element={<RegisterPage />} />
        <Route path="/forgot-password" element={<ForgotPasswordPage />} />
        <Route path="/reset-password" element={<ResetPasswordPage />} />
        <Route path="/verify-email" element={<VerifyEmailPage />} />
        <Route path="/app" element={<LegacyDashboardRedirect />} />
        <Route path="/app/campaign/:section" element={<LegacyDashboardRedirect />} />
        <Route path="/app/campaigns/:campaignId/:section?" element={<Suspense fallback={appFallback}><DashboardPage page="campaigns" /></Suspense>} />
        {Object.entries(DASHBOARD_PATHS).map(([page, path]) => (
          <Route key={page} path={path} element={<Suspense fallback={appFallback}><DashboardPage page={page as DashboardView} /></Suspense>} />
        ))}
        <Route path="/docs" element={<DocsLayout />}>
          {Object.entries(DOC_CONTENT).map(([slug, Page]) =>
            slug ? (
              <Route key={slug} path={slug} element={<Page />} />
            ) : (
              <Route key="index" index element={<Page />} />
            ),
          )}
          <Route path="*" element={<NotFoundPage embedded />} />
        </Route>
        <Route path="*" element={<NotFoundPage />} />
      </Routes>
    </>
  );
}

function LegacyDashboardRedirect() {
  const { search, hash } = useLocation();
  const { section } = useParams();
  const legacy = legacyDashboardRedirect(search, section);
  if (legacy !== null) return <Navigate to={legacy + hash} replace />;
  return <DashboardEntry />;
}

function DashboardEntry() {
  const { search, hash } = useLocation();
  const { user, loading, unreachable } = useAuth();
  const accountId = user?.account_id ?? user?.id;
  const cachedDone = isOnboardingDoneCached(accountId);
  const [target, setTarget] = useState<{ accountId: string; showOnboarding: boolean } | null>(() =>
    accountId && cachedDone ? { accountId, showOnboarding: false } : null,
  );
  useEffect(() => {
    if (!accountId || isOnboardingDoneCached(accountId)) return;
    let cancelled = false;
    api.onboarding().then((status) => {
      const showOnboarding = resumeGettingStartedOnEntry(status);
      markOnboardingDoneCached(accountId, !showOnboarding);
      markSetupGuideSettledCached(accountId, isSetupGuideSettled(status));
      if (!cancelled) setTarget({ accountId, showOnboarding });
    }).catch(() => { if (!cancelled) setTarget({ accountId, showOnboarding: true }); });
    return () => { cancelled = true; };
  }, [accountId]);
  const view = sessionView(loading, unreachable, user);
  if (view === "retrying") return <p className="p-6" role="status">{SESSION_RETRYING_LABEL}</p>;
  if (view === "loading") return <p className="p-6" role="status">Loading…</p>;
  if (view === "login" || !user) return <Navigate to="/login" replace />;
  if (cachedDone) return <Navigate to={dashboardEntryHref(false, search, hash)} replace />;
  if (!target || target.accountId !== accountId) return <p className="p-6" role="status">Loading your account…</p>;
  return <Navigate to={dashboardEntryHref(target.showOnboarding, search, hash)} replace />;
}
