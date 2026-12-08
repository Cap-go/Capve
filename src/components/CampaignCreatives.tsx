import { useEffect, useState } from "react";
import { api, formatMoney, formatPercent, type CreativeReport } from "../lib/api";

type Preset = "7d" | "14d" | "30d" | "all";

const PRESETS: Array<{ value: Preset; label: string }> = [
  { value: "7d", label: "Last 7 days" },
  { value: "14d", label: "Last 14 days" },
  { value: "30d", label: "Last 30 days" },
  { value: "all", label: "All time" },
];

const DAY_MS = 24 * 60 * 60 * 1000;

function startOfDay(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/** Same window as the campaign Performance tab: N local calendar days through now. */
function rangeFor(preset: Preset, now = new Date()): { from?: number; to?: number } {
  if (preset === "all") return {};
  const days = preset === "7d" ? 7 : preset === "30d" ? 30 : 14;
  return { from: startOfDay(now) - (days - 1) * DAY_MS, to: now.getTime() };
}

function formatSplit(
  cents: number,
  currency: string | null,
  byCurrency: Record<string, number> | null,
  shared: string | null,
): string {
  const parts = Object.entries(byCurrency ?? {}).filter(([, amount]) => amount !== 0);
  if (currency == null && parts.length > 1) {
    return parts
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([code, amount]) => formatMoney(amount, code))
      .join(" + ");
  }
  return formatMoney(cents, currency ?? shared ?? "USD");
}

function formatCost(row: CreativeReport["rows"][number], shared: string | null): string {
  return formatSplit(row.cost_cents, row.currency, row.cost_by_currency, shared);
}

function formatRevenue(row: CreativeReport["rows"][number], shared: string | null): string {
  return formatSplit(row.revenue_cents, row.revenue_currency, row.revenue_by_currency, shared);
}

function statusLabel(status: CreativeReport["rows"][number]["status"]): string {
  if (status === "active") return "On";
  if (status === "off") return "Off";
  if (status === "archived") return "Archived";
  return "—";
}

export function CampaignCreatives({ programId }: { programId: string }) {
  const [preset, setPreset] = useState<Preset>("14d");
  const [report, setReport] = useState<CreativeReport | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    setReport(null);
    setError("");
    api
      .creativeReport(programId, rangeFor(preset))
      .then((next) => {
        if (!cancelled) setReport(next);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : "Could not load creatives");
      });
    return () => {
      cancelled = true;
    };
  }, [programId, preset]);

  const ranked =
    report?.compared === "ftd_per_click"
      ? "Ranked by FTD / clicks."
      : report?.compared === "reg_per_click"
        ? "Ranked by registrations / clicks."
        : "";

  return (
    <div className="card min-w-0 p-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="font-semibold">Creatives A/B</h2>
          <p className="mt-1 text-sm text-[var(--velo-muted)]">
            One row per creative. Campaign creatives show their name and on/off status. A network
            creative id (Adcash, PropellerAds) still appears when the click has no <span className="mono">cr</span>.
            CR (reg) is registrations / clicks. CR (FTD) is FTDs / registrations.
            Bot clicks are left out of clicks and both rates.
          </p>
        </div>
        <label className="text-sm">
          <span className="sr-only">Date range</span>
          <select aria-label="Date range" className="input" value={preset} onChange={(e) => setPreset(e.target.value as Preset)}>
            {PRESETS.map((item) => (
              <option key={item.value} value={item.value}>
                {item.label}
              </option>
            ))}
          </select>
        </label>
      </div>
      {error && <p className="perf-note mt-4">{error}</p>}
      {report && (
        <p className="perf-note mt-4" role="status">
          {report.verdict.label}
          {ranked ? ` ${ranked}` : ""}
          {report.macro ? ` Network macro: ${report.param}=${report.macro}.` : ""}
          {report.param ? " Manual fallback: creative=A, creative=B or creative=C on each landing URL." : ""}
          {report.currency == null && report.rows.length > 0
            ? " Costs stay in each traffic source's currency and are not added together."
            : ""}
        </p>
      )}
      <div className="perf-table-wrap mt-4">
        <table className="table">
          <thead>
            <tr>
              <th>Creative</th>
              <th>Status</th>
              <th>Clicks</th>
              <th>Reg</th>
              <th>FTD</th>
              <th>CR (reg/clicks)</th>
              <th>CR (FTD/reg)</th>
              <th>Revenue</th>
              <th>Cost</th>
            </tr>
          </thead>
          <tbody>
            {report == null && !error && (
              <tr>
                <td colSpan={9} className="text-[var(--velo-muted)]">Loading creatives…</td>
              </tr>
            )}
            {report && report.rows.length === 0 && (
              <tr>
                <td colSpan={9} className="text-[var(--velo-muted)]">
                  {report.verdict.status === "no_token"
                    ? "Add a Creative parameter on the traffic source to start this breakdown."
                    : "No creatives in this period."}
                </td>
              </tr>
            )}
            {report?.rows.map((row) => (
              <tr key={row.creative ?? "__none"} className={row.leader ? "creative-leader" : undefined}>
                <td className="font-medium">
                  {row.label}
                  {row.name && row.creative && row.name !== row.creative && (
                    <span className="mono ml-2 text-xs text-[var(--velo-muted)]">{row.creative}</span>
                  )}
                  {row.leader && <span className="creative-badge">Leader</span>}
                </td>
                <td>{statusLabel(row.status)}</td>
                <td>{row.clicks}</td>
                <td>{row.registrations}</td>
                <td>{row.ftds}</td>
                <td>{formatPercent(row.reg_cr)}</td>
                <td>{formatPercent(row.ftd_cr)}</td>
                <td>{formatRevenue(row, report.currency)}</td>
                <td>{formatCost(row, report.currency)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
