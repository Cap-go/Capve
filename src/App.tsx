import { Suspense, useEffect, useState } from "react";
import { useAuth } from "./lib/auth";
import { BRAND_NAME } from "./lib/constants";
import { loadOnboarding } from "./lib/dashboard-preload";
import { DOC_CONTENT } from "./lib/docs-content";
import { lazyReload } from "./lib/lazy-reload";
import { BrowserRouter, Navigate, Route, Routes, useLocation, useParams } from "react-router-dom";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { DocsLayout } from "./components/DocsLayout";
import { AuthProvider } from "./lib/auth";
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
import { HomePage } from "./marketing/pages/HomePage";
import { PricingPage } from "./marketing/pages/PricingPage";
import { SecurityPage } from "./marketing/pages/SecurityPage";
import { RouteMeta } from "./marketing/RouteMeta";

// The dashboard, its assistant and the OAuth consent screen are split out so the
// prerendered marketing and docs pages don't download and parse them.
const DashboardPage = lazyReload(() => import("./pages/Dashboard").then((m) => ({ default: m.DashboardPage })));
const OAuthConsentPage = lazyReload(() => import("./pages/OAuthConsent").then((m) => ({ default: m.OAuthConsentPage })));
const AssistantChat = lazyReload(() => import("./components/AssistantChat").then((m) => ({ default: m.AssistantChat })));

/** Shell chrome while the dashboard chunk loads, so the page is never a blank grey frame. */
function DashboardFallback() {
  return (
    <div className="app-frame" role="status" aria-live="polite" aria-busy="true">
      <div className="app-shell">
        <aside className="app-sidebar" aria-hidden="true">
          <div className="app-sidebar-top">
            <span className="app-brand">
              <img src="/logo.svg" alt="" width={24} height={24} />
              <span className="nav-label">{BRAND_NAME}</span>
            </span>
          </div>
        </aside>
        <main className="app-main">
          <p>Loading your dashboard…</p>
        </main>
      </div>
    </div>
  );
}

const consentFallback = (
  <div className="app-loading" role="status">
    Loading…
  </div>
);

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
        <ErrorBoundary>
          <AppRoutes />
        </ErrorBoundary>
        <ErrorBoundary compact>
          <AppAssistant />
        </ErrorBoundary>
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
        <Route path="/features" element={<FeaturesIndexPage />} />
        <Route path="/features/:slug" element={<FeaturePage />} />
        <Route path="/solutions" element={<SolutionsIndexPage />} />
        <Route path="/solutions/:slug" element={<SolutionPage />} />
        <Route path="/compare" element={<CompareIndexPage />} />
        <Route path="/compare/:slug" element={<ComparePage />} />
        <Route path="/migrate" element={<MigrateIndexPage />} />
        <Route path="/migrate/:slug" element={<MigratePage />} />
        <Route path="/security" element={<SecurityPage />} />
        <Route path="/imprint" element={<ImprintPage />} />
        <Route path="/privacy" element={<PrivacyPage />} />
        <Route path="/terms" element={<TermsPage />} />
        <Route path="/oauth/consent" element={<Suspense fallback={consentFallback}><OAuthConsentPage /></Suspense>} />
        <Route path="/login" element={<LoginPage />} />
        <Route path="/register" element={<RegisterPage />} />
        <Route path="/forgot-password" element={<ForgotPasswordPage />} />
        <Route path="/reset-password" element={<ResetPasswordPage />} />
        <Route path="/verify-email" element={<VerifyEmailPage />} />
        <Route path="/app" element={<LegacyDashboardRedirect />} />
        <Route path="/app/campaign/:section" element={<LegacyDashboardRedirect />} />
        <Route path="/app/campaigns/:campaignId/:section?" element={<Suspense fallback={<DashboardFallback />}><DashboardPage page="campaigns" /></Suspense>} />
        {Object.entries(DASHBOARD_PATHS).map(([page, path]) => (
          <Route key={page} path={path} element={<Suspense fallback={<DashboardFallback />}><DashboardPage page={page as DashboardView} /></Suspense>} />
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
  const { user, loading } = useAuth();
  const [target, setTarget] = useState<{ accountId: string; showOnboarding: boolean } | null>(null);
  const accountId = user?.account_id ?? user?.id;
  useEffect(() => {
    if (!accountId) return;
    let cancelled = false;
    loadOnboarding().then((status) => {
      if (!cancelled) setTarget({ accountId, showOnboarding: !status.complete && !status.dismissed });
    }).catch(() => { if (!cancelled) setTarget({ accountId, showOnboarding: true }); });
    return () => { cancelled = true; };
  }, [accountId]);
  if (loading) return <p className="p-6" role="status">Loading…</p>;
  if (!user) return <Navigate to="/login" replace />;
  if (!target || target.accountId !== accountId) return <p className="p-6" role="status">Loading your account…</p>;
  return <Navigate to={dashboardEntryHref(target.showOnboarding, search, hash)} replace />;
}
