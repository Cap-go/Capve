import { Hono } from "hono";
import {
  createAffiliateNetwork,
  createTrafficSource,
  entityBelongsTo,
} from "../db/entities";
import { createPostback } from "../db/postbacks";
import { getProgram } from "../db/queries";
import { getAccountTimezone } from "../db/settings";
import { getCampaignTrackingDomain } from "../db/tracking-domains";
import {
  COST_FILTER_DIMS,
  applyCostUpdate,
  getSourceSettingsRow,
  getSourceTokens,
  isCostFilterDim,
  listCostUpdates,
  publicSettings,
  recordSyncResult,
  upsertSourceSettings,
  type CostFilter,
  type SourceSettingsRow,
} from "../db/sources";
import { listBrands } from "../db/brands";
import { ensurePostbackKey } from "../db/postback-key";
import { COST_PROVIDERS, publicCostProviders } from "../cron/cost-providers";
import { syncSourceCost } from "../cron/cost-sync";
import { requireUser, requireWrite } from "../lib/access";
import {
  accountPostbackUrl,
  buildBrandConnection,
  buildSourceConnection,
  warningsForSource,
  type ApiConnectionsSummary,
  brandPostbackSince,
  BRAND_LAST_POSTBACK_SQL,
} from "../lib/api-connections";
import { sealSecret } from "../lib/secret-box";
import {
  NETWORK_TEMPLATES,
  SOURCE_TEMPLATES,
  findNetworkTemplate,
  findSourceTemplate,
  networkPostbackUrls,
  parseTokens,
  propellerTokenConflict,
  publicSourceTemplate,
  sourceTemplatePostbacks,
  tokenLabels,
  trackingUrlWithMacros,
} from "../lib/source-templates";
import { isValidCalendarDate, parseRangeBoundary } from "../lib/timezone";
import { buildCampaignUrl } from "../lib/urls";
import type { Env } from "../types";
import { normalizeCurrency, providerSpendCurrency } from "../../shared/currency";

type AppEnv = { Bindings: Env };

/** `/api/sources/*`: traffic source / network templates, tokens and cost API settings. */
const sources = new Hono<AppEnv>();

sources.get("/templates", async (c) => {
  const session = await requireUser(c);
  if (!session) return c.json({ error: "Unauthorized" }, 401);
  return c.json({
    traffic_sources: SOURCE_TEMPLATES.map(publicSourceTemplate),
    networks: NETWORK_TEMPLATES.map((t) => ({
      ...t,
      incoming_postback_urls: networkPostbackUrls(c.env.APP_URL, t),
      offer_url_suffix: `${t.offer_param}={click_id}`,
    })),
    cost_providers: publicCostProviders(),
  });
});

sources.post("/from-template", async (c) => {
  const session = await requireWrite(c);
  if (session instanceof Response) return session;
  const body = await c.req
    .json<{ template_id?: string; name?: string; default_cost_cents?: number; currency?: string }>()
    .catch(() => ({}) as { template_id?: string; name?: string; default_cost_cents?: number; currency?: string });
  const template = body.template_id ? findSourceTemplate(body.template_id) : undefined;
  if (!template) return c.json({ error: "Unknown template_id" }, 400);
  const wallet = providerSpendCurrency(template.cost_api);
  const currency = body.currency === undefined ? (wallet ?? "USD") : normalizeCurrency(body.currency);
  if (!currency) return c.json({ error: "currency must be a 3-letter ISO code" }, 400);

  const source = await createTrafficSource(c.env.DB, session.account_id, {
    name: body.name?.trim() || template.name,
    cost_type: template.cost_type,
    default_cost_cents:
      Number.isInteger(body.default_cost_cents) && body.default_cost_cents! >= 0
        ? body.default_cost_cents
        : 0,
    currency,
  });
  const settings = await upsertSourceSettings(c.env.DB, session.account_id, source.id, {
    template: template.id,
    tokens: template.tokens,
    api_provider: template.cost_api ?? null,
  });
  const postbacks = [];
  for (const item of sourceTemplatePostbacks(template)) {
    const created = await createPostback(
      c.env.DB,
      session.account_id,
      { kind: "traffic_source", id: source.id },
      item,
    );
    if (created) postbacks.push(created);
  }
  return c.json({ traffic_source: source, settings, postback: postbacks[0] ?? null, postbacks }, 201);
});

sources.post("/networks/from-template", async (c) => {
  const session = await requireWrite(c);
  if (session instanceof Response) return session;
  const body = await c.req
    .json<{ template_id?: string; name?: string }>()
    .catch(() => ({}) as { template_id?: string; name?: string });
  const template = body.template_id ? findNetworkTemplate(body.template_id) : undefined;
  if (!template) return c.json({ error: "Unknown template_id" }, 400);
  const network = await createAffiliateNetwork(c.env.DB, session.account_id, {
    name: body.name?.trim() || template.name,
  });
  return c.json(
    {
      network,
      template: template.id,
      incoming_postback_urls: networkPostbackUrls(c.env.APP_URL, template),
      offer_url_suffix: `${template.offer_param}={click_id}`,
    },
    201,
  );
});

sources.get("/:id/settings", async (c) => {
  const session = await requireUser(c);
  if (!session) return c.json({ error: "Unauthorized" }, 401);
  const sourceId = c.req.param("id");
  if (!(await entityBelongsTo(c.env.DB, "traffic_source", sourceId, session.account_id))) {
    return c.json({ error: "Not found" }, 404);
  }
  const row = await getSourceSettingsRow(c.env.DB, sourceId);
  return c.json({ settings: publicSettings(row, sourceId) });
});

sources.put("/:id/settings", async (c) => {
  const session = await requireWrite(c);
  if (session instanceof Response) return session;
  const sourceId = c.req.param("id");
  if (!(await entityBelongsTo(c.env.DB, "traffic_source", sourceId, session.account_id))) {
    return c.json({ error: "Not found" }, 404);
  }
  const body = await c.req
    .json<{
      tokens?: unknown;
      api_provider?: string | null;
      api_key?: string | null;
      status_api_key?: string | null;
    }>()
    .catch(() => null);
  if (!body) return c.json({ error: "Invalid JSON" }, 400);

  const patch: Parameters<typeof upsertSourceSettings>[3] = {};
  if (body.tokens !== undefined) {
    const tokens = parseTokens(body.tokens);
    if (typeof tokens === "string") return c.json({ error: tokens }, 400);
    const existing = await getSourceSettingsRow(c.env.DB, sourceId);
    if (existing?.template === "propellerads") {
      const conflict = propellerTokenConflict(tokens);
      if (conflict) return c.json({ error: conflict }, 400);
    }
    patch.tokens = tokens;
  }
  if (body.api_provider !== undefined) {
    if (body.api_provider !== null && !COST_PROVIDERS[body.api_provider]) {
      return c.json({ error: `api_provider must be one of: ${Object.keys(COST_PROVIDERS).join(", ")}` }, 400);
    }
    patch.api_provider = body.api_provider;
  }
  if (body.api_key !== undefined) {
    const key = typeof body.api_key === "string" ? body.api_key.trim() : "";
    if (key.length > 500) return c.json({ error: "api_key too long" }, 400);
    patch.api_key_sealed = key ? await sealSecret(key, c.env.AUTH_SECRET) : null;
  }
  if (body.status_api_key !== undefined) {
    if (body.status_api_key !== null && typeof body.status_api_key !== "string") {
      return c.json({ error: "Invalid status_api_key" }, 400);
    }
    const key = typeof body.status_api_key === "string" ? body.status_api_key.trim() : "";
    if (key.length > 500) return c.json({ error: "status_api_key too long" }, 400);
    patch.status_api_key_sealed = key ? await sealSecret(key, c.env.AUTH_SECRET) : null;
  }
  const settings = await upsertSourceSettings(c.env.DB, session.account_id, sourceId, patch);
  return c.json({ settings });
});

const MAX_SYNC_DAYS = 366;

function parseDay(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const day = value.trim();
  if (!day) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const parsed = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== day) return null;
  return day;
}

function eachUtcDay(from: string, to: string): string[] {
  const days: string[] = [];
  let cursor = Date.parse(`${from}T00:00:00Z`);
  const end = Date.parse(`${to}T00:00:00Z`);
  while (cursor <= end) {
    days.push(new Date(cursor).toISOString().slice(0, 10));
    cursor += 86_400_000;
    if (days.length > MAX_SYNC_DAYS) return days;
  }
  return days;
}

sources.post("/:id/sync-cost", async (c) => {
  const session = await requireWrite(c);
  if (session instanceof Response) return session;
  const sourceId = c.req.param("id");
  if (!(await entityBelongsTo(c.env.DB, "traffic_source", sourceId, session.account_id))) {
    return c.json({ error: "Not found" }, 404);
  }
  const row = await getSourceSettingsRow(c.env.DB, sourceId);
  if (!row?.api_provider || !row.api_key_sealed) {
    return c.json({ error: "Set api_provider and api_key first" }, 400);
  }
  const body = await c.req
    .json<{ date?: string; from?: string; to?: string }>()
    .catch(() => ({}) as { date?: string; from?: string; to?: string });
  const date = parseDay(body.date);
  const from = parseDay(body.from);
  const to = parseDay(body.to);
  if ((body.date && !date) || (body.from && !from) || (body.to && !to)) {
    return c.json({ error: "Dates must be YYYY-MM-DD" }, 400);
  }
  if ((from && !to) || (!from && to)) {
    return c.json({ error: "Give both from and to, or neither" }, 400);
  }
  if (date && (from || to)) {
    return c.json({ error: "Give date or from/to, not both" }, 400);
  }
  if (from && to && from > to) {
    return c.json({ error: "from must be on or before to" }, 400);
  }
  const days = from && to ? eachUtcDay(from, to) : date ? [date] : undefined;
  if (days && days.length > MAX_SYNC_DAYS) {
    return c.json({ error: `Date range cannot exceed ${MAX_SYNC_DAYS} days` }, 400);
  }
  try {
    const result = await syncSourceCost(c.env, row, days ? { days } : {});
    await recordSyncResult(c.env.DB, sourceId, result.warning?.slice(0, 500) ?? null);
    const fresh = await getSourceSettingsRow(c.env.DB, sourceId);
    return c.json({ result, ...(fresh ? { settings: publicSettings(fresh, sourceId) } : {}) });
  } catch (err) {
    const message = (err instanceof Error ? err.message : String(err)).slice(0, 500);
    await recordSyncResult(c.env.DB, sourceId, message);
    const fresh = await getSourceSettingsRow(c.env.DB, sourceId);
    return c.json({ error: message, ...(fresh ? { settings: publicSettings(fresh, sourceId) } : {}) }, 502);
  }
});

/** Campaigns whose traffic source is this row. Used by the Spending API campaign picker. */
sources.get("/campaign-counts", async (c) => {
  const session = await requireUser(c);
  if (!session) return c.json({ error: "Unauthorized" }, 401);
  const { results } = await c.env.DB.prepare(
    `SELECT traffic_source_id AS id, COUNT(*) AS n
     FROM programs
     WHERE user_id = ? AND traffic_source_id IS NOT NULL AND IFNULL(status, '') != 'archived'
     GROUP BY traffic_source_id`,
  )
    .bind(session.account_id)
    .all<{ id: string; n: number }>();
  const counts: Record<string, number> = {};
  for (const row of results ?? []) counts[row.id] = row.n;
  return c.json({ counts });
});

/**
 * Dashboard overview of advertising-platform credentials, spend/status sync health,
 * and brand postback/deal setup. Never returns sealed token values.
 */
sources.get("/api-connections", async (c) => {
  const session = await requireUser(c);
  if (!session) return c.json({ error: "Unauthorized" }, 401);
  const accountId = session.account_id;

  const [sourcesListed, settingsListed, mappingListed, brandsListed, postbackKey, lastPostbacks, offerHints] =
    await Promise.all([
      c.env.DB.prepare(
        "SELECT id, name FROM traffic_sources WHERE user_id = ? ORDER BY name COLLATE NOCASE",
      )
        .bind(accountId)
        .all<{ id: string; name: string }>(),
      c.env.DB.prepare(
        `SELECT s.*, EXISTS (SELECT 1 FROM source_cost_jobs j
            WHERE j.source_id = s.traffic_source_id AND j.delayed = 1) AS delayed
         FROM traffic_source_settings s WHERE s.user_id = ?`,
      )
        .bind(accountId)
        .all<SourceSettingsRow>(),
      c.env.DB.prepare(
        `SELECT traffic_source_id AS id, COUNT(*) AS n
         FROM traffic_source_campaign_mapping
         WHERE user_id = ?
         GROUP BY traffic_source_id`,
      )
        .bind(accountId)
        .all<{ id: string; n: number }>(),
      listBrands(c.env.DB, accountId),
      // Mint the postback key here so brand cards are ready to paste (same as campaign tracking).
      ensurePostbackKey(c.env.DB, accountId),
      c.env.DB.prepare(BRAND_LAST_POSTBACK_SQL)
        .bind(accountId, brandPostbackSince())
        .all<{ brand_id: string; last_at: number }>(),
      c.env.DB.prepare(
        `SELECT o.brand_id, o.url, n.name AS network_name
         FROM offers o
         LEFT JOIN affiliate_networks n ON n.id = o.network_id
         WHERE o.user_id = ? AND o.brand_id IS NOT NULL`,
      )
        .bind(accountId)
        .all<{ brand_id: string; url: string | null; network_name: string | null }>(),
    ]);

  const settingsById = new Map((settingsListed.results ?? []).map((row) => [row.traffic_source_id, row]));
  const linkedById = new Map((mappingListed.results ?? []).map((row) => [row.id, row.n]));
  const lastByBrand = new Map((lastPostbacks.results ?? []).map((row) => [row.brand_id, row.last_at]));
  // Production and every env must use APP_URL — never the request Host / localhost.
  const postbackUrl = accountPostbackUrl(c.env.APP_URL, postbackKey.key);
  const offersByBrand = new Map<string, { urls: string[]; names: string[] }>();
  for (const row of offerHints.results ?? []) {
    const bucket = offersByBrand.get(row.brand_id) ?? { urls: [], names: [] };
    if (row.url) bucket.urls.push(row.url);
    if (row.network_name) bucket.names.push(row.network_name);
    offersByBrand.set(row.brand_id, bucket);
  }

  const sourcesOut = (sourcesListed.results ?? []).map((source) =>
    buildSourceConnection({
      id: source.id,
      name: source.name,
      settings: settingsById.get(source.id) ?? null,
      linked_campaign_ids: linkedById.get(source.id) ?? 0,
    }),
  );

  const warnings = sourcesOut.flatMap((source) => warningsForSource(source, source.credentials));
  const brands = brandsListed.brands.map((brand) => {
    const hints = offersByBrand.get(brand.id);
    return buildBrandConnection({
      id: brand.id,
      name: brand.name,
      click_id_param: brand.click_id_param,
      appUrl: c.env.APP_URL,
      postbackKey: postbackKey.key,
      last_postback_at: lastByBrand.get(brand.id) ?? null,
      deals: brand.deals,
      network_names: hints?.names,
      offer_urls: hints?.urls,
    });
  });

  const body: ApiConnectionsSummary = {
    missing_required: warnings.length > 0,
    warnings,
    sources: sourcesOut,
    brands,
    postback_url: postbackUrl,
  };
  return c.json(body);
});

sources.get("/:id/campaigns", async (c) => {
  const session = await requireUser(c);
  if (!session) return c.json({ error: "Unauthorized" }, 401);
  const sourceId = c.req.param("id");
  if (!(await entityBelongsTo(c.env.DB, "traffic_source", sourceId, session.account_id))) {
    return c.json({ error: "Not found" }, 404);
  }
  const { results } = await c.env.DB.prepare(
    `SELECT id, name FROM programs
     WHERE user_id = ? AND traffic_source_id = ? AND IFNULL(status, '') != 'archived'
     ORDER BY name COLLATE NOCASE`,
  )
    .bind(session.account_id, sourceId)
    .all<{ id: string; name: string }>();
  return c.json({ campaigns: results ?? [] });
});

/** `/api/campaigns/:id/*`: source tracking link and cost updates for one campaign. */
const campaignCosts = new Hono<AppEnv>();

campaignCosts.get("/:id/source-link", async (c) => {
  const session = await requireUser(c);
  if (!session) return c.json({ error: "Unauthorized" }, 401);
  const program = await getProgram(c.env.DB, c.req.param("id"), session.account_id);
  if (!program) return c.json({ error: "Not found" }, 404);
  const tokens = program.traffic_source_id
    ? await getSourceTokens(c.env.DB, program.traffic_source_id)
    : [];
  // Campaign links use the campaign's custom tracking domain when one is set.
  const domain = await getCampaignTrackingDomain(c.env.DB, program.id);
  const base = domain ? `https://${domain.hostname}` : c.env.APP_URL;
  const campaignUrl = program.campaign_key
    ? buildCampaignUrl(base, program.campaign_key)
    : null;
  return c.json({
    traffic_source_id: program.traffic_source_id,
    campaign_url: campaignUrl,
    tracking_url: campaignUrl ? trackingUrlWithMacros(campaignUrl, tokens) : null,
    tokens,
    labels: tokenLabels(tokens),
  });
});

campaignCosts.get("/:id/costs", async (c) => {
  const session = await requireUser(c);
  if (!session) return c.json({ error: "Unauthorized" }, 401);
  const program = await getProgram(c.env.DB, c.req.param("id"), session.account_id);
  if (!program) return c.json({ error: "Not found" }, 404);
  return c.json({
    cost_updates: await listCostUpdates(
      c.env.DB,
      session.account_id,
      program.id,
      program.traffic_source_id,
    ),
  });
});

/** Unix ms, or ISO date/time. A date-only string resolves in the account timezone (matching reports). */
function parseTime(value: unknown, timezone: string, endOfDay = false): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string" || !value.trim()) return null;
  const text = value.trim();
  if (/^\d+$/.test(text)) return Number(text);
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    if (!isValidCalendarDate(text)) return null;
    const zoned = parseRangeBoundary(text, timezone, endOfDay ? "to" : "from");
    return zoned ?? null;
  }
  const ms = Date.parse(text);
  return Number.isNaN(ms) ? null : ms;
}

campaignCosts.post("/:id/costs", async (c) => {
  const session = await requireWrite(c);
  if (session instanceof Response) return session;
  const program = await getProgram(c.env.DB, c.req.param("id"), session.account_id);
  if (!program) return c.json({ error: "Not found" }, 404);
  const body = await c.req
    .json<{
      date?: string;
      from?: string | number;
      to?: string | number;
      total_cents?: number;
      total?: number | string;
      filter_dim?: string;
      filter_value?: string;
    }>()
    .catch(() => null);
  if (!body) return c.json({ error: "Invalid JSON" }, 400);

  const timezone = await getAccountTimezone(c.env.DB, session.account_id);
  const from = parseTime(body.date ?? body.from, timezone);
  const to = parseTime(body.date ?? body.to, timezone, true);
  if (from == null || to == null || to < from) {
    return c.json({ error: "Give date (YYYY-MM-DD) or from/to (ISO or Unix ms), with from <= to" }, 400);
  }

  const totalCents =
    body.total_cents !== undefined ? Number(body.total_cents) : Math.round(Number(body.total) * 100);
  if (!Number.isInteger(totalCents) || totalCents < 0 || totalCents > 1e12) {
    return c.json({ error: "total_cents (integer) or total (currency units) required, >= 0" }, 400);
  }

  const filters: CostFilter[] = [];
  const dimRaw = body.filter_dim?.trim();
  if (dimRaw) {
    const value = body.filter_value?.trim();
    if (!value) return c.json({ error: "filter_value required with filter_dim" }, 400);
    let dim: string = dimRaw;
    if (!isCostFilterDim(dim) && program.traffic_source_id) {
      // Allow the source's token param (e.g. "zoneid") instead of the slot.
      const token = (await getSourceTokens(c.env.DB, program.traffic_source_id)).find(
        (t) => t.param === dimRaw,
      );
      if (token) dim = token.slot;
    }
    if (!isCostFilterDim(dim)) {
      return c.json(
        { error: `filter_dim must be a source token param or one of: ${COST_FILTER_DIMS.join(", ")}` },
        400,
      );
    }
    filters.push({ dim, value });
  }

  const update = await applyCostUpdate(
    c.env.DB,
    {
      userId: session.account_id,
      programId: program.id,
      trafficSourceId: program.traffic_source_id,
      from,
      to,
      filters,
      totalCents,
    },
    c.env,
  );
  return c.json({ cost_update: update }, 201);
});

/** `/api/sources/:id/campaign-mappings`: external campaign ID to Capve campaign mapping. */
const campaignMappings = new Hono<AppEnv>();

campaignMappings.get("/:id/campaign-mappings", async (c) => {
  const session = await requireUser(c);
  if (!session) return c.json({ error: "Unauthorized" }, 401);
  const sourceId = c.req.param("id");
  if (!(await entityBelongsTo(c.env.DB, "traffic_source", sourceId, session.account_id))) {
    return c.json({ error: "Not found" }, 404);
  }
  const { listCampaignMappings } = await import("../db/traffic-source-stats");
  const mappings = await listCampaignMappings(c.env.DB, sourceId);
  return c.json({ mappings });
});

campaignMappings.get("/:id/mapping-suggestions", async (c) => {
  const session = await requireUser(c);
  if (!session) return c.json({ error: "Unauthorized" }, 401);
  const sourceId = c.req.param("id");
  if (!(await entityBelongsTo(c.env.DB, "traffic_source", sourceId, session.account_id))) {
    return c.json({ error: "Not found" }, 404);
  }
  const { listMappingSuggestions } = await import("../db/mapping-suggestions");
  const suggestions = await listMappingSuggestions(c.env.DB, sourceId);
  return c.json({ suggestions });
});

campaignMappings.patch("/:id/mapping-suggestions/:suggestionId", async (c) => {
  const session = await requireWrite(c);
  if (session instanceof Response) return session;
  const sourceId = c.req.param("id");
  const suggestionId = c.req.param("suggestionId");
  if (!(await entityBelongsTo(c.env.DB, "traffic_source", sourceId, session.account_id))) {
    return c.json({ error: "Not found" }, 404);
  }
  const body = await c.req.json<{ ignored?: boolean }>().catch(() => null);
  if (!body || typeof body.ignored !== "boolean") {
    return c.json({ error: "ignored boolean required" }, 400);
  }
  const { setMappingSuggestionIgnored } = await import("../db/mapping-suggestions");
  const suggestion = await setMappingSuggestionIgnored(c.env.DB, sourceId, suggestionId, body.ignored);
  if (!suggestion) return c.json({ error: "Not found" }, 404);
  return c.json({ suggestion });
});

campaignMappings.post("/:id/campaign-mappings", async (c) => {
  const session = await requireWrite(c);
  if (session instanceof Response) return session;
  const sourceId = c.req.param("id");
  if (!(await entityBelongsTo(c.env.DB, "traffic_source", sourceId, session.account_id))) {
    return c.json({ error: "Not found" }, 404);
  }
  const body = await c.req
    .json<{ program_id?: string; external_campaign_id?: string }>()
    .catch(() => null);
  const externalCampaignId = body?.external_campaign_id?.trim() ?? "";
  if (!body?.program_id || !externalCampaignId || externalCampaignId.length > 200) {
    return c.json({ error: "program_id and external_campaign_id required" }, 400);
  }
  const program = await getProgram(c.env.DB, body.program_id, session.account_id);
  if (!program) {
    return c.json({ error: "Campaign not found" }, 404);
  }
  if (program.traffic_source_id !== sourceId) {
    return c.json({ error: "Campaign does not use this traffic source" }, 400);
  }
  const { upsertCampaignMapping } = await import("../db/traffic-source-stats");
  const mapping = await upsertCampaignMapping(c.env.DB, {
    userId: session.account_id,
    trafficSourceId: sourceId,
    programId: body.program_id,
    externalCampaignId,
  });
  const { deleteMappingSuggestion } = await import("../db/mapping-suggestions");
  await deleteMappingSuggestion(c.env.DB, sourceId, externalCampaignId).catch(() => undefined);
  let status_sync: { updated: boolean; status: string | null; reason: string | null } | null = null;
  try {
    const { syncOneProgramStatus } = await import("../cron/status-sync");
    const synced = await syncOneProgramStatus(c.env, body.program_id);
    status_sync = { updated: synced.updated, status: synced.status, reason: synced.reason };
  } catch (err) {
    console.error("[campaign-mappings] status sync failed", err instanceof Error ? err.name : "error");
    status_sync = { updated: false, status: null, reason: "failed" };
  }
  return c.json({ mapping, status_sync }, 201);
});

campaignMappings.delete("/:id/campaign-mappings/:mappingId", async (c) => {
  const session = await requireWrite(c);
  if (session instanceof Response) return session;
  const sourceId = c.req.param("id");
  const mappingId = c.req.param("mappingId");
  if (!(await entityBelongsTo(c.env.DB, "traffic_source", sourceId, session.account_id))) {
    return c.json({ error: "Not found" }, 404);
  }
  
  // Verify the mapping belongs to this user and source before deleting
  const mapping = await c.env.DB
    .prepare(
      `SELECT id FROM traffic_source_campaign_mapping 
       WHERE id = ? AND traffic_source_id = ? AND user_id = ?`,
    )
    .bind(mappingId, sourceId, session.account_id)
    .first<{ id: string }>();
  
  if (!mapping) {
    return c.json({ error: "Mapping not found" }, 404);
  }
  
  const { deleteCampaignMapping } = await import("../db/traffic-source-stats");
  await deleteCampaignMapping(c.env.DB, mappingId);
  return c.json({ ok: true });
});

export { sources, campaignCosts, campaignMappings };
