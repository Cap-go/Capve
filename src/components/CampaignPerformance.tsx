import { useEffect, useMemo, useState } from "react";
import { DateRangePicker } from "./DateRangePicker";
import {
  api,
  getRequestAccount,
  formatMoney,
  formatMoneyTotals,
  formatProfit,
  formatPercent,
  type GroupedReportRow,
  type TrendPoint,
} from "../lib/api";
import { cacheGeneration, readCached, readCachedTrends, writeCached } from "../lib/cache";
import { smoothPath } from "../lib/smoothPath";
import { dimensionLabel, REPORT_DIMENSIONS } from "../lib/report-dimensions";
import { eventLabel, sortEvents } from "../lib/events";
import { useReportRowActions } from "./ReportRowActions";
import { moneyEntries } from "../../shared/currency";
import { conversionTitle, type SpendRateNote } from "../../shared/spend-fx";

type Preset = "7d" | "14d" | "30d" | "this_month" | "custom";
type SeriesKey = "clicks" | "leads" | "cost" | "revenue" | "registration" | "ftd";

const PRESETS: Array<{ value: Preset; label: string }> = [
  { value: "7d", label: "Last 7 days" },
  { value: "14d", label: "Last 14 days" },
  { value: "30d", label: "Last 30 days" },
  { value: "this_month", label: "This month" },
  { value: "custom", label: "Custom range" },
];

const SERIES: Array<{ id: string; label: string; left: SeriesKey; right: SeriesKey }> = [
  { id: "cost-leads", label: "Cost – Conversions", left: "cost", right: "leads" },
  { id: "clicks-leads", label: "Clicks – Conversions", left: "clicks", right: "leads" },
  { id: "revenue-cost", label: "Revenue – Cost", left: "revenue", right: "cost" },
  { id: "clicks-cost", label: "Clicks – Cost", left: "clicks", right: "cost" },
  { id: "cost-registration", label: "Cost – Registrations", left: "cost", right: "registration" },
];

const DIM_ORDER = [
  "country",
  "region",
  "city",
  "traffic_source",
  "path",
  "offer",
  "lander",
  "network",
  "affiliate",
  "device_type",
  "os",
  "browser",
  "language",
  "connection",
  "isp",
  "asn",
  "referrer_domain",
  "external_id",
  ...Array.from({ length: 10 }, (_, i) => `sub${i + 1}`),
];

const DAY_MS = 24 * 60 * 60 * 1000;
const LEFT_COLOR = "#e8872f";
const RIGHT_COLOR = "#3d7ec9";
const FTD_COLOR = "#2ecc71";

function startOfDay(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

function rangeFor(
  preset: Preset,
  custom: { from: string; to: string },
  now = new Date(),
): { from?: number; to?: number; fromQuery?: string; toQuery?: string } {
  if (preset === "custom") {
    return {
      from: custom.from ? new Date(`${custom.from}T00:00:00`).getTime() : undefined,
      to: custom.to ? new Date(`${custom.to}T23:59:59.999`).getTime() : undefined,
      fromQuery: custom.from || undefined,
      toQuery: custom.to || undefined,
    };
  }
  const todayStr = isoLocal(startOfDay(now));
  if (preset === "this_month") {
    const start = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
    return { from: start, to: now.getTime(), fromQuery: isoLocal(start), toQuery: todayStr };
  }
  const days = preset === "7d" ? 7 : preset === "30d" ? 30 : 14;
  // Calendar subtraction avoids shifting a whole day across DST transitions.
  const startDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (days - 1));
  const start = startDate.getTime();
  return { from: start, to: now.getTime(), fromQuery: isoLocal(start), toQuery: todayStr };
}

function formatDay(ms: number, withYear = false): string {
  return new Date(ms).toLocaleDateString(undefined, {
    day: "numeric",
    month: "short",
    year: withYear ? "numeric" : undefined,
  });
}

function rangeLabel(range: { from?: number; to?: number }): string {
  if (range.from == null || range.to == null) return "All time";
  return `${formatDay(range.from, true)} – ${formatDay(range.to, true)}`;
}

function isoLocal(ms: number): string {
  const date = new Date(ms);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

function blankPoint(date: string): TrendPoint {
  return {
    date,
    clicks: 0,
    lp_clicks: 0,
    leads: 0,
    revenue_cents: 0,
    cost_cents: 0,
    events: {},
    spend_eur_cents: null,
    spend_usd_cents: null,
    spend_native: null,
    spend_rates: [],
  };
}

/** One point per calendar day in the range, so quiet days still draw on the axis. */
function withZeros(points: TrendPoint[], range: { from?: number; to?: number }): TrendPoint[] {
  if (range.from == null || range.to == null) {
    return [...points].sort((a, b) => a.date.localeCompare(b.date));
  }
  const end = startOfDay(new Date(range.to));
  const start = startOfDay(new Date(range.from));
  if (end - start > 120 * DAY_MS) {
    return [...points].sort((a, b) => a.date.localeCompare(b.date));
  }
  const byDate = new Map(points.map((point) => [point.date, point]));
  const out: TrendPoint[] = [];
  for (let cursor = start; cursor <= end; cursor += DAY_MS) {
    const date = isoLocal(cursor);
    out.push(byDate.get(date) ?? blankPoint(date));
    byDate.delete(date);
  }
  for (const extra of byDate.values()) out.push(extra);
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

function seriesValue(point: TrendPoint, key: SeriesKey): number {
  if (key === "clicks") return point.clicks;
  if (key === "leads") return point.leads;
  if (key === "cost") return point.cost_cents;
  if (key === "revenue") return point.revenue_cents;
  if (key === "registration") return point.events["registration"] ?? 0;
  if (key === "ftd") return point.events["ftd"] ?? 0;
  return 0;
}

function isMoney(key: SeriesKey): boolean {
  return key === "cost" || key === "revenue";
}

function seriesName(key: SeriesKey): string {
  if (key === "clicks") return "Clicks";
  if (key === "leads") return "Conversions";
  if (key === "cost") return "Cost";
  if (key === "revenue") return "Revenue";
  if (key === "registration") return "Registrations";
  if (key === "ftd") return "FTD";
  return "";
}

function axisLabel(value: number, money: boolean, currency: string): string {
  if (money) return formatMoney(value, currency);
  if (value >= 10000) return `${Math.round(value / 1000)}k`;
  if (value >= 1000) return `${(value / 1000).toFixed(1)}k`;
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

function DualAxisChart({
  points,
  leftKey,
  rightKey,
  currencyFor,
}: {
  points: TrendPoint[];
  leftKey: SeriesKey;
  rightKey: SeriesKey;
  currencyFor: (key: SeriesKey) => string;
}) {
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);

  const hasTraffic = points.some(
    (point) => point.clicks > 0 || point.leads > 0 || point.revenue_cents > 0 || point.cost_cents > 0,
  );
  if (!hasTraffic) {
    return <p className="perf-empty">No traffic in this period.</p>;
  }

  const width = 760;
  const height = 280;
  const pad = { l: 58, r: 58, t: 16, b: 32 };
  const plotW = width - pad.l - pad.r;
  const plotH = height - pad.t - pad.b;
  const leftValues = points.map((point) => seriesValue(point, leftKey));
  const rightValues = points.map((point) => seriesValue(point, rightKey));
  const ftdValues = points.map((point) => seriesValue(point, "ftd"));
  const leftMax = Math.max(...leftValues, 0);
  const rightMax = Math.max(...rightValues, 0);
  const ftdMax = Math.max(...ftdValues, 0);
  const leftScale = leftMax === 0 ? 1 : leftMax * 1.08;
  
  // FTD gets its own scale when right series is money (cost/revenue); shares scale for counts (leads/registration)
  const rightIsMoney = isMoney(rightKey);
  const rightScale = rightIsMoney 
    ? (rightMax === 0 ? 1 : rightMax * 1.08)
    : (Math.max(rightMax, ftdMax) === 0 ? 1 : Math.max(rightMax, ftdMax) * 1.08);
  const ftdScale = rightIsMoney 
    ? (ftdMax === 0 ? 1 : ftdMax * 1.08)
    : rightScale;
  
  const xAt = (index: number) =>
    points.length === 1 ? pad.l + plotW / 2 : pad.l + (index / (points.length - 1)) * plotW;
  const yAt = (value: number, scale: number) => pad.t + plotH - (value / scale) * plotH;
  const leftPts = leftValues.map((value, index) => [xAt(index), yAt(value, leftScale)] as [number, number]);
  const rightPts = rightValues.map((value, index) => [xAt(index), yAt(value, rightScale)] as [number, number]);
  const ftdPts = ftdValues.map((value, index) => [xAt(index), yAt(value, ftdScale)] as [number, number]);
  const ticks = [0, 0.25, 0.5, 0.75, 1];
  const labelEvery = Math.max(1, Math.ceil(points.length / 8));

  return (
    <svg
      className="perf-chart"
      viewBox={`0 0 ${width} ${height}`}
      role="img"
      aria-label={`${seriesName(leftKey)}, ${seriesName(rightKey)}, and FTD by day`}
    >
      {ticks.map((tick) => {
        const y = pad.t + plotH - tick * plotH;
        return (
          <g key={tick}>
            <line x1={pad.l} x2={width - pad.r} y1={y} y2={y} stroke="#ecece8" />
            <text x={pad.l - 8} y={y + 4} textAnchor="end" fill={LEFT_COLOR} fontSize="11">
              {axisLabel(tick * leftScale, isMoney(leftKey), currencyFor(leftKey))}
            </text>
            <text x={width - pad.r + 8} y={y + 4} textAnchor="start" fill={rightIsMoney ? FTD_COLOR : RIGHT_COLOR} fontSize="11">
              {axisLabel(tick * (rightIsMoney ? ftdScale : rightScale), rightIsMoney ? false : isMoney(rightKey), currencyFor(rightKey))}
            </text>
          </g>
        );
      })}
      {points.map((point, index) =>
        index % labelEvery === 0 || index === points.length - 1 ? (
          <g key={point.date}>
            <line
              x1={xAt(index)}
              x2={xAt(index)}
              y1={pad.t}
              y2={pad.t + plotH}
              stroke="#f3f3f0"
            />
            <text x={xAt(index)} y={height - 8} textAnchor="middle" fill="#8a8a87" fontSize="11">
              {formatDay(new Date(`${point.date}T00:00:00`).getTime())}
            </text>
          </g>
        ) : null,
      )}
      <path d={smoothPath(leftPts)} fill="none" stroke={LEFT_COLOR} strokeWidth="2.5" strokeLinejoin="round" />
      <path d={smoothPath(rightPts)} fill="none" stroke={RIGHT_COLOR} strokeWidth="2.5" strokeLinejoin="round" />
      <path d={smoothPath(ftdPts)} fill="none" stroke={FTD_COLOR} strokeWidth="2.5" strokeLinejoin="round" />
      {points.map((point, index) => (
        <g key={`pt-${point.date}`}>
          <circle
            cx={leftPts[index][0]}
            cy={leftPts[index][1]}
            r={hoveredIndex === index ? "5" : "3"}
            fill={LEFT_COLOR}
            style={{ cursor: "pointer" }}
            onMouseEnter={() => setHoveredIndex(index)}
            onMouseLeave={() => setHoveredIndex(null)}
          />
          <circle
            cx={rightPts[index][0]}
            cy={rightPts[index][1]}
            r={hoveredIndex === index ? "5" : "3"}
            fill={RIGHT_COLOR}
            style={{ cursor: "pointer" }}
            onMouseEnter={() => setHoveredIndex(index)}
            onMouseLeave={() => setHoveredIndex(null)}
          />
          <circle
            cx={ftdPts[index][0]}
            cy={ftdPts[index][1]}
            r={hoveredIndex === index ? "5" : "3"}
            fill={FTD_COLOR}
            style={{ cursor: "pointer" }}
            onMouseEnter={() => setHoveredIndex(index)}
            onMouseLeave={() => setHoveredIndex(null)}
          />
        </g>
      ))}
      {hoveredIndex !== null && (() => {
        const point = points[hoveredIndex];
        const left = seriesValue(point, leftKey);
        const right = seriesValue(point, rightKey);
        const ftd = seriesValue(point, "ftd");
        const dateStr = formatDay(new Date(`${point.date}T00:00:00`).getTime(), true);
        const leftLabel = `${seriesName(leftKey)}: ${isMoney(leftKey) ? formatMoney(left, currencyFor(leftKey)) : left}`;
        const rightLabel = `${seriesName(rightKey)}: ${isMoney(rightKey) ? formatMoney(right, currencyFor(rightKey)) : right}`;
        const ftdLabel = `FTD: ${ftd}`;
        
        const tooltipLines = [dateStr, leftLabel, rightLabel, ftdLabel];
        const lineHeight = 18;
        const padding = 10;
        const tooltipWidth = Math.max(
          dateStr.length * 7,
          leftLabel.length * 6.5,
          rightLabel.length * 6.5,
          ftdLabel.length * 6.5,
        ) + padding * 2;
        const tooltipHeight = tooltipLines.length * lineHeight + padding * 2;
        
        const dataPointY = Math.min(leftPts[hoveredIndex][1], rightPts[hoveredIndex][1], ftdPts[hoveredIndex][1]);
        const dataPointX = leftPts[hoveredIndex][0];
        
        let tooltipX = dataPointX + 12;
        let tooltipY = dataPointY - 10;
        
        if (tooltipX + tooltipWidth > width - pad.r) {
          tooltipX = dataPointX - tooltipWidth - 12;
        }
        
        if (tooltipX < pad.l) {
          tooltipX = pad.l;
        }
        
        if (tooltipY - tooltipHeight < pad.t) {
          tooltipY = Math.max(leftPts[hoveredIndex][1], rightPts[hoveredIndex][1], ftdPts[hoveredIndex][1]) + 18;
        }
        
        if (tooltipY > height - pad.b) {
          tooltipY = height - pad.b;
        }
        
        return (
          <g>
            <rect
              x={tooltipX}
              y={tooltipY - tooltipHeight}
              width={tooltipWidth}
              height={tooltipHeight}
              fill="white"
              stroke="#d4d4d1"
              strokeWidth="1"
              rx="4"
              style={{ filter: "drop-shadow(0 2px 8px rgba(0,0,0,0.1))" }}
            />
            <text
              x={tooltipX + padding}
              y={tooltipY - tooltipHeight + padding + 14}
              fontSize="12"
              fontWeight="600"
              fill="#1a1a19"
            >
              {dateStr}
            </text>
            <text
              x={tooltipX + padding}
              y={tooltipY - tooltipHeight + padding + 14 + lineHeight}
              fontSize="11"
              fill={LEFT_COLOR}
            >
              {leftLabel}
            </text>
            <text
              x={tooltipX + padding}
              y={tooltipY - tooltipHeight + padding + 14 + lineHeight * 2}
              fontSize="11"
              fill={RIGHT_COLOR}
            >
              {rightLabel}
            </text>
            <text
              x={tooltipX + padding}
              y={tooltipY - tooltipHeight + padding + 14 + lineHeight * 3}
              fontSize="11"
              fill={FTD_COLOR}
            >
              {ftdLabel}
            </text>
          </g>
        );
      })()}
    </svg>
  );
}

export function CampaignPerformance({
  programId,
  currency,
  canWrite,
}: {
  programId: string;
  currency: string;
  canWrite: boolean;
}) {
  const [preset, setPreset] = useState<Preset>("14d");
  const [customFrom, setCustomFrom] = useState("");
  const [customTo, setCustomTo] = useState("");
  const [rangeOpen, setRangeOpen] = useState(false);
  const [seriesId, setSeriesId] = useState(SERIES[0].id);
  const [dimension, setDimension] = useState("country");
  const [points, setPoints] = useState<TrendPoint[] | null>(null);
  const [costCurrency, setCostCurrency] = useState(currency);
  const [revenueCurrency, setRevenueCurrency] = useState(currency);
  const [rows, setRows] = useState<GroupedReportRow[]>([]);
  const [error, setError] = useState("");
  const [version, setVersion] = useState(0);

  const range = useMemo(
    () => rangeFor(preset, { from: customFrom, to: customTo }),
    [preset, customFrom, customTo],
  );
  const apiFrom = range.fromQuery ?? range.from;
  const apiTo = range.toQuery ?? range.to;
  const series = SERIES.find((item) => item.id === seriesId) ?? SERIES[0];
  const dims = DIM_ORDER.map((value) => REPORT_DIMENSIONS.find((dim) => dim.value === value)).filter(
    (dim): dim is (typeof REPORT_DIMENSIONS)[number] => dim != null,
  );

  useEffect(() => {
    let cancelled = false;
    const accountId = getRequestAccount();
    const cacheKey = `/api/reports/campaigns/${programId}/trends?from=${apiFrom ?? ""}&to=${apiTo ?? ""}`;
    const cached = readCachedTrends<TrendPoint>(accountId, cacheKey);
    if (cached) {
      setPoints(cached.data.trends);
      setCostCurrency(cached.data.cost_currency || currency);
      setRevenueCurrency(cached.data.revenue_currency);
      if (cached.fresh) return;
    } else {
      setPoints(null);
    }
    const gen = cacheGeneration(accountId);
    api
      .campaignTrends(programId, { from: apiFrom, to: apiTo })
      .then((payload) => {
        if (!cancelled) {
          writeCached(accountId, cacheKey, payload, Date.now(), gen);
          setPoints(payload.trends);
          setCostCurrency(payload.cost_currency || currency);
          setRevenueCurrency(payload.revenue_currency || currency);
        }
      })
      .catch((err) => {
        if (!cancelled && !cached) {
          setPoints([]);
          setError(err instanceof Error ? err.message : "Failed to load the chart");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [programId, apiFrom, apiTo]);

  useEffect(() => {
    let cancelled = false;
    const accountId = getRequestAccount();
    const cacheKey = `/api/reports/grouped?by=${dimension}&campaign_id=${programId}&from=${apiFrom ?? ""}&to=${apiTo ?? ""}`;
    const cached = version === 0 ? readCached<{ by: string; rows: GroupedReportRow[] }>(accountId, cacheKey) : null;
    if (cached) {
      setRows(cached.data.rows);
      if (cached.fresh) return;
    }
    const gen = cacheGeneration(accountId);
    api
      .groupedReport(dimension, { campaign_id: programId, from: apiFrom, to: apiTo, fresh: version > 0 })
      .then((payload) => {
        if (!cancelled) {
          writeCached(accountId, cacheKey, payload, Date.now(), gen);
          setRows(payload.rows);
        }
      })
      .catch(() => {
        if (!cancelled && !cached) setRows([]);
      });
    return () => {
      cancelled = true;
    };
  }, [programId, dimension, apiFrom, apiTo, version]);

  const effectiveCurrency = revenueCurrency;

  const actions = useReportRowActions({
    campaignId: programId,
    groupBy: dimension,
    from: apiFrom,
    to: apiTo,
    onChanged: () => setVersion((value) => value + 1),
    onError: setError,
  });

  const totals = useMemo(() => {
    const list = points ?? [];
    const clicks = list.reduce((sum, point) => sum + point.clicks, 0);
    const leads = list.reduce((sum, point) => sum + point.leads, 0);
    const revenue = list.reduce((sum, point) => sum + point.revenue_cents, 0);
    const revenueBy: Record<string, number> = {};
    for (const point of list) {
      const source = point.revenue_by_currency ?? (point.revenue_cents ? { [effectiveCurrency]: point.revenue_cents } : {});
      for (const [code, cents] of Object.entries(source)) revenueBy[code] = (revenueBy[code] ?? 0) + cents;
    }
    const revenueCodes = moneyEntries(revenueBy).map(([code]) => code);
    const clickCost = list.reduce((sum, point) => sum + (point.click_cost_cents ?? point.cost_cents), 0);
    const imported = list.filter((point) => point.imported_spend_cents != null);
    const spendEur = imported.length === 0 || imported.some((point) => point.spend_eur_cents == null)
      ? null
      : imported.reduce((sum, point) => sum + (point.spend_eur_cents ?? 0), 0);
    const spendUsd = imported.length === 0 || imported.some((point) => point.spend_usd_cents == null)
      ? null
      : imported.reduce((sum, point) => sum + (point.spend_usd_cents ?? 0), 0);
    const eurNotes: SpendRateNote[] = imported.filter((point) => point.spend_native && point.spend_native !== "EUR").flatMap((point) => point.spend_rates ?? []);
    const usdNotes: SpendRateNote[] = imported.filter((point) => point.spend_native && point.spend_native !== "USD").flatMap((point) => point.spend_rates ?? []);
    // Each point's cost_cents is already that day's accounting cost.
    const accounting = list.reduce((sum, point) => sum + point.cost_cents, 0);
    const profitBy: Record<string, number> = {};
    const sawProfit = list.some((point) => point.profit_by_currency != null);
    if (sawProfit) {
      for (const point of list) {
        for (const [code, cents] of Object.entries(point.profit_by_currency ?? {})) {
          profitBy[code] = (profitBy[code] ?? 0) + cents;
        }
      }
    }
    const profitCodes = moneyEntries(profitBy);
    const singleRevenue = revenueCodes.length === 1 ? revenueCodes[0] : revenueCodes.length === 0 ? effectiveCurrency : null;
    const sameCurrency = singleRevenue != null && singleRevenue === costCurrency;
    const legacyProfit = sameCurrency ? (revenueCodes.length === 1 ? revenueBy[revenueCodes[0]!] ?? 0 : revenue) - accounting : null;
    const oneProfit = profitCodes.length === 1 ? profitCodes[0]![1] : profitCodes.length === 0 ? 0 : null;
    const profit = sawProfit ? oneProfit : legacyProfit;
    return {
      clicks,
      leads,
      revenue,
      revenueBy,
      clickCost,
      spendEur,
      spendUsd,
      eurTitle: conversionTitle(eurNotes),
      usdTitle: conversionTitle(usdNotes),
      hasImport: imported.length > 0,
      accounting,
      profit,
      profitBy: sawProfit ? profitBy : null,
      cr: clicks > 0 ? (leads / clicks) * 100 : 0,
      epc: clicks > 0 ? revenue / clicks : 0,
      roi: profit != null && accounting > 0 && (sawProfit ? profitCodes.length <= 1 : sameCurrency)
        ? Math.round((profit / accounting) * 10000) / 100
        : null,
    };
  }, [points, costCurrency, effectiveCurrency]);

  const events = sortEvents([...new Set(rows.flatMap((row) => Object.keys(row.events)))]);
  const showActions = canWrite && actions.hasActions;
  const needsCost = points != null && points.length > 0 && totals.accounting === 0 && (totals.clicks > 0 || totals.leads > 0);

  return (
    <div className="perf">
      {needsCost && (
        <p className="perf-note" role="status">
          ROI is n/a until this campaign has a cost. Set it on the Budget tab, or send cost on the click.
        </p>
      )}
      {totals.hasImport && (
        <p className="perf-note" role="status">
          Profit and ROI use imported API spend on days that have an import, and click cost on the other days. Cost is still the per-click sum.
        </p>
      )}
      {points != null && moneyEntries(totals.revenueBy).length > 1 && (
        <p className="perf-note" role="status">
          Revenue is in more than one currency. Those amounts are not added together.
        </p>
      )}
      {points != null && costCurrency !== effectiveCurrency && moneyEntries(totals.revenueBy).length <= 1 && (
        <p className="perf-note" role="status">
          Profit is in {costCurrency}. Revenue in {effectiveCurrency} is converted at each day's ECB euro/dollar rate, then the cost is subtracted.
        </p>
      )}
      {error && <p className="perf-note">{error}</p>}
      <div className="perf-layout">
        <div className="perf-main">
          <div className="perf-toolbar">
            <div className="perf-filter">
              <label>
                Group by
                <select aria-label="Breakdown" value={dimension} onChange={(e) => setDimension(e.target.value)}>
                  {dims.map((dim) => (
                    <option key={dim.value} value={dim.value}>
                      {dimensionLabel(dim.value)}
                    </option>
                  ))}
                </select>
              </label>
              <select className="perf-series" aria-label="Chart series" value={series.id} onChange={(e) => setSeriesId(e.target.value)}>
                {SERIES.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.label}
                  </option>
                ))}
              </select>
              <span className="perf-legend">
                <i style={{ background: LEFT_COLOR }} />
                {seriesName(series.left)}
                <i style={{ background: RIGHT_COLOR }} />
                {seriesName(series.right)}
                <i style={{ background: FTD_COLOR }} />
                FTD
              </span>
            </div>
            <div className="perf-range">
              <svg viewBox="0 0 16 16" aria-hidden="true" width="15" height="15">
                <rect x="2" y="3" width="12" height="11" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
                <path d="M2 6.5h12M5 2v2.5M11 2v2.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
              </svg>
              {range.from != null && range.to != null && <span>{rangeLabel(range)}</span>}
              <select
                aria-label="Date range"
                value={preset}
                onChange={(e) => {
                  const next = e.target.value as Preset;
                  if (next === "custom") {
                    setRangeOpen(true);
                    return;
                  }
                  setPreset(next);
                }}
              >
                {PRESETS.map((item) => (
                  <option key={item.value} value={item.value}>
                    {item.label}
                  </option>
                ))}
              </select>
              {preset === "custom" && (
                <button className="range-edit" type="button" onClick={() => setRangeOpen(true)}>
                  Edit
                </button>
              )}
            </div>
          </div>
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
          <div className="perf-kpis">
            <Kpi label="Clicks" value={points ? String(totals.clicks) : "…"} />
            <Kpi label="CR" value={points ? formatPercent(totals.cr) : "…"} />
            <Kpi label="Conversions" value={points ? String(totals.leads) : "…"} />
            <Kpi label="EPC" value={points ? formatMoney(totals.epc, effectiveCurrency) : "…"} />
            <Kpi label="Revenue" value={points ? formatMoneyTotals(totals.revenueBy, effectiveCurrency) : "…"} />
            <Kpi label="Cost" value={points ? formatMoney(totals.clickCost, costCurrency) : "…"} />
            <Kpi label="Spend € (EUR)" value={points ? (totals.spendEur == null ? "–" : formatMoney(totals.spendEur, "EUR")) : "…"} title={totals.eurTitle} />
            <Kpi label="Spend $ (USD)" value={points ? (totals.spendUsd == null ? "–" : formatMoney(totals.spendUsd, "USD")) : "…"} title={totals.usdTitle} />
            <Kpi label="Profit" value={points ? (totals.profitBy ? formatMoneyTotals(totals.profitBy, costCurrency) : totals.profit == null ? "n/a" : formatMoney(totals.profit, costCurrency)) : "…"} />
            <Kpi label="ROI" value={points ? (totals.roi == null ? "n/a" : formatPercent(totals.roi)) : "…"} />
          </div>
          {points == null ? (
            <p className="perf-empty">Loading chart…</p>
          ) : (
            <DualAxisChart
              points={withZeros(points, range)}
              leftKey={series.left}
              rightKey={series.right}
              currencyFor={(key) => (key === "cost" ? costCurrency : effectiveCurrency)}
            />
          )}
          <div className="perf-table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>{dimensionLabel(dimension)}</th>
                  <th>Clicks</th>
                  <th>Conversions</th>
                  {events.map((name) => (
                    <th key={name}>{eventLabel(name)}</th>
                  ))}
                  <th>CR</th>
                  <th>Revenue</th>
                  <th>Cost</th>
                  <th>Profit</th>
                  <th>ROI</th>
                  {showActions && <th>Actions</th>}
                </tr>
              </thead>
              <tbody>
                {rows.length === 0 && (
                  <tr>
                    <td colSpan={8 + events.length + (showActions ? 1 : 0)} className="text-[var(--velo-muted)]">
                      No data for this period.
                    </td>
                  </tr>
                )}
                {rows.map((row) => (
                  <tr key={row.key ?? "__none"}>
                    <td className="font-medium">
                      {row.label}
                      {row.key != null && dimension === "path" && actions.pathEnabled(row.key) === false && (
                        <span className="ml-2 text-xs font-normal text-[var(--velo-muted)]">paused</span>
                      )}
                    </td>
                    <td>{row.metrics.clicks}</td>
                    <td>{row.metrics.leads}</td>
                    {events.map((name) => (
                      <td key={name}>{row.events[name] ?? 0}</td>
                    ))}
                    <td>{formatPercent(row.metrics.cr)}</td>
                    <td>{formatMoneyTotals(row.revenue_by_currency, row.currency)}</td>
                    <td>{formatMoneyTotals(row.cost_by_currency, row.cost_currency ?? costCurrency)}</td>
                    <td>{formatProfit(row.profit_by_currency, row.cost_currency ?? costCurrency)}</td>
                    <td>{row.metrics.roi == null ? "n/a" : formatPercent(row.metrics.roi)}</td>
                    {showActions && <td className="whitespace-nowrap">{actions.render(row)}</td>}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  );
}

function Kpi({ label, value, title }: { label: string; value: string; title?: string }) {
  return (
    <div className="perf-kpi">
      <span>{label}</span>
      <strong className={title ? "underline decoration-dotted underline-offset-2" : undefined} title={title || undefined}>
        {value}
      </strong>
    </div>
  );
}
