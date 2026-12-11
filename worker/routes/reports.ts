import { Hono, type Context } from "hono";
import {
  EXPORT_MAX_ROWS,
  exportClickLogCsv,
  exportConversionsCsv,
  getCampaignTrendsWithCurrency,
  getGroupedReport,
  getReportQueryBudget,
  GROUP_DIMENSIONS,
  isGroupDimension,
  listCampaignReports,
} from "../db/reports";
import type { Env } from "../types";
import { formatMoneyTotalsPlain, singleCurrencyCode } from "../../shared/currency";
import { eventCostCents, formatEventCostAmount } from "../../shared/event-cost";
import { conversionTitle } from "../../shared/spend-fx";
import { csvEscape, toCsv, type EventMetrics } from "../lib/metrics";
import { creativeClickStats, listCreativeCatalog } from "../db/creatives";
import { buildCreativeReport, type CreativeStat } from "../lib/creative-report";
import { creativeToken } from "../lib/source-templates";
import { zonedReportFilters } from "../lib/report-range";
import { requireUser } from "../lib/access";
import { getProgram } from "../db/queries";
import { getSourceTokens } from "../db/sources";

const reports = new Hono<{ Bindings: Env }>();

/** Streams CSV pages so large exports never sit in memory as one string. */
function streamCsv(
  headers: string[],
  pages: AsyncGenerator<Array<Array<string | number>>>,
  filename: string,
): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(`${headers.join(",")}\n`));
    },
    async pull(controller) {
      try {
        const { value, done } = await pages.next();
        if (done) {
          controller.close();
          return;
        }
        const lines = value.map((row) => row.map((cell) => csvEscape(cell)).join(","));
        controller.enqueue(encoder.encode(`${lines.join("\n")}\n`));
      } catch (error) {
        controller.error(error);
      }
    },
    async cancel() {
      await pages.return(undefined);
    },
  });
  return new Response(stream, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "X-Export-Row-Limit": String(EXPORT_MAX_ROWS),
    },
  });
}

/** Event names present in report rows, for one CSV column per event. */
function eventNames(rows: Array<{ events: Record<string, number> }>): string[] {
  return [...new Set(rows.flatMap((row) => Object.keys(row.events)))].sort();
}

type CsvMetricsRow = {
  events: Record<string, number>;
  event_metrics: Record<string, EventMetrics>;
  revenue_by_currency: Record<string, number>;
};

const money = (cents: number | null | undefined) => (cents == null ? "" : (cents / 100).toFixed(2));

/** Per-event columns (count, revenue, CR, CPA) and, with several currencies, revenue per currency. */
function extraColumns(rows: CsvMetricsRow[]) {
  const events = eventNames(rows);
  const currencies = [...new Set(rows.flatMap((row) => Object.keys(row.revenue_by_currency)))].sort();
  const multiCurrency = currencies.length > 1;
  return {
    headers: [
      ...events.flatMap((event) => [event, `${event} Revenue`, `${event} CR %`, `${event} CPA`]),
      ...(multiCurrency ? currencies.map((currency) => `Revenue ${currency}`) : []),
    ],
    values: (row: CsvMetricsRow) => [
      ...events.flatMap((event) => {
        const metrics = row.event_metrics[event];
        return [
          metrics?.count ?? 0,
          money(metrics?.revenue_cents ?? 0),
          metrics?.cr ?? 0,
          money(metrics?.cpa_cents),
        ];
      }),
      ...(multiCurrency ? currencies.map((currency) => money(row.revenue_by_currency[currency] ?? 0)) : []),
    ],
  };
}

reports.get("/campaigns", async (c) => {
  const session = await requireUser(c);
  if (!session) return c.json({ error: "Unauthorized" }, 401);

  const filters = await zonedReportFilters(c.env.DB, session.account_id, (k) => c.req.query(k));

  const campaigns = await listCampaignReports(c.env.DB, session.account_id, {
    ...filters,
    query_budget: getReportQueryBudget(c.env),
    storage_env: c.env,
  });
  return c.json({ campaigns });
});

reports.get("/campaigns.csv", async (c) => {
  const session = await requireUser(c);
  if (!session) return c.json({ error: "Unauthorized" }, 401);

  const filters = await zonedReportFilters(c.env.DB, session.account_id, (k) => c.req.query(k));

  const campaigns = await listCampaignReports(c.env.DB, session.account_id, {
    ...filters,
    query_budget: getReportQueryBudget(c.env),
    storage_env: c.env,
  });
  const extra = extraColumns(campaigns);
  const rows = campaigns.map((row) => [
    row.name,
    row.campaign_key ?? row.slug,
    row.status,
    row.group_name ?? "",
    row.traffic_source_name ?? "",
    row.metrics.clicks,
    row.metrics.lp_clicks,
    row.metrics.lp_ctr,
    row.metrics.leads,
    row.metrics.cr,
    formatMoneyTotalsPlain(row.revenue_by_currency),
    formatMoneyTotalsPlain(row.cost_by_currency),
    singleCurrencyCode(row.cost_by_currency),
    row.spend_eur_cents == null ? "" : (row.spend_eur_cents / 100).toFixed(2),
    formatEventCostAmount(eventCostCents(row.spend_eur_cents, row.events.registration ?? 0)),
    formatEventCostAmount(eventCostCents(row.spend_eur_cents, row.events.ftd ?? 0)),
    row.spend_usd_cents == null ? "" : (row.spend_usd_cents / 100).toFixed(2),
    conversionTitle(row.spend_rates),
    row.impressions ?? "",
    formatMoneyTotalsPlain(row.profit_by_currency),
    row.profit_by_currency ? singleCurrencyCode(row.profit_by_currency) : "",
    row.metrics.roi ?? "",
    (row.metrics.epc_cents / 100).toFixed(2),
    (row.metrics.cpc_cents / 100).toFixed(2),
    ...extra.values(row),
  ]);

  const csv = toCsv(
    [
      "Campaign",
      "Key",
      "Status",
      "Group",
      "Source",
      "Clicks",
      "LP Clicks",
      "LP CTR %",
      "Conversions",
      "CR %",
      "Revenue",
      "Cost",
      "Cost currency",
      "Spend EUR",
      "Reg cost EUR",
      "FTD cost EUR",
      "Spend USD",
      "Spend conversion",
      "Impressions",
      "Profit",
      "Profit currency",
      "ROI %",
      "EPC",
      "CPC",
      ...extra.headers,
    ],
    rows,
  );

  return new Response(csv, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": 'attachment; filename="campaigns.csv"',
    },
  });
});

async function groupedReport(c: Context<{ Bindings: Env }>) {
  const session = await requireUser(c);
  if (!session) return { error: c.json({ error: "Unauthorized" }, 401) };

  const by = c.req.query("by")?.trim();
  if (!isGroupDimension(by)) {
    return {
      error: c.json({ error: `by must be one of: ${GROUP_DIMENSIONS.join(", ")}` }, 400),
    };
  }

  const filters = await zonedReportFilters(c.env.DB, session.account_id, (k) => c.req.query(k));
  const campaignId = c.req.query("campaign_id")?.trim() || undefined;
  const rows = await getGroupedReport(c.env.DB, session.account_id, by, {
    ...filters,
    campaign_id: campaignId,
    query_budget: getReportQueryBudget(c.env),
    storage_env: c.env,
  });
  return { by, rows };
}

/** Binom-style report grouped by one dimension (country, os, offer, sub1, date, …). */
reports.get("/grouped", async (c) => {
  const result = await groupedReport(c);
  if ("error" in result) return result.error;
  return c.json({ by: result.by, rows: result.rows });
});

reports.get("/grouped.csv", async (c) => {
  const result = await groupedReport(c);
  if ("error" in result) return result.error;
  const extra = extraColumns(result.rows);
  const csv = toCsv(
    [
      result.by,
      "Clicks",
      "Unique",
      "Bots",
      "LP Clicks",
      "Conversions",
      "CR %",
      "Revenue",
      "Cost",
      "Cost currency",
      "Profit",
      "Profit currency",
      "ROI %",
      "EPC",
      ...extra.headers,
    ],
    result.rows.map((row) => [
      row.label,
      row.metrics.clicks,
      row.unique_clicks,
      row.bot_clicks,
      row.metrics.lp_clicks,
      row.metrics.leads,
      row.metrics.cr,
      formatMoneyTotalsPlain(row.revenue_by_currency),
      formatMoneyTotalsPlain(row.cost_by_currency),
      singleCurrencyCode(row.cost_by_currency),
      formatMoneyTotalsPlain(row.profit_by_currency),
      row.profit_by_currency ? singleCurrencyCode(row.profit_by_currency) : "",
      row.metrics.roi ?? "",
      (row.metrics.epc_cents / 100).toFixed(2),
      ...extra.values(row),
    ]),
  );
  return new Response(csv, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="report-${result.by}.csv"`,
    },
  });
});

/** Per-creative clicks, registrations, FTDs, rates and a two-proportion z-test hint. */
reports.get("/creatives", async (c) => {
  const session = await requireUser(c);
  if (!session) return c.json({ error: "Unauthorized" }, 401);
  const campaignId = c.req.query("campaign_id")?.trim();
  if (!campaignId) return c.json({ error: "campaign_id is required" }, 400);
  const program = await getProgram(c.env.DB, campaignId, session.account_id);
  if (!program) return c.json({ error: "Not found" }, 404);

  const tokens = program.traffic_source_id
    ? await getSourceTokens(c.env.DB, program.traffic_source_id)
    : [];
  const token = creativeToken(tokens);
  const slot = token && isGroupDimension(token.slot) ? token.slot : null;
  const filters = await zonedReportFilters(c.env.DB, session.account_id, (k) => c.req.query(k));
  const [loaded, catalog] = await Promise.all([
    creativeClickStats(c.env.DB, campaignId, slot, {
      ...filters,
      query_budget: getReportQueryBudget(c.env),
      storage_env: c.env,
    }),
    listCreativeCatalog(c.env.DB, campaignId),
  ]);
  const byId = new Map(catalog.map((row) => [row.id, row]));
  const seen = new Set<string>();
  const stats: CreativeStat[] = loaded.rows.map((row) => {
    if (row.key) seen.add(row.key);
    const known = row.key ? byId.get(row.key) : undefined;
    const revenueCodes = Object.entries(row.revenue_by_currency).filter(([, cents]) => cents !== 0);
    return {
      key: row.key,
      clicks: Math.max(0, row.clicks - row.bot_clicks),
      bot_clicks: row.bot_clicks,
      registrations: row.registrations,
      ftds: row.ftds,
      cost_cents: row.cost_cents,
      cost_currency: loaded.currency,
      cost_by_currency: null,
      revenue_cents: revenueCodes.length === 1 ? revenueCodes[0][1] : 0,
      revenue_currency: revenueCodes.length === 1 ? revenueCodes[0][0] : null,
      revenue_by_currency: revenueCodes.length > 1 ? Object.fromEntries(revenueCodes) : null,
      name: known?.name ?? null,
      status: known?.status ?? null,
    };
  });
  for (const creative of catalog) {
    if (seen.has(creative.id)) continue;
    stats.push({
      key: creative.id,
      clicks: 0,
      bot_clicks: 0,
      registrations: 0,
      ftds: 0,
      cost_cents: 0,
      cost_currency: loaded.currency,
      cost_by_currency: null,
      revenue_cents: 0,
      revenue_currency: null,
      revenue_by_currency: null,
      name: creative.name,
      status: creative.status,
    });
  }
  const usableToken = slot ? token : undefined;
  if (!usableToken && stats.length === 0) {
    return c.json(buildCreativeReport({ campaignId, token: undefined, stats: [], currency: loaded.currency }));
  }
  return c.json(buildCreativeReport({ campaignId, token: usableToken, stats, currency: loaded.currency }));
});

reports.get("/campaigns/:id/trends", async (c) => {
  const session = await requireUser(c);
  if (!session) return c.json({ error: "Unauthorized" }, 401);

  const filters = await zonedReportFilters(c.env.DB, session.account_id, (k) => c.req.query(k), {
    onlyRange: true,
  });

  const result = await getCampaignTrendsWithCurrency(c.env.DB, c.req.param("id"), session.account_id, {
    ...filters,
    query_budget: getReportQueryBudget(c.env),
    storage_env: c.env,
  });
  return c.json(result);
});

reports.get("/clicks.csv", async (c) => {
  const session = await requireUser(c);
  if (!session) return c.json({ error: "Unauthorized" }, 401);

  const programId = c.req.query("program_id");
  if (!programId) return c.json({ error: "program_id required" }, 400);

  const filters = await zonedReportFilters(c.env.DB, session.account_id, (k) => c.req.query(k), {
    onlyRange: true,
  });

  return streamCsv(
    [
      "click_id",
      "time",
      "affiliate_code",
      "affiliate_name",
      "ip",
      "lander_id",
      "offer_id",
      "path_id",
      "converted",
    ],
    exportClickLogCsv(c.env.DB, programId, session.account_id, { ...filters, storage_env: c.env }),
    "clicklog.csv",
  );
});

reports.get("/conversions.csv", async (c) => {
  const session = await requireUser(c);
  if (!session) return c.json({ error: "Unauthorized" }, 401);

  const programId = c.req.query("program_id");
  if (!programId) return c.json({ error: "program_id required" }, 400);

  const filters = await zonedReportFilters(c.env.DB, session.account_id, (k) => c.req.query(k), {
    onlyRange: true,
  });

  return streamCsv(
    [
      "order_id",
      "click_id",
      "time",
      "amount",
      "currency",
      "payout",
      "payout_currency",
      "status",
      "status2",
      "event",
      "affiliate_code",
      "affiliate_name",
    ],
    exportConversionsCsv(c.env.DB, programId, session.account_id, filters),
    "conversions.csv",
  );
});

export { reports };
