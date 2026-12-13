import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { DateRangePicker } from "./DateRangePicker";
import {
  api,
  cachedRequest,
  getRequestAccount,
  formatMoney,
  formatMoneyTotals,
  formatPercent,
  formatProfit,
  otherCurrencies,
  type CampaignReportRow,
  type EventMetrics,
  type Group,
  type GroupedReportRow,
  type TrafficSource,
  type TrendPoint,
} from "../lib/api";
import { cacheGeneration, onCacheInvalidated, readCached, writeCached } from "../lib/cache";
import { ErrorBox } from "./ui";
import { SpendAmount } from "./SpendAmount";
import { EventCostAmount } from "./EventCost";
import { DrilldownPanel } from "./Drilldown";
import { useReportRowActions } from "./ReportRowActions";
import { eventLabel, sortEvents } from "../lib/events";
import { combinedRoi } from "../../shared/currency";
import { FTD_COST_FORMULA, REG_COST_FORMULA, totalEventCostCents } from "../../shared/event-cost";
import { formatCount, sumReportCounts, type ReportCountRow } from "../lib/campaign-totals";
import { useSubLabels, withSubLabels } from "../lib/sources-api";
import { REPORT_DIMENSIONS, groupOptions } from "../lib/report-dimensions";

/** Event names present in rows, one report column each. */
function eventColumns(rows: Array<{ events: Record<string, number> }>): string[] {
  return sortEvents([...new Set(rows.flatMap((row) => Object.keys(row.events)))]);
}

/** Event count with its CR and cost per event. */
function EventCell({ metrics, currency }: { metrics?: EventMetrics; currency: string }) {
  if (!metrics) return <td>{formatCount(0)}</td>;
  return (
    <td>
      {formatCount(metrics.count)}
      <div className="text-xs text-[var(--velo-muted)]">
        {formatPercent(metrics.cr)}
        {metrics.cpa_cents != null && ` · ${formatMoney(metrics.cpa_cents, currency)}`}
      </div>
    </td>
  );
}

/** Revenue in the report currency, plus other currencies (never summed together). */
function RevenueCell({
  row,
}: {
  row: { metrics: { revenue_cents: number }; currency: string; revenue_by_currency: Record<string, number> };
}) {
  const others = otherCurrencies(row.revenue_by_currency, row.currency);
  return (
    <td>
      {formatMoney(row.metrics.revenue_cents, row.currency)}
      {others && <div className="text-xs text-[var(--velo-muted)]">{others}</div>}
    </td>
  );
}

type DatePreset =
  | "today"
  | "yesterday"
  | "7d"
  | "30d"
  | "this_month"
  | "last_month"
  | "all"
  | "custom";

const DATE_PRESETS: Array<{ value: DatePreset; label: string }> = [
  { value: "today", label: "Today" },
  { value: "yesterday", label: "Yesterday" },
  { value: "7d", label: "Last 7 days" },
  { value: "30d", label: "Last 30 days" },
  { value: "this_month", label: "This month" },
  { value: "last_month", label: "Last month" },
  { value: "all", label: "All time" },
  { value: "custom", label: "Custom range" },
];

/** Inside one campaign, grouping by campaign is meaningless. */
const GROUP_BY_OPTIONS = REPORT_DIMENSIONS.filter((d) => d.value !== "campaign");

const DAY_MS = 24 * 60 * 60 * 1000;

function isoLocalDate(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

/** Date presets use stable YYYY-MM-DD strings so browser & Worker caches hit across reloads. */
function presetRange(
  preset: DatePreset,
  custom: { from: string; to: string },
  now = new Date(),
): { from?: string; to?: string } {
  const todayStr = isoLocalDate(now);
  switch (preset) {
    case "all":
      return {};
    case "custom":
      return {
        from: custom.from || undefined,
        to: custom.to || undefined,
      };
    case "today":
      return { from: todayStr, to: todayStr };
    case "yesterday": {
      const yesterday = new Date(now);
      yesterday.setDate(yesterday.getDate() - 1);
      const yStr = isoLocalDate(yesterday);
      return { from: yStr, to: yStr };
    }
    case "this_month":
      return { from: isoLocalDate(new Date(now.getFullYear(), now.getMonth(), 1)), to: todayStr };
    case "last_month": {
      const start = new Date(now.getFullYear(), now.getMonth() - 1, 1);
      const end = new Date(now.getFullYear(), now.getMonth(), 0);
      return { from: isoLocalDate(start), to: isoLocalDate(end) };
    }
    default: {
      const days = preset === "7d" ? 7 : 30;
      const start = new Date(now);
      start.setDate(start.getDate() - (days - 1));
      return { from: isoLocalDate(start), to: todayStr };
    }
  }
}

function queryString(filters: Record<string, string | number | undefined>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (value != null && value !== "") params.set(key, String(value));
  }
  const qs = params.toString();
  return qs ? `?${qs}` : "";
}

export function CampaignReportPanel({ canWrite = true }: { canWrite?: boolean }) {
  const [campaigns, setCampaigns] = useState<CampaignReportRow[]>([]);
  const [groups, setGroups] = useState<Group[]>([]);
  const [sources, setSources] = useState<TrafficSource[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(true);
  const [selectionEpoch, setSelectionEpoch] = useState(0);
  const [doneTrendsKey, setDoneTrendsKey] = useState("");
  const [doneInitialGroupedKey, setDoneInitialGroupedKey] = useState("");
  const [preset, setPreset] = useState<DatePreset>("30d");
  const [customFrom, setCustomFrom] = useState("");
  const [customTo, setCustomTo] = useState("");
  const [rangeOpen, setRangeOpen] = useState(false);
  const [groupId, setGroupId] = useState("");
  const [sourceId, setSourceId] = useState("");
  const [status, setStatus] = useState("");
  const [selectedId, setSelectedId] = useState("");
  const selectCampaign = (nextId: string) => {
    setSelectedId(nextId);
    setSelectionEpoch((n) => n + 1);
    setDoneTrendsKey("");
    setDoneInitialGroupedKey("");
  };
  const subLabels = useSubLabels(selectedId);
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [trends, setTrends] = useState<TrendPoint[]>([]);
  const [groupBy, setGroupBy] = useState("country");
  const [groupedRows, setGroupedRows] = useState<GroupedReportRow[]>([]);
  const [trendsVersion, setTrendsVersion] = useState(0);
  const [groupedVersion, setGroupedVersion] = useState(0);
  const lastTrendsVersion = useRef(0);
  const lastGroupedVersion = useRef(0);
  const campaignEvents = useMemo(() => eventColumns(campaigns), [campaigns]);

  const filters = useMemo(() => {
    const range = presetRange(preset, { from: customFrom, to: customTo });
    return {
      from: range.from,
      to: range.to,
      group_id: groupId || undefined,
      traffic_source_id: sourceId || undefined,
      status: status || undefined,
    };
  }, [preset, customFrom, customTo, groupId, sourceId, status]);

  useEffect(() => {
    cachedRequest<{ groups: Group[] }>("/api/entities/groups").then(({ groups: items }) => setGroups(items)).catch(() => {});
    cachedRequest<{ traffic_sources: TrafficSource[] }>("/api/entities/traffic-sources").then(({ traffic_sources }) => setSources(traffic_sources)).catch(() => {});
  }, []);

  useEffect(() => {
    let cancelled = false;
    setError("");
    const accountId = getRequestAccount();
    const cacheKey = `/api/reports/campaigns${queryString(filters)}`;
    const cached = readCached<{ campaigns: CampaignReportRow[] }>(accountId, cacheKey);
    if (cached) {
      setCampaigns(cached.data.campaigns);
      if (!selectedId && cached.data.campaigns[0]) selectCampaign(cached.data.campaigns[0].id);
      if (cached.fresh) {
        setBusy(false);
        return;
      }
    } else {
      setBusy(true);
    }
    const gen = cacheGeneration(accountId);
    const loadCampaigns = async () => {
      try {
        return await api.campaignReports(filters);
      } catch (err) {
        if (cancelled) throw err;
        // Retry once after a short backoff if D1 hits transient contention.
        if (err instanceof Error && err.message === "Request failed") {
          await new Promise((r) => window.setTimeout(r, 1500));
          if (!cancelled) return await api.campaignReports(filters);
        }
        throw err;
      }
    };
    loadCampaigns()
      .then((payload) => {
        if (!cancelled && cacheGeneration(accountId) === gen) {
          writeCached(accountId, cacheKey, payload, Date.now(), gen);
          setCampaigns(payload.campaigns);
          if (!selectedId && payload.campaigns[0]) selectCampaign(payload.campaigns[0].id);
        }
      })
      .catch((err) => {
        if (!cancelled && !cached) setError(err instanceof Error ? err.message : "Failed to load report");
      })
      .finally(() => {
        if (!cancelled) setBusy(false);
      });
    return () => {
      cancelled = true;
    };
  }, [filters]);

  const trendsKey = selectedId ? `${selectionEpoch}|${selectedId}|${filters.from ?? ""}|${filters.to ?? ""}|${trendsVersion}` : "";
  // Key initial breakdown readiness without `groupBy` so switching the Breakdown dimension
  // never re-defers or reloads an already-loaded DrilldownPanel.
  const initialGroupedKey = selectedId ? `${selectionEpoch}|${selectedId}|${filters.from ?? ""}|${filters.to ?? ""}` : "";
  const detailPending = Boolean(selectedId) && (doneTrendsKey !== trendsKey || doneInitialGroupedKey !== initialGroupedKey);

  useEffect(() => {
    const forceFresh = trendsVersion !== lastTrendsVersion.current;
    lastTrendsVersion.current = trendsVersion;
    if (!selectedId) {
      setTrends([]);
      return;
    }
    let cancelled = false;
    const accountId = getRequestAccount();
    const cacheKey = `/api/reports/campaigns/${selectedId}/trends${queryString({ from: filters.from, to: filters.to })}`;
    const cached = !forceFresh ? readCached<{ trends: TrendPoint[]; cost_currency: string }>(accountId, cacheKey) : null;
    if (cached) {
      setTrends(cached.data.trends);
      if (cached.fresh) {
        setDoneTrendsKey(trendsKey);
        return;
      }
    }
    const gen = cacheGeneration(accountId);
    let unsubscribe: (() => void) | null = onCacheInvalidated((invalidated, reason) => {
      if (!cancelled && reason === "mutation" && (!invalidated || invalidated === accountId)) {
        setTrendsVersion((v) => v + 1);
      }
    });
    api
      .campaignTrends(selectedId, { from: filters.from, to: filters.to, fresh: forceFresh })
      .then((payload) => {
        if (!cancelled && cacheGeneration(accountId) === gen) {
          writeCached(accountId, cacheKey, payload, Date.now(), gen);
          setTrends(payload.trends);
        }
      })
      .catch(() => {
        if (!cancelled && !cached) setTrends([]);
      })
      .finally(() => {
        if (!cancelled) setDoneTrendsKey(trendsKey);
        if (unsubscribe) {
          unsubscribe();
          unsubscribe = null;
        }
      });
    return () => {
      cancelled = true;
      if (unsubscribe) {
        unsubscribe();
        unsubscribe = null;
      }
    };
  }, [selectedId, filters.from, filters.to, trendsVersion, trendsKey]);

  useEffect(() => {
    const forceFresh = groupedVersion !== lastGroupedVersion.current;
    lastGroupedVersion.current = groupedVersion;
    if (!selectedId) {
      setGroupedRows([]);
      return;
    }
    let cancelled = false;
    const accountId = getRequestAccount();
    const cacheKey = `/api/reports/grouped${queryString({ by: groupBy, campaign_id: selectedId, from: filters.from, to: filters.to })}`;
    const cached = !forceFresh ? readCached<{ by: string; rows: GroupedReportRow[] }>(accountId, cacheKey) : null;
    if (cached) {
      setGroupedRows(cached.data.rows);
      if (cached.fresh) {
        setDoneInitialGroupedKey(initialGroupedKey);
        return;
      }
    }
    const gen = cacheGeneration(accountId);
    let unsubscribe: (() => void) | null = onCacheInvalidated((invalidated, reason) => {
      if (!cancelled && reason === "mutation" && (!invalidated || invalidated === accountId)) {
        setGroupedVersion((v) => v + 1);
      }
    });
    api
      .groupedReport(groupBy, { campaign_id: selectedId, from: filters.from, to: filters.to, fresh: forceFresh })
      .then((payload) => {
        if (!cancelled && cacheGeneration(accountId) === gen) {
          writeCached(accountId, cacheKey, payload, Date.now(), gen);
          setGroupedRows(payload.rows);
        }
      })
      .catch(() => {
        if (!cancelled && !cached) setGroupedRows([]);
      })
      .finally(() => {
        if (!cancelled) setDoneInitialGroupedKey(initialGroupedKey);
        if (unsubscribe) {
          unsubscribe();
          unsubscribe = null;
        }
      });
    return () => {
      cancelled = true;
      if (unsubscribe) {
        unsubscribe();
        unsubscribe = null;
      }
    };
  }, [selectedId, groupBy, filters.from, filters.to, groupedVersion, initialGroupedKey]);

  const rowActions = useReportRowActions({
    campaignId: selectedId,
    groupBy,
    from: filters.from,
    to: filters.to,
    onChanged: () => setGroupedVersion((v) => v + 1),
    onError: setError,
  });

  const selectedName = campaigns.find((row) => row.id === selectedId)?.name ?? "selected campaign";
  const exportCampaignsUrl = `/api/reports/campaigns.csv${queryString(filters)}`;

  async function bulkSetStatus(next: "active" | "paused") {
    if (checked.size === 0) return;
    setBusy(true);
    setError("");
    try {
      await api.bulkUpdatePrograms([...checked], { status: next });
      const { campaigns: rows } = await api.campaignReports(filters);
      setCampaigns(rows);
      setChecked(new Set());
    } catch (err) {
      setError(err instanceof Error ? err.message : "Bulk update failed");
    } finally {
      setBusy(false);
    }
  }

  function toggleCheck(id: string) {
    setChecked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  return (
    <div className="space-y-6">
      <div className="card p-5">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <h2 className="font-semibold">Campaign report</h2>
            <p className="mt-1 text-sm text-[var(--velo-muted)]">
              Metrics across all campaigns.
            </p>
          </div>
          <a className="btn btn-secondary text-sm" href={exportCampaignsUrl}>
            Export CSV
          </a>
          {canWrite && checked.size > 0 && (
            <div className="flex flex-wrap gap-2">
              <button
                className="btn btn-secondary text-sm"
                disabled={busy}
                onClick={() => bulkSetStatus("paused")}
                type="button"
              >
                Pause selected ({checked.size})
              </button>
              <button
                className="btn btn-secondary text-sm"
                disabled={busy}
                onClick={() => bulkSetStatus("active")}
                type="button"
              >
                Activate selected ({checked.size})
              </button>
            </div>
          )}
        </div>

        <ErrorBox message={error} />

        <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
          <FilterSelect
            label="Date range"
            value={preset}
            onChange={(v) => {
              if (v === "custom") {
                setRangeOpen(true);
                return;
              }
              setPreset(v as DatePreset);
            }}
            options={DATE_PRESETS}
          />
          {preset === "custom" && (
            <button className="btn btn-secondary text-sm self-end" type="button" onClick={() => setRangeOpen(true)}>
              {customFrom && customTo ? `${customFrom} – ${customTo}` : "Choose dates"}
            </button>
          )}
          {rangeOpen && (
            <DateRangePicker
              from={customFrom}
              to={customTo}
              onClose={() => setRangeOpen(false)}
              onApply={(from, to) => {
                setCustomFrom(from);
                setCustomTo(to);
                setPreset("custom");
                setRangeOpen(false);
              }}
            />
          )}
          <FilterSelect
            label="Group"
            value={groupId}
            onChange={setGroupId}
            options={[{ value: "", label: "All groups" }, ...groups.map((g) => ({ value: g.id, label: g.name }))]}
          />
          <FilterSelect
            label="Traffic source"
            value={sourceId}
            onChange={setSourceId}
            options={[
              { value: "", label: "All sources" },
              ...sources.map((s) => ({ value: s.id, label: s.name })),
            ]}
          />
          <FilterSelect
            label="Status"
            value={status}
            onChange={setStatus}
            options={[
              { value: "", label: "All (active + paused)" },
              { value: "active", label: "Active" },
              { value: "paused", label: "Paused" },
              { value: "archived", label: "Archived (deleted)" },
            ]}
          />
        </div>
      </div>

      <div className="card overflow-hidden p-5">
        {busy && campaigns.length === 0 ? (
          <p className="text-[var(--velo-muted)]">Loading report…</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="table">
              <thead>
                <tr>
                  {canWrite && <th />}
                  <th>Campaign</th>
                  <th>Clicks</th>
                  <th>LP CTR</th>
                  <th>CR</th>
                  <th>LP Clicks</th>
                  <th>Conversions</th>
                  {campaignEvents.map((name) => (
                    <th key={name}>{eventLabel(name)}</th>
                  ))}
                  <th>EPC</th>
                  <th>CPC</th>
                  <th>Revenue</th>
                  <th>Cost</th>
                  <th>Spend € (EUR)</th>
                  <th title={REG_COST_FORMULA}>Reg cost</th>
                  <th title={FTD_COST_FORMULA}>FTD cost</th>
                  <th>Spend $ (USD)</th>
                  <th>Profit</th>
                  <th>ROI</th>
                </tr>
              </thead>
              <tbody>
                {campaigns.length === 0 && (
                  <tr>
                    <td colSpan={(canWrite ? 17 : 16) + campaignEvents.length} className="text-[var(--velo-muted)]">
                      No campaigns match these filters.
                    </td>
                  </tr>
                )}
                {campaigns.map((row) => (
                  <tr
                    key={row.id}
                    className={selectedId === row.id ? "bg-[var(--velo-accent-soft)]" : undefined}
                    onClick={() => selectCampaign(row.id)}
                    style={{ cursor: "pointer" }}
                  >
                    {canWrite && (
                      <td onClick={(e) => e.stopPropagation()}>
                        <input
                          checked={checked.has(row.id)}
                          onChange={() => toggleCheck(row.id)}
                          type="checkbox"
                        />
                      </td>
                    )}
                    <td>
                      <button className="text-left" type="button">
                        <div className="font-medium">
                          {row.name}
                          {row.status !== "active" && (
                            <span className="ml-2 text-xs font-normal text-[var(--velo-muted)]">
                              {row.status}
                            </span>
                          )}
                        </div>
                        <div className="mono text-xs text-[var(--velo-muted)]">
                          {row.campaign_key ?? row.slug}
                        </div>
                      </button>
                    </td>
                    <td>{formatCount(row.metrics.clicks)}</td>
                    <td>{formatPercent(row.metrics.lp_ctr)}</td>
                    <td>{formatPercent(row.metrics.cr)}</td>
                    <td>{formatCount(row.metrics.lp_clicks)}</td>
                    <td>{formatCount(row.metrics.leads)}</td>
                    {campaignEvents.map((name) => (
                      <EventCell currency={row.cost_currency ?? row.currency} key={name} metrics={row.event_metrics[name]} />
                    ))}
                    <td>{formatMoney(row.metrics.epc_cents, row.currency)}</td>
                    <td>{row.cost_currency ? formatMoney(row.metrics.cpc_cents, row.cost_currency) : "n/a"}</td>
                    <RevenueCell row={row} />
                    <td>{formatMoneyTotals(row.cost_by_currency, row.cost_currency ?? row.currency)}</td>
                    <td>
                      <SpendAmount cents={row.spend_eur_cents} currency="EUR" native={row.spend_native} rates={row.spend_rates} />
                    </td>
                    <td>
                      <EventCostAmount spendEurCents={row.spend_eur_cents} count={row.events.registration ?? 0} kind="registration" />
                    </td>
                    <td>
                      <EventCostAmount spendEurCents={row.spend_eur_cents} count={row.events.ftd ?? 0} kind="ftd" />
                    </td>
                    <td>
                      <SpendAmount cents={row.spend_usd_cents} currency="USD" native={row.spend_native} rates={row.spend_rates} />
                    </td>
                    <td>{formatProfit(row.profit_by_currency, row.cost_currency ?? row.currency)}</td>
                    <td>{row.metrics.roi == null ? "n/a" : formatPercent(row.metrics.roi)}</td>
                  </tr>
                ))}
              </tbody>
              {campaigns.length > 0 && <MoneyFooter rows={campaigns} leadColumns={canWrite ? 2 : 1} />}
            </table>
          </div>
        )}
      </div>

      {selectedId && (
        <div className="card p-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h3 className="font-semibold">Trends — {selectedName}</h3>
            <div className="flex gap-2">
              <a
                className="btn btn-secondary text-sm"
                href={`/api/reports/clicks.csv${queryString({ program_id: selectedId, from: filters.from, to: filters.to })}`}
              >
                Export clicklog
              </a>
              <a
                className="btn btn-secondary text-sm"
                href={`/api/reports/conversions.csv${queryString({ program_id: selectedId, from: filters.from, to: filters.to })}`}
              >
                Export conversions
              </a>
            </div>
          </div>
          <TrendChart points={trends} />
        </div>
      )}

      {selectedId && (
        <div className="card p-5">
          <h3 className="font-semibold">Breakdown — {selectedName}</h3>
          <div className="mt-3 flex flex-wrap items-end justify-between gap-3">
            <div className="w-56">
              <FilterSelect label="Group by" value={groupBy} onChange={setGroupBy} options={withSubLabels(GROUP_BY_OPTIONS, subLabels)} />
            </div>
            <a
              className="btn btn-secondary text-sm"
              href={`/api/reports/grouped.csv${queryString({ by: groupBy, campaign_id: selectedId, from: filters.from, to: filters.to })}`}
            >
              Export CSV
            </a>
          </div>
          {canWrite && rowActions.hasActions && (
            <p className="mt-2 text-xs text-[var(--velo-muted)]">
              {groupBy === "path"
                ? "Pause a path to stop sending traffic to it; its stats stay."
                : "Set cost spreads a total over this row's clicks in the selected period and replaces their cost."}
            </p>
          )}
          <GroupedTable
            actions={canWrite && rowActions.hasActions ? rowActions.render : undefined}
            pausedKey={(key) => groupBy === "path" && rowActions.pathEnabled(key) === false}
            rows={groupedRows}
          />
        </div>
      )}

      <DrilldownPanel
        campaignId={selectedId || undefined}
        defer={busy || detailPending}
        from={filters.from}
        to={filters.to}
      />
    </div>
  );
}

function FilterSelect({
  label,
  value,
  onChange,
  options,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  options: Array<{ value: string; label: string; group?: string }>;
}) {
  const sections = groupOptions(options);
  return (
    <label className="block space-y-2">
      <span className="text-sm font-medium text-[var(--velo-muted)]">{label}</span>
      <select
        className="input"
        value={value}
        onChange={(e) => onChange(e.target.value)}
      >
        {sections.map(([group, items]) => {
          const rendered = items.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ));
          return group ? (
            <optgroup key={group} label={group}>
              {rendered}
            </optgroup>
          ) : (
            rendered
          );
        })}
      </select>
    </label>
  );
}

function GroupedTable({
  rows,
  actions,
  pausedKey,
}: {
  rows: GroupedReportRow[];
  actions?: (row: GroupedReportRow) => ReactNode;
  pausedKey?: (key: string) => boolean;
}) {
  const events = eventColumns(rows);
  return (
    <div className="mt-4 overflow-x-auto">
      <table className="table">
        <thead>
          <tr>
            <th>Group</th>
            <th>Clicks</th>
            <th>Unique</th>
            <th>Bots</th>
            <th>LP Clicks</th>
            <th>Conversions</th>
            {events.map((name) => (
              <th key={name}>{eventLabel(name)}</th>
            ))}
            <th>CR</th>
            <th>EPC</th>
            <th>Revenue</th>
            <th>Cost</th>
            <th>Profit</th>
            <th>ROI</th>
            {actions && <th>Actions</th>}
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 && (
            <tr>
              <td colSpan={(actions ? 13 : 12) + events.length} className="text-[var(--velo-muted)]">
                No data for this period.
              </td>
            </tr>
          )}
          {rows.map((row) => (
            <tr key={row.key ?? "__none"}>
              <td className="font-medium">
                {row.label}
                {row.key != null && pausedKey?.(row.key) && (
                  <span className="ml-2 text-xs font-normal text-[var(--velo-muted)]">paused</span>
                )}
              </td>
              <td>{formatCount(row.metrics.clicks)}</td>
              <td>{formatCount(row.unique_clicks)}</td>
              <td>{formatCount(row.bot_clicks)}</td>
              <td>{formatCount(row.metrics.lp_clicks)}</td>
              <td>{formatCount(row.metrics.leads)}</td>
              {events.map((name) => (
                <EventCell currency={row.cost_currency ?? row.currency} key={name} metrics={row.event_metrics[name]} />
              ))}
              <td>{formatPercent(row.metrics.cr)}</td>
              <td>{formatMoney(row.metrics.epc_cents, row.currency)}</td>
              <RevenueCell row={row} />
              <td>{formatMoneyTotals(row.cost_by_currency, row.cost_currency ?? row.currency)}</td>
              <td>{formatProfit(row.profit_by_currency, row.cost_currency ?? row.currency)}</td>
              <td>{row.metrics.roi == null ? "n/a" : formatPercent(row.metrics.roi)}</td>
              {actions && <td className="whitespace-nowrap">{actions(row)}</td>}
            </tr>
          ))}
        </tbody>
        {rows.length > 0 && (
          <tfoot>
            <tr>
              <MoneyTotalCells rows={rows} />
              {actions && <td />}
            </tr>
          </tfoot>
        )}
      </table>
    </div>
  );
}

function summed(rows: Array<{ revenue_by_currency?: Record<string, number>; cost_by_currency?: Record<string, number>; profit_by_currency?: Record<string, number> | null }>) {
  const revenue: Record<string, number> = {};
  const cost: Record<string, number> = {};
  const profit: Record<string, number> = {};
  for (const row of rows) {
    for (const [code, cents] of Object.entries(row.revenue_by_currency ?? {})) revenue[code] = (revenue[code] ?? 0) + cents;
    for (const [code, cents] of Object.entries(row.cost_by_currency ?? {})) cost[code] = (cost[code] ?? 0) + cents;
    // Every profit is already EUR. A row that could not be converted is left out of the total.
    for (const [code, cents] of Object.entries(row.profit_by_currency ?? {})) {
      profit[code] = (profit[code] ?? 0) + cents;
    }
  }
  return { revenue, cost, profit, roi: combinedRoi(profit, revenue) };
}

function countRow(row: {
  metrics: { clicks: number; lp_clicks: number; leads: number };
  unique_clicks?: number;
  bot_clicks?: number;
  events: Record<string, number>;
}): ReportCountRow {
  return {
    clicks: row.metrics.clicks,
    lpClicks: row.metrics.lp_clicks,
    conversions: row.metrics.leads,
    uniqueClicks: row.unique_clicks,
    botClicks: row.bot_clicks,
    events: row.events,
  };
}

/** Total row for a grouped report. Cost and profit stay split by currency. Rates are not summed. */
function MoneyTotalCells({ rows }: { rows: GroupedReportRow[] }) {
  const totals = summed(rows);
  const counts = sumReportCounts(rows.map(countRow));
  const events = eventColumns(rows);
  return (
    <>
      <td>Total</td>
      <td>{formatCount(counts.clicks)}</td>
      <td>{formatCount(counts.uniqueClicks)}</td>
      <td>{formatCount(counts.botClicks)}</td>
      <td>{formatCount(counts.lpClicks)}</td>
      <td>{formatCount(counts.conversions)}</td>
      {events.map((name) => (
        <td key={name}>{formatCount(counts.events[name] ?? 0)}</td>
      ))}
      <td />
      <td />
      <td>{formatMoneyTotals(totals.revenue)}</td>
      <td>{formatMoneyTotals(totals.cost)}</td>
      <td>{formatProfit(totals.profit)}</td>
      <td>{totals.roi == null ? "n/a" : formatPercent(totals.roi)}</td>
    </>
  );
}

function MoneyFooter({ rows, leadColumns }: { rows: CampaignReportRow[]; leadColumns: number }) {
  const totals = summed(rows);
  let spendEur: number | null = null;
  let spendUsd: number | null = null;
  for (const row of rows) {
    if (row.spend_eur_cents != null) spendEur = (spendEur ?? 0) + row.spend_eur_cents;
    if (row.spend_usd_cents != null) spendUsd = (spendUsd ?? 0) + row.spend_usd_cents;
  }
  const regCost = totalEventCostCents(rows.map((row) => ({
    spendEurCents: row.spend_eur_cents,
    count: row.events.registration ?? 0,
  })));
  const ftdCost = totalEventCostCents(rows.map((row) => ({
    spendEurCents: row.spend_eur_cents,
    count: row.events.ftd ?? 0,
  })));
  const events = eventColumns(rows);
  const counts = sumReportCounts(rows.map(countRow));
  return (
    <tfoot>
      <tr>
        {Array.from({ length: leadColumns }, (_, index) => (
          <td key={index}>{index === leadColumns - 1 ? "Total" : ""}</td>
        ))}
        <td>{formatCount(counts.clicks)}</td>
        <td />
        <td />
        <td>{formatCount(counts.lpClicks)}</td>
        <td>{formatCount(counts.conversions)}</td>
        {events.map((name) => (
          <td key={name}>{formatCount(counts.events[name] ?? 0)}</td>
        ))}
        <td />
        <td />
        <td>{formatMoneyTotals(totals.revenue)}</td>
        <td>{formatMoneyTotals(totals.cost)}</td>
        <td>{spendEur == null ? "–" : formatMoney(spendEur, "EUR")}</td>
        <td><EventCostAmount cents={regCost} kind="registration" /></td>
        <td><EventCostAmount cents={ftdCost} kind="ftd" /></td>
        <td>{spendUsd == null ? "–" : formatMoney(spendUsd, "USD")}</td>
        <td>{formatProfit(totals.profit)}</td>
        <td>{totals.roi == null ? "n/a" : formatPercent(totals.roi)}</td>
      </tr>
    </tfoot>
  );
}

function TrendChart({ points }: { points: TrendPoint[] }) {
  if (points.length === 0) {
    return <p className="mt-4 text-sm text-[var(--velo-muted)]">No trend data for this period.</p>;
  }

  const maxClicks = Math.max(...points.map((p) => p.clicks), 1);
  const maxRevenue = Math.max(...points.map((p) => p.revenue_cents), 1);

  return (
    <div className="mt-4 space-y-6">
      <div>
        <div className="mb-2 text-sm font-medium">Clicks & conversions</div>
        <div className="flex h-40 items-end gap-1 border-b border-[var(--velo-border)] pb-2">
          {points.map((point) => (
            <div className="flex min-w-0 flex-1 flex-col items-center gap-1" key={point.date}>
              <div className="flex h-32 w-full items-end justify-center gap-0.5">
                <div
                  className="w-2 rounded-t bg-[var(--velo-accent)]"
                  style={{ height: `${(point.clicks / maxClicks) * 100}%` }}
                  title={`${point.clicks} clicks`}
                />
                <div
                  className="w-2 rounded-t bg-[var(--velo-muted)] opacity-40"
                  style={{ height: `${(point.leads / maxClicks) * 100}%` }}
                  title={`${point.leads} conversions`}
                />
              </div>
              <span className="truncate text-[10px] text-[var(--velo-muted)]">
                {point.date.slice(5)}
              </span>
            </div>
          ))}
        </div>
      </div>
      <div>
        <div className="mb-2 text-sm font-medium">Revenue</div>
        <div className="flex h-24 items-end gap-1 border-b border-[var(--velo-border)] pb-2">
          {points.map((point) => (
            <div className="flex min-w-0 flex-1 flex-col items-center gap-1" key={`rev-${point.date}`}>
              <div className="flex h-16 w-full items-end justify-center">
                <div
                  className="w-full max-w-4 rounded-t bg-[var(--velo-ink)]"
                  style={{ height: `${(point.revenue_cents / maxRevenue) * 100}%` }}
                  title={formatMoney(point.revenue_cents)}
                />
              </div>
              <span className="truncate text-[10px] text-[var(--velo-muted)]">
                {point.date.slice(5)}
              </span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
