import { GettingStartedPanel } from "../components/GettingStartedPanel";
import type { BillingStatus } from "../../shared/billing";
import { BillingPanel, ReportingLock, TrialBanner } from "../components/BillingPanel";
import { trackGoal } from "../lib/analytics";
import { FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { Link, Navigate, useNavigate, useParams } from "react-router-dom";
import { AppShell, type AppNavItem } from "../components/AppShell";
import { AdminPanel } from "../components/AdminPanel";
import { AccountSettingsPanel, TrackingDomainPicker } from "../components/AccountSettingsPanel";
import { BiddingPanel } from "../components/BiddingPanel";
import { AutomationPanel } from "../components/AutomationPanel";
import { CampaignReportPanel } from "../components/CampaignReport";
import { ApiConnectionsPanel } from "../components/ApiConnectionsPanel";
import { EntityPanel } from "../components/EntityPanel";
import { OffersPanel } from "../components/OffersPanel";
import { PathEditor } from "../components/PathEditor";
import { PostbackList } from "../components/PostbackList";
import { RoutingRules } from "../components/RoutingRules";
import { TrafficFilterPanel } from "../components/TrafficFilterPanel";
import { McpPanel } from "../components/McpPanel";
import { OpsPanel, NotesPanel } from "../components/OpsPanel";
import { CodeBlock } from "../components/CodeBlock";
import { PostbackLinkBuilder } from "../components/PostbackLinkBuilder";
import {
  CopyButton,
  ErrorBox,
  Field,
  SavedNote,
  SecretBox,
  SelectField,
  confirmDelete,
  useSaveState,
} from "../components/ui";
import { snippetScriptTag } from "../lib/integration-examples";

/** Shown in the destination field, same idea as the outgoing-postback placeholder. */
const DESTINATION_EXAMPLE = "https://network.example/offer?subid1={click_id}";
import {
  api,
  cachedRequest,
  formatMoney,
  SESSION_RETRYING_LABEL,
  sessionView,
  formatMoneyTotals,
  formatPercent,
  otherCurrencies,
  type Affiliate,
  type Brand,
  type CampaignReportRow,
  type ClickLogRow,
  type ConversionLogRow,
  type Group,
  type LogPage,
  type Offer,
  type Program,
  type ProgramStats,
  type PostbackKey,
  type ProgramTracking,
  type TrafficSource,
} from "../lib/api";
import {
  cacheGeneration,
  invalidateAccountCache,
  isSetupGuideSettledCached,
  markOnboardingDoneCached,
  markSetupGuideSettledCached,
  onCacheInvalidated,
  readCached,
  writeCached,
} from "../lib/cache";
import { recordViewReady } from "../lib/perf";
import { sourcesApi, type SourceLink } from "../lib/sources-api";
import { useAuth } from "../lib/auth";
import { appBaseUrl } from "../lib/constants";
import { eventLabel, eventName, sortEvents } from "../lib/events";
import { CampaignSourcePanel } from "../components/SourceTemplates";
import { BrandPicker, type BrandPickerValue } from "../components/BrandPicker";
import { CampaignList } from "../components/CampaignList";
import {
  campaignReportPeriodKey,
  fetchCampaignReport,
  ReportRefreshMemory,
  shouldApplyReportResult,
  StatsRequestGate,
} from "../lib/campaign-report-refresh";
import { initialCampaignRange, type PeriodRange } from "../components/PeriodSelector";
import { CampaignPerformance } from "../components/CampaignPerformance";
import { CampaignCreatives } from "../components/CampaignCreatives";
import { CampaignCreativeList } from "../components/CampaignCreativeList";
import { ClickIdUrlHint } from "../components/ClickIdUrlHint";
import {
  CAMPAIGN_SECTIONS,
  CAMPAIGNS_LIST_PATH,
  campaignHref,
  isCampaignSection,
  type CampaignSection,
} from "../lib/campaign-route";

import {
  isSetupGuideSettled,
  resumeGettingStartedOnEntry,
  showGettingStartedInNav,
} from "../../shared/onboarding";
import { DASHBOARD_PATHS, type DashboardView } from "../lib/dashboard-route";

const DASHBOARD_NAV: AppNavItem<DashboardView>[] = [
  { key: "gettingStarted", label: "Getting started", icon: "docs", group: "Tracking" },
  { key: "campaigns", label: "Campaigns", icon: "campaigns", group: "Tracking" },
  { key: "reports", label: "Reports", icon: "reports", group: "Tracking" },
  { key: "sources", label: "Traffic sources", icon: "sources", group: "Inventory" },
  { key: "apiConnections", label: "API connections", icon: "lock", group: "Inventory" },
  { key: "networks", label: "Affiliate networks", icon: "networks", group: "Inventory" },
  { key: "offers", label: "Offers", icon: "offers", group: "Inventory" },
  { key: "landers", label: "Landers", icon: "landers", group: "Inventory" },
  { key: "groups", label: "Groups", icon: "groups", group: "Inventory" },
  { key: "billing", label: "Billing", icon: "settings", group: "Workspace" },
  { key: "settings", label: "Settings", icon: "settings", group: "Workspace" },
  { key: "mcp", label: "AI / MCP", icon: "mcp", group: "Workspace" },
];

const PAGE_COPY: Record<DashboardView, { title: string; description: string }> = {
  gettingStarted: { title: "Getting started", description: "Follow your first click all the way to a conversion." },
  billing: { title: "Billing", description: "Plan, trial, traffic allowance, and subscription." },
  campaigns: { title: "Campaigns", description: "Tracking links, paths, postbacks, and live stats per campaign." },
  reports: { title: "Reports", description: "Compare campaigns, drill into dimensions, and export data." },
  sources: { title: "Traffic sources", description: "Where clicks come from, their tokens, cost model, and postbacks." },
  apiConnections: {
    title: "API connections",
    description: "Advertising platform tokens, sync health, and brand postback setup.",
  },
  networks: { title: "Affiliate networks", description: "Networks that send conversions back to Capve." },
  offers: { title: "Offers", description: "Deals per brand. Active campaigns count this payout when a postback sends no amount." },
  landers: { title: "Landers", description: "Pre-sell pages shown before the offer." },
  groups: { title: "Groups", description: "Organize campaigns for filtering and reports." },
  settings: { title: "Settings", description: "Account, team, tracking domains, and operations." },
  mcp: { title: "AI / MCP", description: "Connect AI assistants to this account." },
  admin: { title: "Admin", description: "Platform overview, Stripe setup, and support access." },
};

const LOG_PAGE_SIZE = 50;

/** Shown once after creating a campaign, only while that campaign stays selected. */
type CampaignSecret = { programId: string; secret: string };
type AffiliateLink = { programId: string; url: string };

/** Origin of the tracking host (the Worker's APP_URL) taken from the postback URL. */
function decodePostbackKey(postbackUrl: string): string | undefined {
  const key = postbackUrl.match(/[?&]key=([^&]+)/)?.[1];
  if (!key) return undefined;
  try {
    return decodeURIComponent(key);
  } catch {
    return key;
  }
}

function trackingOrigin(tracking: ProgramTracking | null): string {
  if (tracking) {
    try {
      return new URL(tracking.postback_url).origin;
    } catch {
      // fall through
    }
  }
  return appBaseUrl();
}

function dayStart(value: string): number | undefined {
  return value ? new Date(`${value}T00:00:00`).getTime() : undefined;
}

function dayEnd(value: string): number | undefined {
  return value ? new Date(`${value}T23:59:59.999`).getTime() : undefined;
}

export function DashboardPage({ page }: { page: DashboardView }) {
  const { user } = useAuth();
  const accountId = user?.account_id ?? user?.id;
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const refresh = (event: Event) => {
      if (accountId && (event as CustomEvent<{ accountId: string }>).detail?.accountId === accountId) {
        invalidateAccountCache(accountId, "mutation");
        setRevision(value => value + 1);
      }
    };
    window.addEventListener("capve:assistant-mutation", refresh);
    return () => window.removeEventListener("capve:assistant-mutation", refresh);
  }, [accountId]);
  // Each dashboard panel owns its fetched data. Remount them after a confirmed write;
  // the assistant is outside this tree, so its dialog and conversation stay open.
  return <DashboardContent key={`${user?.id}:${accountId}:${revision}`} page={page} />;
}

function campaignReportCacheKey(range: PeriodRange): string {
  const params = new URLSearchParams();
  if (range.from != null) params.set("from", String(range.from));
  if (range.to != null) params.set("to", String(range.to));
  const qs = params.toString();
  return `/api/reports/campaigns${qs ? `?${qs}` : ""}`;
}

function DashboardContent({ page }: { page: DashboardView }) {
  const { user, loading, logout, unreachable } = useAuth();
  const accountId = user?.account_id ?? user?.id ?? null;
  const navigate = useNavigate();
  const { section: sectionParam, campaignId = "" } = useParams();
  const section: CampaignSection = isCampaignSection(sectionParam) ? sectionParam : "performance";
  const inCampaign = Boolean(campaignId);

  const [billing, setBilling] = useState<BillingStatus | null>(
    () => readCached<BillingStatus>(accountId, "/api/billing")?.data ?? null,
  );
  // Settled cache is separate from entry-done (dismissed): dismissed-only keeps Getting started visible.
  const [guideInNav, setGuideInNav] = useState(() => !isSetupGuideSettledCached(accountId));
  const billingSeqRef = useRef(0);
  const billingAccountRef = useRef(accountId);
  billingAccountRef.current = accountId;
  useEffect(() => {
    setGuideInNav(!isSetupGuideSettledCached(accountId));
    if (!accountId) return;
    let cancelled = false;
    api.onboarding().then((status) => {
      if (cancelled) return;
      setGuideInNav(showGettingStartedInNav(status));
      markOnboardingDoneCached(accountId, !resumeGettingStartedOnEntry(status));
      markSetupGuideSettledCached(accountId, isSetupGuideSettled(status));
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [accountId]);
  const refreshBilling = useCallback(async (fresh = true): Promise<BillingStatus | null> => {
    const currentAccountId = billingAccountRef.current;
    if (!currentAccountId) return null;
    const seq = ++billingSeqRef.current;
    if (!fresh) {
      const hit = readCached<BillingStatus>(currentAccountId, "/api/billing");
      if (hit?.fresh) {
        setBilling(hit.data);
        return hit.data;
      }
    }
    const value = await api.billing();
    if (seq !== billingSeqRef.current || billingAccountRef.current !== currentAccountId) return null;
    writeCached(currentAccountId, "/api/billing", value);
    setBilling(value);
    return value;
  }, []);
  const reportsLocked = billing?.reportsAllowed === false;
  useEffect(() => {
    if (!user || !accountId) return;
    let cancelled = false;
    const refresh = (fresh = false) => {
      if (cancelled) return;
      void refreshBilling(fresh).catch(() => {});
    };
    refresh(false);
    const interval = window.setInterval(() => refresh(true), 60_000);
    const onFocus = () => refresh(false);
    const onChanged = () => refresh(true);
    window.addEventListener("focus", onFocus);
    window.addEventListener("capve:billing-changed", onChanged);
    return () => {
      cancelled = true;
      billingSeqRef.current += 1;
      window.clearInterval(interval);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("capve:billing-changed", onChanged);
    };
  }, [user, accountId, refreshBilling]);

  const initialPrograms = readCached<{ programs: Program[] }>(accountId, "/api/programs");
  const [programs, setPrograms] = useState<Program[]>(() => initialPrograms?.data.programs ?? []);
  const [programsLoaded, setProgramsLoaded] = useState(() => Boolean(initialPrograms));
  const [sources, setSources] = useState<TrafficSource[]>(
    () => readCached<{ traffic_sources: TrafficSource[] }>(accountId, "/api/entities/traffic-sources")?.data.traffic_sources ?? [],
  );
  const [sourcesReady, setSourcesReady] = useState(
    () => Boolean(readCached<{ traffic_sources: TrafficSource[] }>(accountId, "/api/entities/traffic-sources")),
  );
  const [groups, setGroups] = useState<Group[]>(
    () => readCached<{ groups: Group[] }>(accountId, "/api/entities/groups")?.data.groups ?? [],
  );
  const [brands, setBrands] = useState<Brand[]>(
    () => readCached<{ brands: Brand[] }>(accountId, "/api/entities/brands")?.data.brands ?? [],
  );
  const [brandsReady, setBrandsReady] = useState(
    () => Boolean(readCached<{ brands: Brand[] }>(accountId, "/api/entities/brands")),
  );
  const [apiConnectionsMissing, setApiConnectionsMissing] = useState(false);
  const selectedId = campaignId;
  const [stats, setStats] = useState<ProgramStats | null>(null);
  const [tracking, setTracking] = useState<ProgramTracking | null>(null);
  const [programName, setProgramName] = useState("");
  const [destinationUrl, setDestinationUrl] = useState("");
  const [newSourceId, setNewSourceId] = useState("");
  const [newGroupId, setNewGroupId] = useState("");
  const [newBrand, setNewBrand] = useState<BrandPickerValue>({ brandId: "", locked: false });
  const [affiliateName, setAffiliateName] = useState("");
  const [lastLink, setLastLink] = useState<AffiliateLink | null>(null);
  const [secretOnce, setSecretOnce] = useState<CampaignSecret | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [creating, setCreating] = useState(false);
  const [reportPeriod, setReportPeriod] = useState<PeriodRange>(initialCampaignRange);
  const initialReport = readCached<{ campaigns: CampaignReportRow[] }>(
    accountId,
    campaignReportCacheKey(reportPeriod),
  );
  const [reportRows, setReportRows] = useState<CampaignReportRow[] | null>(
    () => initialReport?.data.campaigns ?? null,
  );
  const [reportsLoading, setReportsLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [reportsError, setReportsError] = useState("");
  const [reportEpoch, setReportEpoch] = useState(0);
  const reportGate = useRef(new StatsRequestGate());
  const reportLoads = useRef(new ReportRefreshMemory());
  const reportAccount = user?.account_id ?? user?.id ?? "";
  const mountedAtRef = useRef(typeof performance !== "undefined" ? performance.now() : 0);

  useEffect(() => {
    if (!user || !accountId) return;
    let cancelled = false;
    const cached = readCached<{ programs: Program[] }>(accountId, "/api/programs");
    if (cached) {
      setPrograms(cached.data.programs);
      setProgramsLoaded(true);
      if (cached.fresh) return;
    } else {
      setProgramsLoaded(false);
    }
    cachedRequest<{ programs: Program[] }>("/api/programs", { fresh: Boolean(cached) })
      .then(({ programs: items }) => {
        if (!cancelled) setPrograms(items);
      })
      .catch((err) => {
        if (!cancelled && !cached) setError(err instanceof Error ? err.message : "Failed to load campaigns");
      })
      .finally(() => {
        if (!cancelled) setProgramsLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, [user, accountId]);

  // Nav badge only: one fetch per account/session. The API connections page refreshes it after saves.
  useEffect(() => {
    if (!user || !accountId) return;
    let cancelled = false;
    sourcesApi
      .apiConnections()
      .then((summary) => {
        if (!cancelled) setApiConnectionsMissing(summary.missing_required);
      })
      .catch(() => {
        if (!cancelled) setApiConnectionsMissing(false);
      });
    return () => {
      cancelled = true;
    };
  }, [user, accountId]);

  // Source, group and brand pickers; backed by client SWR cache so navigating back to campaigns is instant.
  useEffect(() => {
    if (!user || !accountId || page !== "campaigns") return;
    cachedRequest<{ traffic_sources: TrafficSource[] }>("/api/entities/traffic-sources")
      .then(({ traffic_sources }) => {
        setSources(traffic_sources);
        setSourcesReady(true);
      })
      .catch(() => {
        setSourcesReady(true);
      });
    cachedRequest<{ groups: Group[] }>("/api/entities/groups")
      .then(({ groups: items }) => setGroups(items))
      .catch(() => {});
    cachedRequest<{ brands: Brand[] }>("/api/entities/brands")
      .then(({ brands: items }) => {
        setBrands(items);
        setBrandsReady(true);
      })
      .catch(() => {
        setBrandsReady(true);
      });
  }, [user, accountId, page]);

  // A stale error from another section or campaign must not linger.
  useEffect(() => {
    setError("");
  }, [page, sectionParam, selectedId]);

  useEffect(() => {
    if (inCampaign && !isCampaignSection(sectionParam)) {
      navigate(campaignHref(campaignId), { replace: true });
    }
  }, [inCampaign, sectionParam, campaignId, navigate]);

  const onPeriodChange = useCallback((range: PeriodRange) => {
    setReportPeriod((prev) => (prev.from === range.from && prev.to === range.to ? prev : range));
  }, []);

  const onRefreshReports = useCallback(() => {
    if (reportsLocked || refreshing) return;
    reportGate.current.abort();
    setReportsError("");
    setRefreshing(true);
    setReportEpoch((epoch) => epoch + 1);
  }, [reportsLocked, refreshing]);

  useEffect(() => {
    const snapshot = {
      epoch: reportEpoch,
      period: campaignReportPeriodKey(reportPeriod),
      account: reportAccount,
      userId: user?.id ?? "",
      inCampaign,
      page,
      locked: reportsLocked,
    };
    const keepRows = reportLoads.current.keepRows(snapshot);
    if (reportsLocked) {
      reportGate.current.abort();
      setReportRows(null);
      setReportsLoading(false);
      setRefreshing(false);
      setReportsError("");
      return;
    }
    if (!user || !accountId || inCampaign || page !== "campaigns") {
      reportGate.current.abort();
      setRefreshing(false);
      return;
    }

    const cacheKey = campaignReportCacheKey(reportPeriod);
    const forceFresh = keepRows;
    const cached = !forceFresh ? readCached<{ campaigns: CampaignReportRow[] }>(accountId, cacheKey) : null;

    if (cached) {
      setReportRows(cached.data.campaigns);
      setReportsLoading(false);
      setReportsError("");
      recordViewReady(
        "campaigns",
        (typeof performance !== "undefined" ? performance.now() : 0) - mountedAtRef.current,
        cached.fresh ? "client-cache" : "client-swr",
      );
      if (cached.fresh) {
        setRefreshing(false);
        return;
      }
    } else if (!keepRows) {
      // A date change drops the previous period's numbers. A refresh keeps them
      // until the new stats arrive, and a failed refresh must not blank the table.
      setReportRows(null);
    }

    const { id, signal } = reportGate.current.begin();
    setReportsLoading(!cached);
    setReportsError("");
    setRefreshing(keepRows || Boolean(cached));
    let gone = false;

    const gen = cacheGeneration(accountId);
    void (async () => {
      const result = await fetchCampaignReport(
        (next) =>
          api
            .campaignReports({ from: reportPeriod.from, to: reportPeriod.to, fresh: forceFresh }, next)
            .then((body) => body.campaigns),
        signal,
      );
      if (gone || !shouldApplyReportResult(reportGate.current, id, signal)) return;
      if (!result.ok) {
        if (result.aborted) return;
        console.error("Campaign reports failed:", result.error);
        setReportsLoading(false);
        setRefreshing(false);
        if (!cached) setReportsError(result.error);
        return;
      }
      writeCached(accountId, cacheKey, { campaigns: result.rows }, Date.now(), gen);
      setReportRows(result.rows);
      setReportsLoading(false);
      setRefreshing(false);
      if (!cached) {
        recordViewReady(
          "campaigns",
          (typeof performance !== "undefined" ? performance.now() : 0) - mountedAtRef.current,
          "origin",
        );
      }
    })();

    return () => {
      gone = true;
      reportGate.current.abort();
    };
  }, [user, accountId, inCampaign, page, reportsLocked, reportPeriod, reportEpoch, reportAccount]);

  // Only fetch all-time affiliate stats on the Tracking tab, and tracking metadata on Tracking/Paths tabs.
  // Previously these ran unconditionally on Performance, triggering an unbounded all-time clicks scan.
  const needsStats = Boolean(selectedId) && section === "tracking";
  const needsTracking = Boolean(selectedId) && (section === "tracking" || section === "paths");
  const [detailVersion, setDetailVersion] = useState(0);
  const lastDetailVersion = useRef(0);

  useEffect(() => {
    const restarted = detailVersion !== lastDetailVersion.current;
    lastDetailVersion.current = detailVersion;
    if (!user || !accountId || !selectedId) {
      setStats(null);
      setTracking(null);
      return;
    }

    let cancelled = false;
    let pending = 0;
    let unsubscribe: (() => void) | null = null;
    const finishPending = () => {
      pending -= 1;
      if (pending <= 0 && unsubscribe) {
        unsubscribe();
        unsubscribe = null;
      }
    };

    if (needsStats && !reportsLocked) {
      const statsKey = `/api/programs/${selectedId}/stats`;
      const cachedStats = readCached<ProgramStats>(accountId, statsKey);
      if (cachedStats) {
        setStats(cachedStats.data);
      } else if (!restarted) {
        setStats(null);
      }
      if (!cachedStats?.fresh) {
        pending += 1;
        const gen = cacheGeneration(accountId);
        api
          .stats(selectedId)
          .then((data) => {
            if (!cancelled && cacheGeneration(accountId) === gen) {
              writeCached(accountId, statsKey, data, Date.now(), gen);
              setStats(data);
            }
          })
          .catch((err) => {
            if (!cancelled && !cachedStats) setError(err instanceof Error ? err.message : "Failed to load stats");
          })
          .finally(finishPending);
      }
    }

    if (needsTracking) {
      const trackingKey = `/api/programs/${selectedId}/tracking`;
      const cachedTracking = readCached<{ tracking: ProgramTracking }>(accountId, trackingKey);
      if (cachedTracking) {
        setTracking(cachedTracking.data.tracking);
      } else if (!restarted) {
        setTracking(null);
      }
      if (!cachedTracking?.fresh) {
        pending += 1;
        const gen = cacheGeneration(accountId);
        api
          .tracking(selectedId)
          .then((payload) => {
            if (!cancelled && cacheGeneration(accountId) === gen) {
              writeCached(accountId, trackingKey, payload, Date.now(), gen);
              setTracking(payload.tracking);
            }
          })
          .catch(() => {
            if (!cancelled && !cachedTracking) setTracking(null);
          })
          .finally(finishPending);
      }
    }

    if (pending > 0) {
      unsubscribe = onCacheInvalidated((invalidated, reason) => {
        if (!cancelled && reason === "mutation" && (!invalidated || invalidated === accountId)) {
          setDetailVersion((v) => v + 1);
        }
      });
    }

    return () => {
      cancelled = true;
      if (unsubscribe) {
        unsubscribe();
        unsubscribe = null;
      }
    };
  }, [user, selectedId, accountId, reportsLocked, needsStats, needsTracking, detailVersion]);

  const view = sessionView(loading, unreachable, user);
  if (view === "retrying" || view === "loading") {
    return (
      <div className="app-loading" role="status">
        {view === "retrying" ? SESSION_RETRYING_LABEL : "Loading…"}
      </div>
    );
  }

  if (view === "login" || !user) {
    return <Navigate to="/login" replace />;
  }

  if (page === "admin" && !user.is_platform_admin) return <Navigate to={CAMPAIGNS_LIST_PATH} replace />;

  const canWrite = (user.role ?? "owner") !== "viewer";

  async function createProgram(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const { program, convert_secret } = await api.createProgram({
        name: programName,
        destination_url: destinationUrl,
        traffic_source_id: newSourceId,
        group_id: newGroupId,
        brand_id: newBrand.locked ? newBrand.brandId || null : null,
        brand_locked: newBrand.locked ? 1 : 0,
      });
      setPrograms((prev) => [program, ...prev]);
      trackGoal("campaign_created");
      setSecretOnce({ programId: program.id, secret: convert_secret });
      navigate(campaignHref(program.id, "tracking"));
      setProgramName("");
      setDestinationUrl("");
      setNewSourceId("");
      setNewGroupId("");
      setNewBrand({ brandId: "", locked: false });
      setCreating(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create campaign");
    } finally {
      setBusy(false);
    }
  }

  function replaceProgram(program: Program) {
    setPrograms((prev) => prev.map((item) => (item.id === program.id ? program : item)));
    setStats((prev) => (prev && prev.program.id === program.id ? { ...prev, program } : prev));
  }

  async function createAffiliate(e: FormEvent) {
    e.preventDefault();
    if (!selectedId) return;
    const programId = selectedId;
    setBusy(true);
    setError("");
    try {
      const { tracking_url } = await api.createAffiliate(programId, affiliateName);
      setAffiliateName("");
      setLastLink({ programId, url: tracking_url });
      if (reportsLocked) return;
      const nextStats = await api.stats(programId);
      setStats((prev) => (prev && prev.program.id !== programId ? prev : nextStats));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create affiliate");
    } finally {
      setBusy(false);
    }
  }

  async function cloneSelectedProgram() {
    if (!selectedId) return;
    const name = programs.find((p) => p.id === selectedId)?.name ?? "this campaign";
    if (!window.confirm(`Clone campaign "${name}"?`)) return;
    setBusy(true);
    setError("");
    try {
      const { program } = await api.cloneProgram(selectedId);
      setPrograms((prev) => [program, ...prev]);
      navigate(campaignHref(program.id, "general"));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not clone campaign");
    } finally {
      setBusy(false);
    }
  }

  async function deleteSelectedProgram(program: Program) {
    if (
      !confirmDelete(
        `campaign "${program.name}"`,
        "Its links stop redirecting. Clicks and conversions stay in reports (status: archived).",
      )
    ) {
      return;
    }
    setBusy(true);
    setError("");
    try {
      await api.deleteProgram(program.id);
      setPrograms((prev) => prev.filter((p) => p.id !== program.id));
      navigate(CAMPAIGNS_LIST_PATH);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not delete campaign");
    } finally {
      setBusy(false);
    }
  }

  const selectedProgram = campaignId
    ? (programs.find((p) => p.id === campaignId) ??
      (stats?.program.id === campaignId ? stats.program : undefined))
    : undefined;
  const visibleStats = !reportsLocked && stats && stats.program.id === selectedId ? stats : null;

  const navItems: AppNavItem<DashboardView>[] = [
    ...DASHBOARD_NAV.filter(({ key }) => {
      if (key === "gettingStarted" && !guideInNav) return false;
      if (user.impersonating && key === "mcp") return false;
      return true;
    }).map((item) =>
      item.key === "apiConnections" && apiConnectionsMissing ? { ...item, badge: true } : item,
    ),
    ...(user.is_platform_admin
      ? [{ key: "admin" as const, label: "Admin", icon: "admin" as const, group: "Workspace" }]
      : []),
  ];

  return (
    <AppShell
      items={navItems.map((item) => ({ ...item, href: DASHBOARD_PATHS[item.key] }))}
      active={page}
      email={user.email}
      onSignOut={async () => {
        if (!window.confirm("Sign out?")) return;
        await logout();
        window.location.href = "/login";
      }}
      title={inCampaign ? undefined : PAGE_COPY[page].title}
      description={inCampaign ? undefined : PAGE_COPY[page].description}
      notice={user.email_verified === false ? <VerifyEmailBanner /> : undefined}
      setupGuideHref={guideInNav ? undefined : DASHBOARD_PATHS.gettingStarted}
    >
      {page !== "billing" && <TrialBanner billing={billing} />}
      {reportsLocked && page !== "billing" && <ReportingLock billing={billing} />}
      <ErrorBox message={error} />

      {page !== "campaigns" ? (
        page === "gettingStarted" ? (
          <GettingStartedPanel key={user.account_id ?? user.id} user={user} />
        ) : page === "billing" ? (
          <BillingPanel
            billing={billing}
            owner={user.role === "owner" && !user.impersonating}
            emailVerified={user.email_verified !== false}
            onRefreshBilling={() => refreshBilling(true)}
          />
        ) : page === "admin" ? (
          <AdminPanel />
        ) : page === "reports" ? (
          reportsLocked ? null : (
            <CampaignReportPanel
              canWrite={canWrite}
              initialCampaignId={programs.find((p) => p.status !== "archived")?.id}
            />
          )
        ) : page === "settings" ? (
          <div className="space-y-6">
            <AccountSettingsPanel canWrite={(user.role ?? "owner") !== "viewer"} />
            <OpsPanel role={user.role ?? "owner"} accountId={user.account_id ?? user.id} />
          </div>
        ) : page === "mcp" ? (
          <McpPanel />
        ) : page === "offers" ? (
          <OffersPanel canWrite={canWrite} />
        ) : page === "apiConnections" ? (
          <ApiConnectionsPanel canWrite={canWrite} onMissingRequired={setApiConnectionsMissing} />
        ) : (
          <EntityPanel kind={page} canWrite={canWrite} />
        )
      ) : campaignId && !programsLoaded && !selectedProgram ? (
        <p className="text-sm text-[var(--velo-muted)]">Loading campaign…</p>
      ) : campaignId && !selectedProgram ? (
        <div className="card empty-state">
          <h2>Campaign not found</h2>
          <p>
            Nothing in this account uses id <span className="mono">{campaignId}</span>.
          </p>
          <Link className="btn btn-secondary" to={CAMPAIGNS_LIST_PATH}>
            All campaigns
          </Link>
        </div>
      ) : campaignId && selectedProgram ? (
        <OverviewPanel
          key={selectedId}
          section={section}
          reportsLocked={reportsLocked}
          busy={busy}
          canWrite={canWrite}
          secretOnce={secretOnce?.programId === selectedId ? secretOnce.secret : ""}
          lastLink={lastLink?.programId === selectedId ? lastLink.url : ""}
          selectedId={selectedId}
          selectedProgram={selectedProgram}
          sources={sources}
          groups={groups}
          brands={brands}
          tracking={tracking}
          visibleStats={visibleStats}
          affiliateName={affiliateName}
          onAffiliateNameChange={setAffiliateName}
          onCreateAffiliate={createAffiliate}
          onProgramSaved={replaceProgram}
          onError={setError}
          onClone={cloneSelectedProgram}
          onDelete={() => deleteSelectedProgram(selectedProgram)}
          onTrackingChanged={() =>
            api
              .tracking(selectedId)
              .then(({ tracking: t }) => setTracking(t))
              .catch(() => undefined)
          }
          onTestFunnelSent={() => setDetailVersion((v) => v + 1)}
        />
      ) : (
        <CampaignList
          programs={programs}
          reports={reportsLocked ? null : reportRows}
          sources={sources}
          brands={brands}
          brandsReady={brandsReady}
          sourcesReady={sourcesReady}
          accountId={accountId}
          loading={!programsLoaded}
          reportsLoading={reportsLoading}
          canWrite={canWrite}
          creating={creating}
          onToggleCreate={() => setCreating((open) => !open)}
          onPeriodChange={onPeriodChange}
          onRefresh={onRefreshReports}
          refreshing={refreshing}
          refreshDisabled={reportsLocked}
          reportsError={reportsError}
          createForm={
            canWrite && programsLoaded && (creating || programs.length === 0) ? (
              <form id="new-campaign" className="campaign-create space-y-3" onSubmit={createProgram}>
                <Field
                  label="New campaign name"
                  placeholder="PropellerAds — Casino DE"
                  value={programName}
                  onChange={(e) => setProgramName(e.target.value)}
                  required
                  autoFocus={programs.length > 0}
                />
                <Field
                  label="Destination URL (optional)"
                  type="url"
                  placeholder={DESTINATION_EXAMPLE}
                  value={destinationUrl}
                  onChange={(e) => setDestinationUrl(e.target.value)}
                />
                <ClickIdUrlHint
                  url={destinationUrl}
                  brandClickIdParam={
                    newBrand.locked && newBrand.brandId
                      ? brands.find((brand) => brand.id === newBrand.brandId)?.click_id_param
                      : null
                  }
                />
                <p className="text-sm text-[var(--velo-muted)]">
                  Leave empty to route through paths. Copy <span className="mono">{"{click_id}"}</span> or{" "}
                  <span className="mono">{"{clickid}"}</span> into the network sub ID, as in the example.{" "}
                  <span className="mono">[clickid]</span> on the traffic-source link is the source&apos;s
                  own placeholder (e.g. Adcash). The Adcash pixel on that source is{" "}
                  <span className="mono">cid={"{external_id}"}</span>.
                </p>
                <div className="grid grid-cols-2 gap-3">
                  <SelectField
                    label="Traffic source"
                    value={newSourceId}
                    onChange={setNewSourceId}
                    options={[{ value: "", label: "None" }, ...sources.map((s) => ({ value: s.id, label: s.name }))]}
                  />
                  <SelectField
                    label="Group"
                    value={newGroupId}
                    onChange={setNewGroupId}
                    options={[{ value: "", label: "None" }, ...groups.map((g) => ({ value: g.id, label: g.name }))]}
                  />
                </div>
                <BrandPicker
                  brands={brands}
                  value={newBrand}
                  onChange={setNewBrand}
                  onBrandsChange={setBrands}
                  disabled={busy}
                  hint="Optional. Leave on Auto to link from the offer, link host, or name. A chosen brand stays until you change it."
                />
                <button className="btn btn-primary" disabled={busy} type="submit">
                  {busy ? "Creating…" : "Create campaign"}
                </button>
                {programs.length === 0 && (
                  <p className="text-sm text-[var(--velo-muted)]">
                    A campaign gives you a tracking link and a postback URL.{" "}
                    <Link className="underline" to="/docs/start-a-campaign">
                      Start a campaign
                    </Link>
                  </p>
                )}
              </form>
            ) : null
          }
        />
      )}
    </AppShell>
  );
}

function OverviewPanel({
  section,
  reportsLocked,
  busy,
  canWrite,
  secretOnce,
  lastLink,
  selectedId,
  selectedProgram,
  sources,
  groups,
  brands,
  tracking,
  visibleStats,
  affiliateName,
  onAffiliateNameChange,
  onCreateAffiliate,
  onProgramSaved,
  onError,
  onClone,
  onTrackingChanged,
  onTestFunnelSent,
  onDelete,
}: {
  section: CampaignSection;
  reportsLocked: boolean;
  busy: boolean;
  canWrite: boolean;
  secretOnce: string;
  lastLink: string;
  selectedId: string;
  selectedProgram: Program;
  sources: TrafficSource[];
  groups: Group[];
  brands: Brand[];
  tracking: ProgramTracking | null;
  visibleStats: ProgramStats | null;
  affiliateName: string;
  onAffiliateNameChange: (v: string) => void;
  onCreateAffiliate: (e: FormEvent) => void;
  onProgramSaved: (program: Program) => void;
  onError: (message: string) => void;
  onClone: () => void;
  onTrackingChanged: () => void;
  onTestFunnelSent: () => void;
  onDelete: () => void;
}) {
  const [affiliates, setAffiliates] = useState<Affiliate[] | null>(null);
  const [sourceLink, setSourceLink] = useState<SourceLink | null>(null);
  const affiliateReqSeqRef = useRef(0);
  useEffect(() => {
    if (section !== "tracking") return;
    let cancelled = false;
    const seq = ++affiliateReqSeqRef.current;
    setAffiliates(null);
    setSourceLink(null);
    api.affiliates(selectedId)
      .then(({ affiliates: items }) => { if (!cancelled && seq === affiliateReqSeqRef.current) setAffiliates(items); })
      .catch((error) => { if (!cancelled && seq === affiliateReqSeqRef.current) onError(error instanceof Error ? error.message : "Could not load affiliates"); });
    sourcesApi.sourceLink(selectedId)
      .then((link) => { if (!cancelled) setSourceLink(link); })
      .catch(() => { if (!cancelled) setSourceLink(null); });
    return () => { cancelled = true; };
  }, [selectedId, section, lastLink, onError]);
  const handleTrackingChanged = () => {
    onTrackingChanged();
    sourcesApi
      .sourceLink(selectedId)
      .then((link) => setSourceLink(link))
      .catch(() => setSourceLink(null));
  };
  const affiliateRows = affiliates ?? visibleStats?.affiliates ?? [];
  const affiliateMetrics = new Map(visibleStats?.affiliates.map((affiliate) => [affiliate.id, affiliate]));
  const base = appBaseUrl();
  const origin = trackingOrigin(tracking);
  const eventNames = sortEvents(Object.keys(visibleStats?.totals.events ?? {}));
  const save = useSaveState();
  const statusSave = useSaveState();
  const [offers, setOffers] = useState<Offer[]>([]);
  const [draft, setDraft] = useState({
    name: selectedProgram.name,
    destination: selectedProgram.destination_url ?? "",
    sourceId: selectedProgram.traffic_source_id ?? "",
    groupId: selectedProgram.group_id ?? "",
    lenientPostbacks: selectedProgram.lenient_postbacks === 1,
    offerChoice: selectedProgram.offer_locked ? (selectedProgram.offer_id ?? "none") : "auto",
    brandChoice: selectedProgram.brand_locked ? (selectedProgram.brand_id ?? "none") : "auto",
  });
  useEffect(() => {
    if (section !== "general") return;
    let cancelled = false;
    api.offers()
      .then(({ offers: items }) => { if (!cancelled) setOffers(items); })
      .catch(() => { if (!cancelled) setOffers([]); });
    return () => { cancelled = true; };
  }, [section, selectedId]);
  useEffect(() => {
    setDraft({
      name: selectedProgram.name,
      destination: selectedProgram.destination_url ?? "",
      sourceId: selectedProgram.traffic_source_id ?? "",
      groupId: selectedProgram.group_id ?? "",
      lenientPostbacks: selectedProgram.lenient_postbacks === 1,
      offerChoice: selectedProgram.offer_locked ? (selectedProgram.offer_id ?? "none") : "auto",
      brandChoice: selectedProgram.brand_locked ? (selectedProgram.brand_id ?? "none") : "auto",
    });
  }, [selectedProgram]);
  const paused = selectedProgram.status === "paused";
  const [pausedHits7d, setPausedHits7d] = useState(0);

  useEffect(() => {
    let cancelled = false;
    if (!paused) {
      setPausedHits7d(0);
      return;
    }
    api
      .pausedHitsFor(selectedId)
      .then((res) => {
        if (!cancelled) setPausedHits7d(res.paused_hits.hits_7d);
      })
      .catch(() => {
        if (!cancelled) setPausedHits7d(0);
      });
    return () => {
      cancelled = true;
    };
  }, [paused, selectedId]);

  async function saveSettings(e: FormEvent) {
    e.preventDefault();
    onError("");
    try {
      const { program } = await save.run(() =>
        api.updateProgram(selectedId, {
          name: draft.name.trim(),
          destination_url: draft.destination.trim() || null,
          traffic_source_id: draft.sourceId || null,
          group_id: draft.groupId || null,
          lenient_postbacks: draft.lenientPostbacks ? 1 : 0,
          offer_locked: draft.offerChoice === "auto" ? 0 : 1,
          offer_id: draft.offerChoice === "auto" || draft.offerChoice === "none" ? null : draft.offerChoice,
          brand_locked: draft.brandChoice === "auto" ? 0 : 1,
          brand_id: draft.brandChoice === "auto" || draft.brandChoice === "none" ? null : draft.brandChoice,
        }),
      );
      onProgramSaved(program);
    } catch (err) {
      onError(err instanceof Error ? err.message : "Could not update campaign");
    }
  }

  async function setStatus(next: "active" | "paused") {
    if ((paused && next === "paused") || (!paused && next === "active")) return;
    onError("");
    try {
      const { program } = await statusSave.run(() => api.updateProgram(selectedId, { status: next }));
      onProgramSaved(program);
    } catch (err) {
      onError(err instanceof Error ? err.message : "Could not update status");
    }
  }

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const [testFunnelBusy, setTestFunnelBusy] = useState(false);
  const [testFunnelResult, setTestFunnelResult] = useState<{ click_id: string; conversion_id: string } | null>(null);
  const [testFunnelCleared, setTestFunnelCleared] = useState<string | null>(null);

  async function runTestFunnel() {
    setTestFunnelBusy(true);
    setTestFunnelCleared(null);
    onError("");
    try {
      const res = await api.sendTestFunnel(selectedId);
      if (!mountedRef.current) return;
      setTestFunnelResult({ click_id: res.click_id, conversion_id: res.conversion_id });
      trackGoal("test_funnel_sent");
      onTestFunnelSent();
      const seq = ++affiliateReqSeqRef.current;
      api
        .affiliates(selectedId)
        .then(({ affiliates: items }) => {
          if (mountedRef.current && seq === affiliateReqSeqRef.current) setAffiliates(items);
        })
        .catch(() => undefined);
    } catch (err) {
      if (mountedRef.current) {
        onError(err instanceof Error ? err.message : "Could not send sample click & conversion");
      }
    } finally {
      if (mountedRef.current) setTestFunnelBusy(false);
    }
  }

  async function clearTestFunnel() {
    setTestFunnelBusy(true);
    onError("");
    try {
      const res = await api.clearTestFunnel(selectedId);
      if (!mountedRef.current) return;
      setTestFunnelResult(null);
      setTestFunnelCleared(
        res.cleared_clicks || res.cleared_conversions
          ? `Removed ${res.cleared_clicks} sample click(s) and ${res.cleared_conversions} sample conversion(s).`
          : "No sample records to remove.",
      );
      onTestFunnelSent();
    } catch (err) {
      if (mountedRef.current) {
        onError(err instanceof Error ? err.message : "Could not clear sample data");
      }
    } finally {
      if (mountedRef.current) setTestFunnelBusy(false);
    }
  }

  const hasHiddenCampaignAffiliate = affiliateRows.some(
    (a) => a.name === "Campaign traffic",
  );
  const hasMacroCreativeLink = Boolean(
    sourceLink?.tracking_url &&
      tracking?.campaign_url &&
      sourceLink.tracking_url !== tracking.campaign_url,
  );
  const creativeUrl = hasMacroCreativeLink
    ? sourceLink!.tracking_url
    : tracking?.campaign_url ?? null;
  const showsCreativeIdNote = Boolean(
    hasMacroCreativeLink && sourceLink?.tokens.some((token) => token.param === "creativeid"),
  );
  const sourceHasNoMacros = Boolean(
    sourceLink?.traffic_source_id && !sourceLink.tokens.some((token) => token.macro),
  );
  const [advancedOpen, setAdvancedOpen] = useState(() => Boolean(secretOnce));
  useEffect(() => {
    if (secretOnce) setAdvancedOpen(true);
  }, [secretOnce]);

  return (
    <div className="campaign-edit">
      <div className="campaign-edit-head">
        <div className="campaign-edit-title">
          <h1>
            Edit: {selectedProgram.name} <span>(ID: {selectedProgram.id})</span>
          </h1>
          <p className="mono">{selectedProgram.campaign_key ?? selectedProgram.slug}</p>
        </div>
        {canWrite ? (
          <select
            className={`status-select is-${selectedProgram.status}`}
            aria-label="Campaign status"
            disabled={statusSave.saving}
            value={paused ? "paused" : "active"}
            onChange={(e) => setStatus(e.target.value as "active" | "paused")}
          >
            <option value="active">Active</option>
            <option value="paused">Paused</option>
          </select>
        ) : (
          <span className={`status-pill is-${selectedProgram.status}`}>{selectedProgram.status}</span>
        )}
        {canWrite && (
          <div className="campaign-edit-actions">
            <SavedNote show={statusSave.saved} />
            <button className="btn btn-secondary text-sm" disabled={busy} onClick={onClone} type="button">
              Clone
            </button>
            <button className="btn btn-secondary text-sm" disabled={busy} onClick={onDelete} type="button">
              Delete
            </button>
          </div>
        )}
      </div>
      {paused && pausedHits7d > 0 ? (
        <div className="campaign-alert-banner is-warning" role="alert">
          <p>
            Paused in Capve but still receiving traffic ({pausedHits7d}{" "}
            {pausedHits7d === 1 ? "visit" : "visits"} in the last 7 days). Traffic is still tracked.
            Resume it, or pause it on the advertising platform.
          </p>
          {canWrite && (
            <button
              className="btn btn-primary btn-sm"
              type="button"
              disabled={statusSave.saving}
              onClick={() => setStatus("active")}
            >
              Resume
            </button>
          )}
        </div>
      ) : (
        paused && (
          <p className="text-sm text-[var(--velo-muted)]">
            Paused is an organisational label only — tracking links keep redirecting and recording
            clicks. Pause spend on the advertising platform if you want traffic to stop.
          </p>
        )
      )}
      {secretOnce && section !== "tracking" && (
        <SecretBox title="Campaign secret (shown once — server-side only)" value={secretOnce} />
      )}
      <div className="campaign-steps-bar">
        <nav className="campaign-steps" aria-label="Campaign settings">
          {CAMPAIGN_SECTIONS.map((item, index) => (
            <Link
              key={item.key}
              to={campaignHref(selectedId, item.key)}
              className={section === item.key ? "is-active" : undefined}
              aria-current={section === item.key ? "page" : undefined}
            >
              {index + 1}. {item.label}
            </Link>
          ))}
          <Link
            to={campaignHref(selectedId, "creatives")}
            className={section === "creatives" ? "is-active" : undefined}
            aria-current={section === "creatives" ? "page" : undefined}
          >
            Creatives
          </Link>
          <Link
            to={campaignHref(selectedId, "clicklog")}
            className={section === "clicklog" ? "is-active" : undefined}
            aria-current={section === "clicklog" ? "page" : undefined}
          >
            Clicklog
          </Link>
          <Link
            to={campaignHref(selectedId, "conversions")}
            className={section === "conversions" ? "is-active" : undefined}
            aria-current={section === "conversions" ? "page" : undefined}
          >
            Conversions
          </Link>
        </nav>
      </div>

      {section === "performance" && !reportsLocked && (
        <CampaignPerformance
          programId={selectedId}
          currency={visibleStats?.currency ?? "USD"}
          canWrite={canWrite}
        />
      )}

      {section === "tracking" && visibleStats && (
        <>
          <div className="stat-grid">
            <div className="card stat">
              <div className="stat-label">Clicks</div>
              <div className="stat-value">{visibleStats.totals.clicks}</div>
              {visibleStats.totals.bots > 0 && (
                <div className="text-xs text-[var(--velo-muted)]">
                  {visibleStats.totals.bots} bots (not in CR)
                </div>
              )}
            </div>
            <div className="card stat">
              <div className="stat-label">Conversions</div>
              <div className="stat-value">{visibleStats.totals.conversions}</div>
            </div>
            <div className="card stat">
              <div className="stat-label">Revenue</div>
              <div className="stat-value">
                {formatMoney(visibleStats.totals.revenue_cents, visibleStats.currency)}
              </div>
              {otherCurrencies(visibleStats.totals.revenue_by_currency, visibleStats.currency) && (
                <div className="text-xs text-[var(--velo-muted)]">
                  {otherCurrencies(visibleStats.totals.revenue_by_currency, visibleStats.currency)}
                </div>
              )}
            </div>
            <div className="card stat">
              <div className="stat-label">CR</div>
              <div className="stat-value">{formatPercent(visibleStats.totals.conversion_rate)}</div>
            </div>
            {eventNames.map((name) => (
              <div className="card stat" key={name}>
                <div className="stat-label">{eventLabel(name)}</div>
                <div className="stat-value">{visibleStats.totals.events[name]}</div>
                <div className="text-xs text-[var(--velo-muted)]">
                  CR {formatPercent(visibleStats.totals.event_metrics[name]?.cr ?? 0)} ·{" "}
                  {formatMoney(
                    visibleStats.totals.event_metrics[name]?.revenue_cents ?? 0,
                    visibleStats.currency,
                  )}
                </div>
              </div>
            ))}
          </div>
        </>
      )}

      {section === "tracking" && (
      <div className="card min-w-0 p-5">
        <h2 className="font-semibold">Set up tracking</h2>
        <p className="mt-1 text-sm text-[var(--velo-muted)]">
          Three places, in order: creative → brand postback → advertising platform conversions.
        </p>
        <div className="mt-3 flex flex-wrap gap-3 text-sm">
          <Link className="underline" to="/docs/postback">
            Postback docs
          </Link>
          <Link className="underline" to="/docs/server-conversions">
            Integration docs
          </Link>
        </div>
        {tracking ? (
          <ol className="tracking-setup-steps mt-5 list-none space-y-0 p-0">
            <li className="tracking-setup-step">
              <h3 className="text-sm font-semibold">
                Step 1 — You: put this link on the creative in the advertising platform
              </h3>
              <p className="mt-1 text-sm text-[var(--velo-muted)]">
                In the advertising platform, paste this URL as the destination on your ad or creative.
                Leave the placeholders as they are — the platform fills them when someone clicks.
              </p>
              {creativeUrl && (
                <>
                  <div className="mt-3">
                    <CodeBlock label="Creative / ad destination URL">{creativeUrl}</CodeBlock>
                  </div>
                  {showsCreativeIdNote && (
                    <p className="mt-2 text-sm text-[var(--velo-muted)]">
                      <span className="mono">creativeid</span> is filled by the advertising platform&apos;s
                      own creative macro (already in the URL). For a landing page of your own, add it on
                      the Creatives tab — each one gets this link plus <span className="mono">cr=</span>{" "}
                      and its id. If the format has no creative macro, mark copies with{" "}
                      <span className="mono">creative=A</span>, <span className="mono">creative=B</span> or{" "}
                      <span className="mono">creative=C</span> and compare them on Creatives.
                    </p>
                  )}
                  {sourceHasNoMacros && (
                    <p className="mt-2 text-sm text-[var(--velo-muted)]">
                      This traffic source has no macros configured. Use the URL above as the creative
                      destination in the advertising platform.
                    </p>
                  )}
                  {!selectedProgram.traffic_source_id && (
                    <p className="mt-2 text-sm text-[var(--velo-muted)]">
                      No traffic source on this campaign yet. Set one under General to get a URL with
                      that platform&apos;s macros.
                    </p>
                  )}
                </>
              )}
            </li>

            <li className="tracking-setup-step">
              <h3 className="text-sm font-semibold">
                Step 2 — Brand: give them this postback so Capve gets registrations and FTDs
              </h3>
              <p className="mt-1 text-sm text-[var(--velo-muted)]">
                Send these URLs to the brand / affiliate network. They paste them into their postback
                settings so Capve is notified when someone registers or deposits.{" "}
                <span className="mono">payout</span> and <span className="mono">cnv_status</span> are
                optional.{" "}
                <Link className="underline" to="/docs/networks">
                  Cheat sheet per network
                </Link>
              </p>
              <div className="mt-3 space-y-3">
                <PostbackLinkBuilder
                  key={selectedId}
                  baseUrl={origin}
                  postbackKey={decodePostbackKey(tracking.postback_url)}
                  inferredNetwork={tracking.inferred_network}
                  campaignId={selectedId}
                />
                {canWrite ? <PostbackKeyControls onChange={handleTrackingChanged} /> : null}
              </div>
            </li>

            <li className="tracking-setup-step">
              <h3 className="text-sm font-semibold">
                Step 3 — You: tell the advertising platform about conversions
              </h3>
              <p className="mt-1 text-sm text-[var(--velo-muted)]">
                Capve calls the advertising platform when a conversion is approved. Paste the
                platform&apos;s conversion / postback URL here (with{" "}
                <span className="mono">{"{external_id}"}</span> for their click id). Templates often
                already create these on the traffic source — check{" "}
                <Link className="underline" to="/app/traffic-sources">
                  Traffic sources
                </Link>{" "}
                if this list is empty.
              </p>
              <div className="mt-3">
                <PostbackList
                  owner={{ campaign_id: selectedId }}
                  canWrite={canWrite}
                  hint="Add one row per event (registration, FTD, …) when the advertising platform uses a different conversion key per event. Leave the event empty to fire on every conversion of this campaign, including status changes."
                />
              </div>
            </li>
          </ol>
        ) : (
          <p className="mt-4 text-sm text-[var(--velo-muted)]">Loading tracking…</p>
        )}

        {tracking && (
          <details
            className="tracking-advanced mt-6"
            open={advancedOpen}
            onToggle={(event) => setAdvancedOpen(event.currentTarget.open)}
          >
            <summary className="cursor-pointer text-sm font-semibold">
              Advanced — you usually don&apos;t need this
            </summary>
            <div className="mt-4 space-y-4">
              {secretOnce && (
                <SecretBox title="Campaign secret (shown once — server-side only)" value={secretOnce} />
              )}
              {hasMacroCreativeLink && tracking.campaign_url && (
                  <div>
                    <h3 className="text-sm font-semibold">Plain campaign click URL</h3>
                    <p className="mt-1 text-sm text-[var(--velo-muted)]">
                      Same campaign without advertising-platform macros. Clicks still count under
                      &quot;Campaign traffic&quot;. Prefer the Step 1 URL for paid creatives.
                    </p>
                    <div className="mt-2">
                      <CodeBlock>{tracking.campaign_url}</CodeBlock>
                    </div>
                  </div>
              )}
              <div>
                <h3 className="text-sm font-semibold">Attribution snippet</h3>
                <p className="mt-1 text-sm text-[var(--velo-muted)]">
                  Optional browser snippet for a merchant site. Most brand deals use Step 2 postbacks
                  instead.
                </p>
                <div className="mt-2">
                  <CodeBlock>{snippetScriptTag(base)}</CodeBlock>
                </div>
              </div>
              <div>
                <h3 className="text-sm font-semibold">Convert API secret</h3>
                <p className="mt-1 text-sm text-[var(--velo-muted)]">
                  Server-side JSON convert uses the campaign secret (header{" "}
                  <span className="mono">X-Program-Secret</span>). It is shown once when the campaign
                  is created — never put it in a postback URL.{" "}
                  <Link className="underline" to="/docs/server-conversions">
                    Convert API docs
                  </Link>
                </p>
              </div>
              <TrackingDomainPicker
                campaignId={selectedId}
                currentId={tracking.tracking_domain?.id ?? null}
                canWrite={canWrite}
                onChanged={handleTrackingChanged}
              />
              {canWrite && (
                <div className="rounded-xl border border-[var(--velo-border)] bg-[#fafaf8] p-4">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-sm font-semibold">Preview reporting in one click</p>
                      <p className="text-xs text-[var(--velo-muted)]">
                        Records 1 $0 sample click and conversion (no spend or outgoing postbacks).
                        Still test your live link and brand postback before sending paid traffic.
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        className="btn btn-secondary"
                        disabled={testFunnelBusy}
                        onClick={runTestFunnel}
                        type="button"
                      >
                        {testFunnelBusy ? "Working…" : "Send sample click & conversion"}
                      </button>
                      <button
                        className="btn btn-ghost"
                        disabled={testFunnelBusy}
                        onClick={clearTestFunnel}
                        type="button"
                      >
                        Clear sample data
                      </button>
                    </div>
                  </div>
                  {testFunnelResult && (
                    <p className="mt-2.5 text-xs text-[var(--velo-ink)]" role="status">
                      Recorded test click <span className="mono">{testFunnelResult.click_id}</span> and
                      conversion <span className="mono">{testFunnelResult.conversion_id}</span>.{" "}
                      <Link className="underline font-medium" to={campaignHref(selectedId, "performance")}>
                        View performance →
                      </Link>
                    </p>
                  )}
                  {testFunnelCleared && (
                    <p className="mt-2.5 text-xs text-[var(--velo-muted)]" role="status">
                      {testFunnelCleared}
                    </p>
                  )}
                </div>
              )}
            </div>
          </details>
        )}
      </div>
      )}

      {section === "tracking" && (
        <div className="card min-w-0 overflow-hidden p-5">
          <h2 id="affiliates-heading" className="font-semibold">Partner &amp; affiliate links (optional)</h2>
          <div className="mt-4 overflow-x-auto">
            <table className="table" aria-labelledby="affiliates-heading">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Tracking URL</th>
                  {visibleStats && (
                    <>
                      <th>Clicks</th>
                      <th>Conversions</th>
                      {eventNames.map((name) => (
                        <th key={name}>{eventLabel(name)}</th>
                      ))}
                      <th>Revenue</th>
                      <th>CR</th>
                    </>
                  )}
                </tr>
              </thead>
              <tbody>
                {affiliates === null && !visibleStats ? (
                  <tr><td colSpan={2}>Loading affiliates…</td></tr>
                ) : affiliateRows.length === 0 && (
                  <tr>
                    <td colSpan={visibleStats ? 6 + eventNames.length : 2} className="text-[var(--velo-muted)]">
                      No partner links yet. Use the Step 1 creative URL for paid traffic, or add an affiliate below.
                    </td>
                  </tr>
                )}
                {affiliateRows.map((affiliate) => {
                  const metrics = affiliateMetrics.get(affiliate.id);
                  const url = `${origin}/r/${affiliate.code}`;
                  return (
                    <tr key={affiliate.id}>
                      <td>{affiliate.name}</td>
                      <td>
                        <div className="flex items-center gap-2">
                          <span className="mono whitespace-nowrap text-xs">{url}</span>
                          <CopyButton text={url} />
                        </div>
                      </td>
                      {visibleStats && (
                        <>
                          <td>{metrics?.clicks ?? "—"}</td>
                          <td>{metrics?.conversions ?? "—"}</td>
                          {eventNames.map((name) => (
                            <td key={name}>{metrics?.events[name] ?? 0}</td>
                          ))}
                          <td>{metrics ? formatMoneyTotals(metrics.revenue_by_currency, visibleStats.currency) : "—"}</td>
                          <td>{metrics ? formatPercent(metrics.conversion_rate) : "—"}</td>
                        </>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {hasHiddenCampaignAffiliate && (
            <p className="mt-3 text-xs text-[var(--velo-muted)]">
              &quot;Campaign traffic&quot; is created automatically: it collects clicks on the campaign link (
              <span className="mono">/c/…</span>) that do not come from a specific affiliate.
            </p>
          )}
        </div>
      )}

      {section === "tracking" && canWrite && (
        <div className="card min-w-0 p-5">
          <h2 className="font-semibold">Add affiliate</h2>
          <form className="mt-4 flex flex-col gap-3 sm:flex-row sm:items-end" onSubmit={onCreateAffiliate}>
            <div className="min-w-0 flex-1">
              <Field
                label="Affiliate name"
                placeholder="Jane Partner"
                value={affiliateName}
                onChange={(e) => onAffiliateNameChange(e.target.value)}
                required
              />
            </div>
            <button className="btn btn-primary" disabled={busy} type="submit">
              Create link
            </button>
          </form>
          {lastLink && (
            <div className="mt-4 flex items-start justify-between gap-3 rounded-md bg-[var(--velo-accent-soft)] p-3">
              <p className="mono min-w-0 break-all text-sm">{lastLink}</p>
              <CopyButton text={lastLink} />
            </div>
          )}
        </div>
      )}

      {section === "general" && canWrite && (
        <div className="card min-w-0 p-5">
          <h2 className="font-semibold">General information</h2>
          <form className="mt-4 space-y-3" onSubmit={saveSettings}>
            <Field
              label="Campaign name"
              required
              value={draft.name}
              onChange={(e) => setDraft({ ...draft, name: e.target.value })}
            />
            <Field
              label="Destination URL (optional)"
              type="url"
              placeholder={DESTINATION_EXAMPLE}
              value={draft.destination}
              onChange={(e) => setDraft({ ...draft, destination: e.target.value })}
            />
            <ClickIdUrlHint
              url={draft.destination}
              brandClickIdParam={
                draft.brandChoice !== "auto" && draft.brandChoice !== "none"
                  ? brands.find((brand) => brand.id === draft.brandChoice)?.click_id_param
                  : selectedProgram.brand_id
                    ? brands.find((brand) => brand.id === selectedProgram.brand_id)?.click_id_param
                    : null
              }
            />
            <p className="text-sm text-[var(--velo-muted)]">
              Leave empty to route through paths. Copy <span className="mono">{"{click_id}"}</span> or{" "}
              <span className="mono">{"{clickid}"}</span> into the network sub ID, as in the example.{" "}
              <span className="mono">[clickid]</span> on the traffic-source link is the source&apos;s own
              placeholder (e.g. Adcash). The Adcash pixel on that source is{" "}
              <span className="mono">cid={"{external_id}"}</span>.
            </p>
            <SelectField
              label="Offer"
              value={draft.offerChoice}
              onChange={(value) => setDraft({ ...draft, offerChoice: value })}
              options={[
                { value: "auto", label: "Match destination URL" },
                { value: "none", label: "None" },
                ...offers.map((offer) => ({
                  value: offer.id,
                  label: offer.brand_name ? `${offer.name} · ${offer.brand_name}` : `${offer.name} · no brand`,
                })),
              ]}
            />
            <p className="text-sm text-[var(--velo-muted)]">
              {draft.offerChoice === "auto"
                ? `Capve links the offer whose URL ends with the same path as this destination${
                    selectedProgram.offer_id
                      ? ` (currently ${offers.find((offer) => offer.id === selectedProgram.offer_id)?.name ?? "an offer"})`
                      : ""
                  }. Revenue then uses that brand deal when the postback payout is missing or zero.`
                : draft.offerChoice === "none"
                  ? "No offer is linked. A zero payout stays at zero until you choose an offer or match the URL."
                  : "This campaign uses the selected offer brand deal when the postback payout is missing or zero, even if the destination URL does not match."}
            </p>
            <SelectField
              label="Brand"
              value={draft.brandChoice}
              onChange={(value) => setDraft({ ...draft, brandChoice: value })}
              options={[
                { value: "auto", label: "Auto (offer, link host, or name)" },
                { value: "none", label: "None" },
                ...brands.map((brand) => ({ value: brand.id, label: brand.name })),
              ]}
            />
            <p className="text-sm text-[var(--velo-muted)]">
              {draft.brandChoice === "auto"
                ? `Capve sets the brand from the offer, then the affiliate link host, then a matching name prefix${
                    selectedProgram.brand_id
                      ? ` (currently ${selectedProgram.brand_name ?? "a brand"})`
                      : ""
                  }. A manual choice is never overwritten.`
                : draft.brandChoice === "none"
                  ? "No brand is linked. Auto-link stays off until you choose Auto or a brand."
                  : "This brand stays on the campaign until you change it. Auto-link will not replace it."}
            </p>
            <SelectField
              label="Traffic source"
              value={draft.sourceId}
              onChange={(v) => setDraft({ ...draft, sourceId: v })}
              options={[{ value: "", label: "None" }, ...sources.map((s) => ({ value: s.id, label: s.name }))]}
            />
            <SelectField
              label="Group"
              value={draft.groupId}
              onChange={(v) => setDraft({ ...draft, groupId: v })}
              options={[{ value: "", label: "None" }, ...groups.map((g) => ({ value: g.id, label: g.name }))]}
            />
            <div>
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={draft.lenientPostbacks}
                  onChange={(e) => setDraft({ ...draft, lenientPostbacks: e.target.checked })}
                />
                <span>Accept postbacks with unknown click IDs or unfilled placeholders</span>
              </label>
              <p className="mt-1 text-sm text-[var(--velo-muted)]">
                When enabled, accepts conversions even if the click ID is not found or postback parameters contain unfilled macros like{" "}
                <span className="mono">{"{payout}"}</span> or <span className="mono">{"[clickid]"}</span>, and flags them for monitoring.
              </p>
            </div>
            <div className="flex items-center gap-3">
              <button className="btn btn-secondary" disabled={save.saving} type="submit">
                {save.saving ? "Saving…" : "Save settings"}
              </button>
              <SavedNote show={save.saved} />
            </div>
          </form>
        </div>
      )}
      {section === "general" && !canWrite && (
        <div className="card min-w-0 p-5 text-sm">
          <h2 className="font-semibold">General information</h2>
          <dl className="mt-4 space-y-2">
            <div>
              <dt className="text-[var(--velo-muted)]">Destination URL</dt>
              <dd className="mono break-all">{selectedProgram.destination_url || "Routes through paths"}</dd>
            </div>
            <div>
              <dt className="text-[var(--velo-muted)]">Offer</dt>
              <dd>
                {selectedProgram.offer_locked
                  ? (offers.find((offer) => offer.id === selectedProgram.offer_id)?.name ?? "None")
                  : selectedProgram.offer_id
                    ? `Matched from the destination URL (${offers.find((offer) => offer.id === selectedProgram.offer_id)?.name ?? "offer"})`
                    : "No matching offer"}
              </dd>
            </div>
            <div>
              <dt className="text-[var(--velo-muted)]">Brand</dt>
              <dd>
                {selectedProgram.brand_locked
                  ? (selectedProgram.brand_name ?? "None")
                  : selectedProgram.brand_name
                    ? `Auto (${selectedProgram.brand_name})`
                    : "Auto (none matched)"}
              </dd>
            </div>
          </dl>
        </div>
      )}
      {section === "general" && (
        <NotesPanel canWrite={canWrite} entityId={selectedId} entityType="program" />
      )}

      {section === "optimization" && <><BiddingPanel key={selectedId} campaignId={selectedId} canWrite={canWrite} /><AutomationPanel key={`automation-${selectedId}`} campaignId={selectedId} canWrite={canWrite} /></>}
      {section === "paths" && (
        <PathEditor programId={selectedId} trackingOrigin={origin} canWrite={canWrite} />
      )}
      {section === "targeting" && (
        <>
          <RoutingRules programId={selectedId} canWrite={canWrite} />
          <TrafficFilterPanel programId={selectedId} canWrite={canWrite} />
        </>
      )}
      {section === "budget" && <CampaignSourcePanel programId={selectedId} canWrite={canWrite} />}
      {section === "creatives" && (
        <>
          <CampaignCreativeList
            key={selectedId}
            programId={selectedId}
            canWrite={canWrite}
            brandClickIdParam={
              selectedProgram.brand_id
                ? brands.find((brand) => brand.id === selectedProgram.brand_id)?.click_id_param
                : null
            }
          />
          {!reportsLocked && <CampaignCreatives key={`${selectedId}-report`} programId={selectedId} />}
        </>
      )}
      {section === "clicklog" && !reportsLocked && <ClicklogTable programId={selectedId} onError={onError} />}
      {section === "conversions" && !reportsLocked && <ConversionsTable programId={selectedId} onError={onError} />}
    </div>
  );
}

/** Date window + "Load more" paging shared by the clicklog and conversions tables. */
function useLog<T>(
  programId: string,
  load: (programId: string, page: LogPage) => Promise<T[]>,
  onError: (message: string) => void,
) {
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [rows, setRows] = useState<T[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const request = useRef(0);

  async function fetchPage(offset: number) {
    const ticket = ++request.current;
    setLoading(true);
    try {
      const page = await load(programId, {
        limit: LOG_PAGE_SIZE,
        offset,
        from: dayStart(from),
        to: dayEnd(to),
      });
      if (ticket !== request.current) return;
      setRows((prev) => (offset === 0 ? page : [...prev, ...page]));
      setHasMore(page.length === LOG_PAGE_SIZE);
    } catch (err) {
      if (ticket === request.current) onError(err instanceof Error ? err.message : "Failed to load");
    } finally {
      if (ticket === request.current) setLoading(false);
    }
  }

  useEffect(() => {
    fetchPage(0);
  }, [programId, from, to]);

  return { rows, from, to, setFrom, setTo, hasMore, loading, loadMore: () => fetchPage(rows.length) };
}

function LogToolbar({
  title,
  exportHref,
  log,
}: {
  title: string;
  exportHref: string;
  log: { from: string; to: string; setFrom: (v: string) => void; setTo: (v: string) => void };
}) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-3">
      <h2 className="font-semibold">{title}</h2>
      <div className="flex flex-wrap items-end gap-2">
        <div className="w-40">
          <Field label="From" type="date" value={log.from} max={log.to || undefined} onChange={(e) => log.setFrom(e.target.value)} />
        </div>
        <div className="w-40">
          <Field label="To" type="date" value={log.to} min={log.from || undefined} onChange={(e) => log.setTo(e.target.value)} />
        </div>
        <a className="btn btn-secondary text-sm" href={exportHref}>
          Export CSV
        </a>
      </div>
    </div>
  );
}

function LoadMore({ hasMore, loading, onClick }: { hasMore: boolean; loading: boolean; onClick: () => void }) {
  if (!hasMore && !loading) return null;
  return (
    <div className="mt-4">
      <button className="btn btn-secondary text-sm" disabled={loading} onClick={onClick} type="button">
        {loading ? "Loading…" : "Load more"}
      </button>
    </div>
  );
}

function csvHref(kind: "clicks" | "conversions", programId: string, from: string, to: string) {
  const params = new URLSearchParams({ program_id: programId });
  const start = dayStart(from);
  const end = dayEnd(to);
  if (start !== undefined) params.set("from", String(start));
  if (end !== undefined) params.set("to", String(end));
  return `/api/reports/${kind}.csv?${params}`;
}

function ClicklogTable({ programId, onError }: { programId: string; onError: (m: string) => void }) {
  const log = useLog<ClickLogRow>(
    programId,
    (id, page) => api.clicks(id, page).then((r) => r.clicks),
    onError,
  );
  return (
    <div className="card min-w-0 overflow-hidden p-5">
      <LogToolbar title="Clicklog" exportHref={csvHref("clicks", programId, log.from, log.to)} log={log} />
      <div className="mt-4 overflow-x-auto">
        <table className="table">
          <thead>
            <tr>
              <th>Click ID</th>
              <th>Affiliate</th>
              <th>IP</th>
              <th>Converted</th>
              <th>Time</th>
            </tr>
          </thead>
          <tbody>
            {log.rows.length === 0 && !log.loading && (
              <tr>
                <td colSpan={5} className="text-[var(--velo-muted)]">
                  No clicks{log.from || log.to ? " in this period" : " yet"}.
                </td>
              </tr>
            )}
            {log.rows.map((row) => (
              <tr key={row.id}>
                <td className="mono">{row.id}</td>
                <td>
                  {row.affiliate_name}{" "}
                  <span className="mono text-[var(--velo-muted)]">({row.affiliate_code})</span>
                </td>
                <td className="mono">{row.ip ?? "—"}</td>
                <td>{row.converted ? "Yes" : "No"}</td>
                <td className="whitespace-nowrap">{new Date(row.created_at).toLocaleString()}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <LoadMore hasMore={log.hasMore} loading={log.loading} onClick={log.loadMore} />
    </div>
  );
}

function ConversionsTable({ programId, onError }: { programId: string; onError: (m: string) => void }) {
  const log = useLog<ConversionLogRow>(
    programId,
    (id, page) => api.conversions(id, page).then((r) => r.conversions),
    onError,
  );
  return (
    <div className="card min-w-0 overflow-hidden p-5">
      <LogToolbar
        title="Conversions"
        exportHref={csvHref("conversions", programId, log.from, log.to)}
        log={log}
      />
      <div className="mt-4 overflow-x-auto">
        <table className="table">
          <thead>
            <tr>
              <th>Order ID</th>
              <th>Click ID</th>
              <th>Affiliate</th>
              <th>Event</th>
              <th>Status</th>
              <th>Revenue</th>
              <th>Flags</th>
              <th>Time</th>
            </tr>
          </thead>
          <tbody>
            {log.rows.length === 0 && !log.loading && (
              <tr>
                <td colSpan={8} className="text-[var(--velo-muted)]">
                  No conversions{log.from || log.to ? " in this period" : " yet"}.
                </td>
              </tr>
            )}
            {log.rows.map((row) => (
              <tr key={row.id}>
                <td className="mono">{row.order_id}</td>
                <td className="mono">{row.click_id ?? "—"}</td>
                <td>{row.affiliate_name}</td>
                <td>{row.event ? eventName(row.event) : "—"}</td>
                <td>
                  {row.status}
                  {row.status2 ? ` / ${row.status2}` : ""}
                </td>
                <td>{formatMoney(row.revenue_cents ?? row.amount_cents, row.revenue_currency || row.currency)}</td>
                <td className="text-xs">
                  {row.warning_flags ? (
                    <span className="rounded bg-yellow-100 px-1.5 py-0.5 text-yellow-800" title={row.warning_flags.split(",").join(", ")}>
                      {row.warning_flags.split(",").map((flag) => flag.replace("_", " ")).join(", ")}
                    </span>
                  ) : (
                    "—"
                  )}
                </td>
                <td className="whitespace-nowrap">{new Date(row.created_at).toLocaleString()}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <LoadMore hasMore={log.hasMore} loading={log.loading} onClick={log.loadMore} />
    </div>
  );
}

function VerifyEmailBanner() {
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);

  async function resend() {
    setBusy(true);
    setMessage("");
    try {
      const res = await api.resendVerification();
      setMessage(res.already_verified ? "Your email is already verified." : "Verification email sent.");
    } catch (err) {
      setMessage(err instanceof Error ? err.message : "Could not send the email");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="verify-note">
      <p>
        <span className="font-semibold">Verify your email.</span> Check your inbox for the link. Billing checkout and
        team invites need a verified email.
      </p>
      {message ? <p className="verify-note-status">{message}</p> : null}
      <button className="btn btn-secondary" disabled={busy} onClick={resend} type="button">
        {busy ? "Sending…" : "Resend email"}
      </button>
    </div>
  );
}

function PostbackKeyControls({ onChange }: { onChange: () => void }) {
  const [settings, setSettings] = useState<PostbackKey | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api
      .postbackKey()
      .then(({ postback_key }) => setSettings(postback_key))
      .catch(() => setSettings(null));
  }, []);

  async function update(action: () => Promise<{ postback_key: PostbackKey }>) {
    setBusy(true);
    setError("");
    try {
      const { postback_key } = await action();
      setSettings(postback_key);
      onChange();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update postback key");
    } finally {
      setBusy(false);
    }
  }

  if (!settings) return null;

  return (
    <div className="space-y-2 rounded-md border border-[var(--velo-border)] p-3 text-sm">
      <p>
        Postback key <span className="mono break-all">{settings.key}</span> (account-wide,
        sent as <code>&amp;key=</code>). Without a valid key, payouts are capped to the offer
        payout.
      </p>
      <div className="flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-2">
          <input
            checked={settings.required}
            disabled={busy}
            onChange={(e) => {
              const required = e.target.checked;
              void update(() => api.setPostbackKeyRequired(required));
            }}
            type="checkbox"
          />
          Reject postbacks without the key
        </label>
        <button
          className="underline"
          disabled={busy}
          onClick={() => {
            if (window.confirm("Rotate the key? Postback URLs with the old key stop working.")) {
              void update(() => api.rotatePostbackKey());
            }
          }}
          type="button"
        >
          Rotate key
        </button>
      </div>
      <ErrorBox message={error} />
    </div>
  );
}
