import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { formatMoneyTotals, formatPercent, formatProfit } from "../lib/api";
import { automationApi, type DrilldownNode } from "../lib/api-automation";
import { eventLabel, sortEvents } from "../lib/events";
import { ErrorBox } from "./ui";
import { REPORT_DIMENSIONS, dimensionLabel, groupOptions } from "../lib/report-dimensions";
import { DrilldownRequestTracker } from "../lib/drilldown-load";

const MAX_LEVELS = 4;

function collectEvents(rows: DrilldownNode[], into = new Set<string>()): Set<string> {
  for (const row of rows) {
    Object.keys(row.events).forEach((event) => into.add(event));
    collectEvents(row.children, into);
  }
  return into;
}

/** Multi-level report (campaign → sub1 → country → offer) with expandable rows. */
export function DrilldownPanel({
  campaignId,
  from,
  to,
  defer = false,
}: {
  campaignId?: string;
  from?: number | string;
  to?: number | string;
  defer?: boolean;
}) {
  const [customLevels, setCustomLevels] = useState<string[] | null>(null);
  const levels = useMemo(
    () => customLevels ?? (campaignId ? ["sub1", "country"] : ["campaign", "sub1", "country"]),
    [customLevels, campaignId],
  );
  const [rows, setRows] = useState<DrilldownNode[]>([]);
  const [timezone, setTimezone] = useState("");
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const tracker = useRef<DrilldownRequestTracker | null>(null);
  if (!tracker.current) tracker.current = new DrilldownRequestTracker();
  const events = useMemo(() => sortEvents([...collectEvents(rows)]), [rows]);
  const queryKey = `${levels.join(",")}|${campaignId ?? ""}|${from ?? ""}|${to ?? ""}`;
  // Only defer when we have not already loaded or started this exact query key.
  const waitingForParent = tracker.current.shouldDefer(queryKey, defer);

  useEffect(() => {
    const t = tracker.current!;
    const action = t.plan(queryKey, waitingForParent);
    if (action === "defer") {
      setLoading(true);
      return;
    }
    if (action === "reuse") {
      setLoading(false);
      setError("");
      return;
    }
    let cancelled = false;
    const requestId = t.start(queryKey);
    setLoading(true);
    setError("");
    const load = async () => {
      try {
        return await automationApi.drilldown({ by: levels, campaign_id: campaignId, from, to });
      } catch (err) {
        if (cancelled) throw err;
        if (err instanceof Error && err.message === "Request failed") {
          await new Promise((r) => window.setTimeout(r, 1500));
          if (!cancelled) {
            return await automationApi.drilldown({ by: levels, campaign_id: campaignId, from, to });
          }
        }
        throw err;
      }
    };
    load()
      .then((data) => {
        if (cancelled) return;
        t.complete(requestId, queryKey);
        setRows(data.rows);
        setTimezone(data.timezone);
        setExpanded(new Set());
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : "Failed to load drilldown");
      })
      .finally(() => {
        t.finish(requestId);
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
      t.cancel(requestId);
    };
  }, [queryKey, waitingForParent]);

  function setLevel(index: number, value: string) {
    setCustomLevels((prev) => {
      const base = prev ?? levels;
      const next = base.slice(0, index);
      if (value) next.push(value, ...base.slice(index + 1).filter((v) => v !== value));
      return next.length ? next : base;
    });
  }

  function toggle(path: Array<string | null>) {
    const id = JSON.stringify(path);
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function renderRows(nodes: DrilldownNode[], depth: number): ReactNode[] {
    return nodes.flatMap((node) => {
      const id = JSON.stringify(node.path);
      const open = expanded.has(id);
      const canExpand = node.children.length > 0;
      const row = (
        <tr key={id}>
          <td>
            <button
              className="flex items-center gap-2 text-left"
              disabled={!canExpand}
              onClick={() => toggle(node.path)}
              style={{ paddingLeft: depth * 20 }}
              type="button"
            >
              <span className="mono w-3 text-[var(--velo-muted)]">
                {canExpand ? (open ? "−" : "+") : ""}
              </span>
              <span className="font-medium">{node.label}</span>
            </button>
          </td>
          <td>{node.metrics.clicks}</td>
          <td>{node.metrics.leads}</td>
          {events.map((name) => (
            <td key={name}>{node.events[name] ?? 0}</td>
          ))}
          <td>{formatPercent(node.metrics.cr)}</td>
          <td>{formatMoneyTotals(node.revenue_by_currency, node.currency)}</td>
          <td>{formatMoneyTotals(node.cost_by_currency, node.cost_currency ?? node.currency)}</td>
          <td>{formatProfit(node.profit_by_currency, node.cost_currency ?? node.currency)}</td>
          <td>{node.metrics.roi == null ? "n/a" : formatPercent(node.metrics.roi)}</td>
        </tr>
      );
      return open ? [row, ...renderRows(node.children, depth + 1)] : [row];
    });
  }


  return (
    <div className="card p-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h3 className="font-semibold">Drilldown</h3>
          <p className="mt-1 text-sm text-[var(--velo-muted)]">
            Expand rows level by level{timezone ? ` · dates in ${timezone}` : ""}.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {Array.from({ length: Math.min(levels.length + 1, MAX_LEVELS) }, (_, index) => (
            <label className="block text-sm" key={index}>
              <span className="mb-1 block font-medium">Level {index + 1}</span>
              <select
                className="input"
                value={levels[index] ?? ""}
                onChange={(e) => setLevel(index, e.target.value)}
              >
                {index > 0 && <option value="">—</option>}
                {groupOptions(
                  REPORT_DIMENSIONS.filter((o) => o.value === levels[index] || !levels.includes(o.value)),
                ).map(([group, items]) => (
                  <optgroup key={group} label={group}>
                    {items.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </select>
            </label>
          ))}
        </div>
      </div>
      <ErrorBox message={error} />
      <div className="mt-4 overflow-x-auto">
        <table className="table">
          <thead>
            <tr>
              <th>{levels.map(dimensionLabel).join(" › ")}</th>
              <th>Clicks</th>
              <th>Conv.</th>
              {events.map((name) => (
                <th key={name}>{eventLabel(name)}</th>
              ))}
              <th>CR</th>
              <th>Revenue</th>
              <th>Cost</th>
              <th>Profit</th>
              <th>ROI</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && (
              <tr>
                <td className="text-[var(--velo-muted)]" colSpan={8 + events.length}>
                  {loading ? "Loading…" : "No data for this period."}
                </td>
              </tr>
            )}
            {renderRows(rows, 0)}
          </tbody>
        </table>
      </div>
    </div>
  );
}
