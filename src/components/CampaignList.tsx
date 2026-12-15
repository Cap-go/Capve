import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import {
  formatMoney,
  formatMoneyTotals,
  formatPercent,
  formatProfit,
  getRequestAccount,
  type Brand,
  type CampaignReportRow,
  type Program,
  type TrafficSource,
} from "../lib/api";
import { combinedRoi } from "../../shared/currency";
import { totalEventCostCents } from "../../shared/event-cost";
import { campaignCountTotals, formatCount, formatImportedCount } from "../lib/campaign-totals";
import { SpendAmount } from "./SpendAmount";
import { EventCostAmount } from "./EventCost";
import { Icon } from "./Icon";
import { campaignHref } from "../lib/campaign-route";
import {
  CAMPAIGN_COLUMNS,
  columnPrefsPayload,
  visibleColumnsFromStorage,
  type CampaignColumnKey,
} from "../lib/campaign-columns";
import {
  CAMPAIGN_BRAND_FILTER_KEY,
  campaignBrandFilterPayload,
  campaignBrandFilterStorageKey,
  campaignBrandFromStorage,
  campaignMatchesBrandFilter,
  NO_BRAND_FILTER,
  sanitizeCampaignBrandFilter,
  type CampaignBrandFilter,
} from "../lib/campaign-brand-filter";
import {
  CAMPAIGN_STATUS_FILTER_KEY,
  campaignStatusFromStorage,
  type CampaignStatusFilter,
} from "../lib/campaign-status-filter";
import {
  compareCampaignRows,
  defaultSortDirection,
  sortableCostAndProfit,
  type CampaignSortRow,
  type SortDirection,
} from "../lib/campaign-sort";
import {
  PeriodSelector,
  rangeFor,
  rememberCampaignPeriod,
  storedCampaignCustom,
  storedCampaignPreset,
  type Preset,
  type PeriodRange,
} from "./PeriodSelector";

import {
  CAMPAIGN_PAGE_SIZES,
  CAMPAIGN_PAGE_SIZE_KEY,
  DEFAULT_CAMPAIGN_PAGE_SIZE,
  campaignPageSizeFromStorage,
  type CampaignPageSize,
} from "../lib/campaign-page-size";

const STORAGE_KEY = "capve_campaigns_columns";

function loadColumnVisibility(): Set<CampaignColumnKey> {
  try {
    return new Set(visibleColumnsFromStorage(localStorage.getItem(STORAGE_KEY)));
  } catch {
    return new Set(visibleColumnsFromStorage(null));
  }
}

function saveColumnVisibility(visible: Set<CampaignColumnKey>) {
  try {
    localStorage.setItem(STORAGE_KEY, columnPrefsPayload(visible));
  } catch {
    // ignore
  }
}

function loadStatusFilter(): CampaignStatusFilter {
  try {
    return campaignStatusFromStorage(localStorage.getItem(CAMPAIGN_STATUS_FILTER_KEY));
  } catch {
    return "";
  }
}

function saveStatusFilter(status: CampaignStatusFilter) {
  try {
    localStorage.setItem(CAMPAIGN_STATUS_FILTER_KEY, status);
  } catch {
    // private mode
  }
}

function loadPageSize(): CampaignPageSize {
  try {
    return campaignPageSizeFromStorage(localStorage.getItem(CAMPAIGN_PAGE_SIZE_KEY));
  } catch {
    return DEFAULT_CAMPAIGN_PAGE_SIZE;
  }
}

function savePageSize(size: CampaignPageSize) {
  try {
    localStorage.setItem(CAMPAIGN_PAGE_SIZE_KEY, String(size));
  } catch {
    // private mode
  }
}

function loadBrandFilter(accountId: string | null | undefined): CampaignBrandFilter {
  try {
    const key = campaignBrandFilterStorageKey(accountId);
    const raw = localStorage.getItem(key);
    if (raw != null) return campaignBrandFromStorage(raw);
    // Migrate legacy global key into the per-account key once.
    if (accountId && key !== CAMPAIGN_BRAND_FILTER_KEY) {
      const legacy = localStorage.getItem(CAMPAIGN_BRAND_FILTER_KEY);
      if (legacy != null) {
        const parsed = campaignBrandFromStorage(legacy);
        localStorage.setItem(key, campaignBrandFilterPayload(parsed));
        localStorage.removeItem(CAMPAIGN_BRAND_FILTER_KEY);
        return parsed;
      }
    }
    return [];
  } catch {
    return [];
  }
}

function saveBrandFilter(accountId: string | null | undefined, selected: CampaignBrandFilter) {
  try {
    localStorage.setItem(
      campaignBrandFilterStorageKey(accountId),
      campaignBrandFilterPayload(selected),
    );
  } catch {
    // private mode
  }
}

function sourceLabel(
  program: Program,
  reportById: Map<string, CampaignReportRow>,
  sourceName: Map<string, string>,
): string {
  const report = reportById.get(program.id);
  return report?.traffic_source_name ?? (program.traffic_source_id ? sourceName.get(program.traffic_source_id) : "") ?? "";
}

function toSortRow(program: Program, report: CampaignReportRow | undefined, source: string): CampaignSortRow {
  const money = sortableCostAndProfit(report);
  return {
    id: program.id,
    name: program.name,
    status: program.status,
    createdAt: program.created_at,
    brand: program.brand_name ?? "",
    source,
    clicks: report ? report.metrics.clicks : null,
    registrations: report ? (report.events.registration ?? 0) : null,
    ftd: report ? (report.events.ftd ?? 0) : null,
    conversions: report ? report.metrics.leads : null,
    revenueCents: report ? report.metrics.revenue_cents : null,
    costCents: money.costCents,
    spendEurCents: report ? report.spend_eur_cents : null,
    spendUsdCents: report ? report.spend_usd_cents : null,
    impressions: report ? report.impressions : null,
    profitCents: money.profitCents,
    roi: report ? report.metrics.roi : null,
  };
}

function formatCreated(ms: number): string {
  const date = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * Campaign index: one row per campaign, with the stats the report API already has.
 * Opens the campaign’s own performance URL.
 */
export function CampaignList({
  programs,
  reports,
  sources,
  brands,
  brandsReady = true,
  accountId: accountIdProp,
  loading,
  reportsLoading,
  canWrite,
  creating,
  onToggleCreate,
  createForm,
  onPeriodChange,
  onRefresh,
  refreshing,
  refreshDisabled,
  reportsError,
}: {
  programs: Program[];
  reports: CampaignReportRow[] | null;
  sources: TrafficSource[];
  brands: Brand[];
  /** False until the brands list has been loaded (cache or network) so we do not wipe filters early. */
  brandsReady?: boolean;
  accountId?: string | null;
  loading: boolean;
  reportsLoading: boolean;
  canWrite: boolean;
  creating: boolean;
  onToggleCreate: () => void;
  createForm: ReactNode;
  onPeriodChange: (range: PeriodRange) => void;
  onRefresh: () => void;
  refreshing: boolean;
  refreshDisabled: boolean;
  reportsError: string;
}) {
  const accountId = accountIdProp ?? getRequestAccount();
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState(loadStatusFilter);
  const [brandFilter, setBrandFilter] = useState<CampaignBrandFilter>(() => loadBrandFilter(accountId));
  const [brandMenuOpen, setBrandMenuOpen] = useState(false);
  const [pageSize, setPageSize] = useState<CampaignPageSize>(loadPageSize);
  const [page, setPage] = useState(0);
  const [preset, setPreset] = useState<Preset>(storedCampaignPreset);
  const [customFrom, setCustomFrom] = useState(() => storedCampaignCustom().from);
  const [customTo, setCustomTo] = useState(() => storedCampaignCustom().to);
  const [visibleColumns, setVisibleColumns] = useState<Set<CampaignColumnKey>>(loadColumnVisibility);
  const [columnsMenuOpen, setColumnsMenuOpen] = useState(false);
  const [sort, setSort] = useState<{ key: CampaignColumnKey; dir: SortDirection } | null>(null);

  useEffect(() => {
    const custom = { from: customFrom, to: customTo };
    onPeriodChange(rangeFor(preset, custom));
    rememberCampaignPeriod(preset, custom);
  }, [preset, customFrom, customTo, onPeriodChange]);

  function handlePeriodChange(newPreset: Preset, newFrom: string, newTo: string) {
    setPreset(newPreset);
    setCustomFrom(newFrom);
    setCustomTo(newTo);
    setPage(0);
  }

  function toggleSort(key: CampaignColumnKey) {
    setSort((current) => {
      if (current?.key !== key) return { key, dir: defaultSortDirection(key) };
      return { key, dir: current.dir === "asc" ? "desc" : "asc" };
    });
    setPage(0);
  }

  function toggleColumn(key: CampaignColumnKey) {
    setVisibleColumns((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      saveColumnVisibility(next);
      return next;
    });
  }

  // Reload when the active account changes (AccountSwitcher).
  useEffect(() => {
    setBrandFilter(loadBrandFilter(accountId));
    setPage(0);
  }, [accountId]);

  // Drop deleted / other-account brand ids once this account's brands are known.
  useEffect(() => {
    if (!brandsReady) return;
    setBrandFilter((prev) => {
      const next = sanitizeCampaignBrandFilter(
        prev,
        brands.map((brand) => brand.id),
      );
      if (next.length === prev.length && next.every((id, index) => id === prev[index])) return prev;
      saveBrandFilter(accountId, next);
      return next;
    });
  }, [brandsReady, brands, accountId]);

  function toggleBrandFilter(value: string) {
    setBrandFilter((prev) => {
      const next = prev.includes(value) ? prev.filter((id) => id !== value) : [...prev, value];
      saveBrandFilter(accountId, next);
      return next;
    });
    setPage(0);
  }

  const sourceName = useMemo(() => new Map(sources.map((source) => [source.id, source.name])), [sources]);
  const reportById = useMemo(() => new Map((reports ?? []).map((row) => [row.id, row])), [reports]);
  const brandOptions = useMemo(
    () => [...brands].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" })),
    [brands],
  );
  const brandFilterLabel = useMemo(() => {
    if (brandFilter.length === 0) return "All brands";
    const names = brandFilter.map((id) =>
      id === NO_BRAND_FILTER ? "No brand" : brandOptions.find((brand) => brand.id === id)?.name ?? id,
    );
    if (names.length === 1) return names[0]!;
    return `${names.length} brands`;
  }, [brandFilter, brandOptions]);

  const rows = useMemo(() => {
    const term = query.trim().toLowerCase();
    return programs.filter((program) => {
      if (status && program.status !== status) return false;
      if (!campaignMatchesBrandFilter(program, brandFilter)) return false;
      if (!term) return true;
      const report = reportById.get(program.id);
      const source = report?.traffic_source_name ?? (program.traffic_source_id ? sourceName.get(program.traffic_source_id) : "");
      return `${program.name} ${program.id} ${program.campaign_key ?? ""} ${program.slug} ${source ?? ""} ${program.brand_name ?? ""}`
        .toLowerCase()
        .includes(term);
    });
  }, [programs, query, status, brandFilter, reportById, sourceName]);

  const sorted = useMemo(() => {
    if (!sort) return rows;
    return [...rows].sort((a, b) =>
      compareCampaignRows(toSortRow(a, reportById.get(a.id), sourceLabel(a, reportById, sourceName)), toSortRow(b, reportById.get(b.id), sourceLabel(b, reportById, sourceName)), sort.key, sort.dir),
    );
  }, [rows, sort, reportById, sourceName]);

  const pageCount = Math.max(1, Math.ceil(sorted.length / pageSize));
  const safePage = Math.min(page, pageCount - 1);
  const start = sorted.length === 0 ? 0 : safePage * pageSize;
  const visible = sorted.slice(start, start + pageSize);

  const displayColumns = CAMPAIGN_COLUMNS.filter((col) => visibleColumns.has(col.key));
  const totals = useMemo(() => {
    const cost: Record<string, number> = {};
    let spendEur: number | null = null;
    let spendUsd: number | null = null;
    const revenue: Record<string, number> = {};
    const profit: Record<string, number> = {};
    const included: CampaignReportRow[] = [];
    for (const program of rows) {
      const report = reportById.get(program.id);
      if (!report?.cost_by_currency) continue;
      included.push(report);
      for (const [code, cents] of Object.entries(report.cost_by_currency)) cost[code] = (cost[code] ?? 0) + cents;
      for (const [code, cents] of Object.entries(report.revenue_by_currency)) revenue[code] = (revenue[code] ?? 0) + cents;
      if (report.spend_eur_cents != null) spendEur = (spendEur ?? 0) + report.spend_eur_cents;
      if (report.spend_usd_cents != null) spendUsd = (spendUsd ?? 0) + report.spend_usd_cents;
      // Every profit is already EUR, so the total is one euro amount.
      for (const [code, cents] of Object.entries(report.profit_by_currency ?? {})) {
        profit[code] = (profit[code] ?? 0) + cents;
      }
    }
    const regCost = totalEventCostCents(included.map((report) => ({
      spendEurCents: report.spend_eur_cents,
      count: report.events.registration ?? 0,
    })));
    const ftdCost = totalEventCostCents(included.map((report) => ({
      spendEurCents: report.spend_eur_cents,
      count: report.events.ftd ?? 0,
    })));
    // Counts follow the filtered campaigns (every page), using the report for the selected period.
    const counts = campaignCountTotals(rows, reportById);
    return { cost, spendEur, spendUsd, revenue, profit, roi: combinedRoi(profit, revenue), regCost, ftdCost, counts };
  }, [rows, reportById]);

  return (
    <section className="card campaign-index">
      <div className="campaign-index-toolbar">
        <div className="campaign-index-filters">
          <select
            aria-label="Status"
            value={status}
            onChange={(event) => {
              const next = campaignStatusFromStorage(event.target.value);
              setStatus(next);
              saveStatusFilter(next);
              setPage(0);
            }}
          >
            <option value="">All</option>
            <option value="active">Active</option>
            <option value="paused">Paused</option>
          </select>
          <div className="relative">
            <button
              className="btn btn-secondary"
              type="button"
              aria-label="Brand"
              aria-expanded={brandMenuOpen}
              onClick={() => setBrandMenuOpen((open) => !open)}
            >
              {brandFilterLabel}
            </button>
            {brandMenuOpen && (
              <div className="columns-menu">
                <div className="columns-menu-backdrop" onClick={() => setBrandMenuOpen(false)} />
                <div className="columns-menu-panel brand-filter-menu">
                  <h3>Brand</h3>
                  <button
                    type="button"
                    className="brand-filter-clear"
                    onClick={() => {
                      setBrandFilter([]);
                      saveBrandFilter(accountId, []);
                      setPage(0);
                    }}
                  >
                    All brands
                  </button>
                  <label>
                    <input
                      type="checkbox"
                      checked={brandFilter.includes(NO_BRAND_FILTER)}
                      onChange={() => toggleBrandFilter(NO_BRAND_FILTER)}
                    />
                    No brand
                  </label>
                  {brandOptions.map((brand) => (
                    <label key={brand.id}>
                      <input
                        type="checkbox"
                        checked={brandFilter.includes(brand.id)}
                        onChange={() => toggleBrandFilter(brand.id)}
                      />
                      {brand.name}
                    </label>
                  ))}
                </div>
              </div>
            )}
          </div>
          <p>
            {loading
              ? "Loading campaigns…"
              : rows.length === 0
                ? "Showing 0 of 0"
                : `Showing ${start + 1}–${start + visible.length} of ${rows.length}`}
          </p>
          {!loading && pageCount > 1 && (
            <nav className="campaign-index-pager-inline" aria-label="Campaigns pagination (top)">
              <button
                className="btn btn-secondary btn-sm"
                type="button"
                disabled={safePage === 0}
                onClick={() => setPage(safePage - 1)}
              >
                Previous
              </button>
              <span aria-live="polite">
                {safePage + 1} / {pageCount}
              </span>
              <button
                className="btn btn-secondary btn-sm"
                type="button"
                disabled={safePage >= pageCount - 1}
                onClick={() => setPage(safePage + 1)}
              >
                Next
              </button>
            </nav>
          )}
        </div>
        <div className="campaign-index-filters">
          <PeriodSelector
            preset={preset}
            customFrom={customFrom}
            customTo={customTo}
            onChange={handlePeriodChange}
          />
          <button
            className="btn btn-secondary campaign-refresh"
            type="button"
            title="Refresh data"
            aria-label="Refresh data"
            aria-busy={refreshing}
            disabled={refreshing || refreshDisabled}
            onClick={onRefresh}
          >
            <Icon name="refresh" className={refreshing ? "icon-spin" : ""} />
          </button>
          <input
            type="search"
            aria-label="Search campaigns"
            placeholder="Search"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setPage(0);
            }}
          />
          <select
            aria-label="Rows per page"
            value={pageSize}
            onChange={(event) => {
              const next = campaignPageSizeFromStorage(event.target.value);
              setPageSize(next);
              savePageSize(next);
              setPage(0);
            }}
          >
            {CAMPAIGN_PAGE_SIZES.map((size) => (
              <option key={size} value={size}>
                {size} / page
              </option>
            ))}
          </select>
          <div className="relative">
            <button
              className="btn btn-secondary"
              type="button"
              onClick={() => setColumnsMenuOpen((open) => !open)}
              aria-label="Columns"
            >
              Columns
            </button>
            {columnsMenuOpen && (
              <div className="columns-menu">
                <div className="columns-menu-backdrop" onClick={() => setColumnsMenuOpen(false)} />
                <div className="columns-menu-panel">
                  <h3>Show columns</h3>
                  {CAMPAIGN_COLUMNS.map((col) => (
                    <label key={col.key}>
                      <input
                        type="checkbox"
                        checked={visibleColumns.has(col.key)}
                        onChange={() => toggleColumn(col.key)}
                      />
                      {col.label}
                    </label>
                  ))}
                </div>
              </div>
            )}
          </div>
          {canWrite && programs.length > 0 && (
            <button className={creating ? "btn btn-secondary" : "btn btn-primary"} type="button" onClick={onToggleCreate}>
              {creating ? "Cancel" : "Create a campaign"}
            </button>
          )}
        </div>
      </div>
      {reportsError ? (
        <p className="campaign-refresh-error" role="alert">{reportsError}</p>
      ) : null}
      {createForm}
      <div className="table-wrap">
        <table className="table campaign-index-table">
          <thead>
            <tr>
              {displayColumns.map((col) => (
                <th
                  key={col.key}
                  className={col.className}
                  aria-sort={sort?.key === col.key ? (sort.dir === "asc" ? "ascending" : "descending") : "none"}
                >
                  <button type="button" className="col-sort" title={col.title} onClick={() => toggleSort(col.key)}>
                    <span>{col.label}</span>
                    {sort?.key === col.key && (
                      <span className="col-sort-mark" aria-hidden="true">{sort.dir === "asc" ? "↑" : "↓"}</span>
                    )}
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {loading && (
              <tr>
                <td colSpan={displayColumns.length}>Loading campaigns…</td>
              </tr>
            )}
            {!loading && visible.length === 0 && (
              <tr>
                <td colSpan={displayColumns.length}>
                  {programs.length === 0 ? "No campaigns yet." : "No campaigns match this filter."}
                </td>
              </tr>
            )}
            {visible.map((program) => {
              const report = reportById.get(program.id);
              const metrics = report?.metrics;
              const currency = report?.currency ?? "USD";
              const costCurrency = report?.cost_currency ?? currency;
              const source =
                report?.traffic_source_name ??
                (program.traffic_source_id ? sourceName.get(program.traffic_source_id) : null);
              const events = report?.events ?? {};
              const registrations = events.registration ?? 0;
              const ftd = events.ftd ?? 0;

              return (
                <tr key={program.id}>
                  {visibleColumns.has("status") && (
                    <td className="col-status">
                      <span className={`list-status is-${program.status}`}>{program.status}</span>
                    </td>
                  )}
                  {visibleColumns.has("campaign") && (
                    <td>
                      <Link to={campaignHref(program.id)}>{program.name}</Link>
                      <small className="mono">{program.campaign_key ?? program.slug}</small>
                    </td>
                  )}
                  {visibleColumns.has("brand") && <td>{program.brand_name || "—"}</td>}
                  {visibleColumns.has("id") && <td className="mono">{program.id}</td>}
                  {visibleColumns.has("source") && <td>{source || "—"}</td>}
                  {visibleColumns.has("created") && <td className="mono whitespace-nowrap">{formatCreated(program.created_at)}</td>}
                  {visibleColumns.has("clicks") && (
                    <td className="num">{metrics && !reportsLoading ? formatCount(metrics.clicks) : "…"}</td>
                  )}
                  {visibleColumns.has("registrations") && (
                    <td className="num">{metrics && !reportsLoading ? formatCount(registrations) : "…"}</td>
                  )}
                  {visibleColumns.has("ftd") && (
                    <td className="num">{metrics && !reportsLoading ? formatCount(ftd) : "…"}</td>
                  )}
                  {visibleColumns.has("conversions") && (
                    <td className="num">{metrics && !reportsLoading ? formatCount(metrics.leads) : "…"}</td>
                  )}
                  {visibleColumns.has("revenue") && (
                    <td className="num">
                      {metrics && !reportsLoading ? (
                        report?.revenue_hint ? (
                          <span
                            className="revenue-hint"
                            title={
                              report.revenue_hint === "no_brand"
                                ? "This campaign has conversions but no offer or brand, so revenue stays at zero. Open the campaign and choose the offer."
                                : `Conversions are linked to ${report.revenue_brand_name ?? "a brand"} with no FTD or registration deal. Set the payout on the brand.`
                            }
                          >
                            {report.revenue_hint === "no_brand" ? "No brand" : "No deal"}
                          </span>
                        ) : (
                          formatMoneyTotals(report?.revenue_by_currency, currency)
                        )
                      ) : (
                        "…"
                      )}
                    </td>
                  )}
                  {visibleColumns.has("cost") && (
                    <td className="num">
                      {metrics && !reportsLoading ? formatMoneyTotals(report?.cost_by_currency, costCurrency) : "…"}
                    </td>
                  )}
                  {visibleColumns.has("spendEur") && (
                    <td className="num">
                      {metrics && !reportsLoading ? (
                        <SpendAmount cents={report?.spend_eur_cents} currency="EUR" native={report?.spend_native} rates={report?.spend_rates} />
                      ) : "…"}
                    </td>
                  )}
                  {visibleColumns.has("regCost") && (
                    <td className="num">
                      {metrics && !reportsLoading ? (
                        <EventCostAmount spendEurCents={report?.spend_eur_cents} count={registrations} kind="registration" />
                      ) : "…"}
                    </td>
                  )}
                  {visibleColumns.has("ftdCost") && (
                    <td className="num">
                      {metrics && !reportsLoading ? (
                        <EventCostAmount spendEurCents={report?.spend_eur_cents} count={ftd} kind="ftd" />
                      ) : "…"}
                    </td>
                  )}
                  {visibleColumns.has("spendUsd") && (
                    <td className="num">
                      {metrics && !reportsLoading ? (
                        <SpendAmount cents={report?.spend_usd_cents} currency="USD" native={report?.spend_native} rates={report?.spend_rates} />
                      ) : "…"}
                    </td>
                  )}
                  {visibleColumns.has("impressions") && (
                    <td className="num">
                      {metrics && !reportsLoading ? formatImportedCount(report?.impressions ?? null) : "…"}
                    </td>
                  )}
                  {visibleColumns.has("profit") && (
                    <td className="num">
                      {metrics && !reportsLoading ? formatProfit(report?.profit_by_currency, costCurrency) : "…"}
                    </td>
                  )}
                  {visibleColumns.has("roi") && (
                    <td className="num">{metrics && !reportsLoading ? (metrics.roi == null ? "n/a" : formatPercent(metrics.roi)) : "…"}</td>
                  )}
                </tr>
              );
            })}
          </tbody>
          {rows.length > 0 && (
            <tfoot>
              <tr>
                {displayColumns.map((col) => {
                  const value = (() => {
                    if (reportsLoading || !reports) return "…";
                    if (col.key === "campaign") return "Total";
                    if (col.key === "clicks") return formatCount(totals.counts.clicks);
                    if (col.key === "registrations") return formatCount(totals.counts.registrations);
                    if (col.key === "ftd") return formatCount(totals.counts.ftd);
                    if (col.key === "conversions") return formatCount(totals.counts.conversions);
                    if (col.key === "impressions") return formatImportedCount(totals.counts.impressions);
                    if (col.key === "revenue") return formatMoneyTotals(totals.revenue);
                    if (col.key === "cost") return formatMoneyTotals(totals.cost);
                    if (col.key === "spendEur") return totals.spendEur == null ? "–" : formatMoney(totals.spendEur, "EUR");
                    if (col.key === "regCost") return <EventCostAmount cents={totals.regCost} kind="registration" />;
                    if (col.key === "ftdCost") return <EventCostAmount cents={totals.ftdCost} kind="ftd" />;
                    if (col.key === "spendUsd") return totals.spendUsd == null ? "–" : formatMoney(totals.spendUsd, "USD");
                    if (col.key === "profit") return formatProfit(totals.profit);
                    if (col.key === "roi") return totals.roi == null ? "n/a" : formatPercent(totals.roi);
                    return "";
                  })();
                  return (
                    <td key={col.key} className={col.className}>
                      {value}
                    </td>
                  );
                })}
              </tr>
            </tfoot>
          )}
        </table>
      </div>
      {!loading && rows.length > 0 && (
        <nav className="campaign-index-pager" aria-label="Campaigns pagination">
          <span className="campaign-index-pager-summary">
            Showing {start + 1}–{start + visible.length} of {rows.length}
          </span>
          <div className="campaign-index-pager-controls">
            <button
              className="btn btn-secondary"
              type="button"
              disabled={safePage === 0}
              onClick={() => setPage(safePage - 1)}
            >
              Previous
            </button>
            <span aria-live="polite">
              Page {safePage + 1} of {pageCount}
            </span>
            <button
              className="btn btn-secondary"
              type="button"
              disabled={safePage >= pageCount - 1}
              onClick={() => setPage(safePage + 1)}
            >
              Next
            </button>
          </div>
        </nav>
      )}
    </section>
  );
}
