import { queryWaeCreativeClicks, resolveClickStorageMode } from "../lib/wae-clicks";
import { effectiveRevenueCentsSql, effectiveRevenueCurrencySql, joinedConversionBrandIdSql } from "../lib/deal-revenue";
import { approvedStatusSql } from "../lib/metrics";
import type { CreativeStatus } from "../lib/creatives";
import type { Env } from "../types";
import { hasTieredClickStorage, queryTieredCreativeClicks } from "../lib/click-query";
import { id } from "../lib/utils";
import {
  chunkWindows,
  D1QueryBudget,
  mapPool,
  programTimeBounds,
  REPORT_QUERY_CONCURRENCY,
} from "./reports";

export type CreativeRow = {
  id: string;
  program_id: string;
  name: string;
  destination_url: string;
  status: CreativeStatus;
  created_at: number;
  updated_at: number;
};

export type CreativeHistoryRow = {
  id: string;
  creative_id: string;
  program_id: string;
  action: "created" | "name" | "url" | "status";
  name: string;
  destination_url: string;
  status: string;
  created_at: number;
};

const SUB_SLOTS = new Set(["sub1", "sub2", "sub3", "sub4", "sub5", "sub6", "sub7", "sub8", "sub9", "sub10"]);

/** Primary-key read for the redirect. One indexed lookup. */
export async function getCreativeById(db: D1Database, creativeId: string) {
  return db
    .prepare(
      `SELECT id, program_id, destination_url, status
       FROM campaign_creatives WHERE id = ?`,
    )
    .bind(creativeId)
    .first<{ id: string; program_id: string; destination_url: string; status: string }>();
}

export async function listCreativeCatalog(db: D1Database, programId: string) {
  const { results } = await db
    .prepare(
      `SELECT id, name, status FROM campaign_creatives WHERE program_id = ? ORDER BY created_at ASC`,
    )
    .bind(programId)
    .all<{ id: string; name: string; status: CreativeRow["status"] }>();
  return results ?? [];
}

async function creativeReferences(env: Env, programId: string, ids: string[]) {
  const found = new Set<string>();
  const unavailable = new Set<string>();
  try {
    const refs = await env.DB.prepare(
      "SELECT entity_id FROM archived_click_refs WHERE program_id = ? AND kind = 'creative' AND entity_id IN (SELECT value FROM json_each(?))",
    ).bind(programId, JSON.stringify(ids)).all<{ entity_id: string }>();
    for (const row of refs.results) found.add(row.entity_id);
    if (found.size === ids.length || !await env.DB.prepare(
      "SELECT 1 FROM click_storage_state WHERE id = 1 AND cutover_at IS NOT NULL",
    ).first()) return { found, unavailable };
    if (resolveClickStorageMode(env) === "wae") {
      const live = await queryWaeCreativeClicks(env, programId, null, 0, Date.now());
      for (const id of ids) if (live.get(id)?.clicks) found.add(id);
    }
  } catch {
    console.warn("[creatives] Click history unavailable");
  }
  // After cutover, sampling can hide the only click even when SQL succeeds.
  for (const id of ids) if (!found.has(id)) unavailable.add(id);
  return { found, unavailable };
}

export async function listCampaignCreatives(db: D1Database, programId: string, env?: Env) {
  const { results } = await db
    .prepare(
      `SELECT id, program_id, name, destination_url, status, created_at, updated_at
       FROM campaign_creatives WHERE program_id = ?
       ORDER BY created_at ASC`,
    )
    .bind(programId)
    .all<CreativeRow>();
  const creatives = results ?? [];
  const unavailable = new Set<string>();
  if (creatives.length === 0) return { creatives, unavailable, history: [] as CreativeHistoryRow[], clicks: new Map<string, number>() };

  const ids = creatives.map((row) => row.id);
  const marks = ids.map(() => "?").join(",");
  const counts = creativeClickCountQuery(programId, ids);
  const [historyResult, clickResult] = await Promise.all([
    db
      .prepare(
        `SELECT id, creative_id, program_id, action, name, destination_url, status, created_at
         FROM campaign_creative_history
         WHERE creative_id IN (${marks})
         ORDER BY created_at DESC`,
      )
      .bind(...ids)
      .all<CreativeHistoryRow>(),
    db.prepare(counts.sql).bind(...counts.binds).all<{ id: string; n: number }>(),
  ]);
  const clicks = new Map<string, number>();
  for (const row of clickResult.results ?? []) clicks.set(row.id, row.n);
  if (env && ids.some(id => !clicks.get(id))) {
    const missing = ids.filter(id => !clicks.get(id));
    const refs = await creativeReferences(env, programId, missing);
    for (const id of refs.found) clicks.set(id, 1);
    for (const id of refs.unavailable) {
      clicks.set(id, 1);
      unavailable.add(id);
    }
  }
  return { creatives, unavailable, history: historyResult.results ?? [], clicks };
}

export async function getCampaignCreative(db: D1Database, programId: string, creativeId: string) {
  return db
    .prepare(
      `SELECT id, program_id, name, destination_url, status, created_at, updated_at
       FROM campaign_creatives WHERE id = ? AND program_id = ?`,
    )
    .bind(creativeId, programId)
    .first<CreativeRow>();
}

export async function createCampaignCreative(
  db: D1Database,
  input: { programId: string; name: string; destinationUrl: string; now: number },
) {
  const row: CreativeRow = {
    id: id("cr"),
    program_id: input.programId,
    name: input.name,
    destination_url: input.destinationUrl,
    status: "active",
    created_at: input.now,
    updated_at: input.now,
  };
  await db.batch([
    db
      .prepare(
        `INSERT INTO campaign_creatives (
          id, program_id, name, destination_url, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'active', ?, ?)`,
      )
      .bind(row.id, row.program_id, row.name, row.destination_url, row.created_at, row.updated_at),
    db
      .prepare(
        `INSERT INTO campaign_creative_history (
          id, creative_id, program_id, action, name, destination_url, status, created_at
        ) VALUES (?, ?, ?, 'created', ?, ?, 'active', ?)`,
      )
      .bind(id("crh"), row.id, row.program_id, row.name, row.destination_url, row.created_at),
  ]);
  return row;
}

export async function updateCampaignCreative(
  db: D1Database,
  current: CreativeRow,
  patch: { name?: string; destinationUrl?: string; status?: CreativeStatus; now: number },
) {
  const next: CreativeRow = {
    ...current,
    name: patch.name ?? current.name,
    destination_url: patch.destinationUrl ?? current.destination_url,
    status: patch.status ?? current.status,
    updated_at: patch.now,
  };
  const changes: Array<CreativeHistoryRow["action"]> = [];
  if (next.name !== current.name) changes.push("name");
  if (next.destination_url !== current.destination_url) changes.push("url");
  if (next.status !== current.status) changes.push("status");
  const statements = [
    db
      .prepare(
        `UPDATE campaign_creatives
         SET name = ?, destination_url = ?, status = ?, updated_at = ?
         WHERE id = ? AND program_id = ?`,
      )
      .bind(next.name, next.destination_url, next.status, next.updated_at, current.id, current.program_id),
    ...changes.map((action) =>
      db
        .prepare(
          `INSERT INTO campaign_creative_history (
            id, creative_id, program_id, action, name, destination_url, status, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(id("crh"), current.id, current.program_id, action, next.name, next.destination_url, next.status, patch.now),
    ),
  ];
  await db.batch(statements);
  return next;
}

export async function creativeClickHint(db: D1Database, programId: string, creativeId: string, env?: Env) {
  const lookup = creativeIdLookupQuery(programId, creativeId);
  const row = await db.prepare(lookup.sql).bind(...lookup.binds).first<{ hit: number }>();
  if (row || !env) return { has_clicks: Boolean(row) };
  const refs = await creativeReferences(env, programId, [creativeId]);
  return refs.unavailable.has(creativeId)
    ? { has_clicks: true, history_unavailable: true }
    : { has_clicks: refs.found.has(creativeId) };
}

export async function creativeHasClicks(db: D1Database, programId: string, creativeId: string, env?: Env) {
  return (await creativeClickHint(db, programId, creativeId, env)).has_clicks;
}

/** New ids. History starts at the copy, so the clone does not rewrite the original's log. */
export async function copyCampaignCreatives(db: D1Database, fromProgramId: string, toProgramId: string, now: number) {
  const { results } = await db
    .prepare(
      `SELECT name, destination_url, status FROM campaign_creatives
       WHERE program_id = ? ORDER BY created_at ASC`,
    )
    .bind(fromProgramId)
    .all<{ name: string; destination_url: string; status: CreativeStatus }>();
  for (const row of results ?? []) {
    const creativeId = id("cr");
    await db.batch([
      db
        .prepare(
          `INSERT INTO campaign_creatives (
            id, program_id, name, destination_url, status, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(creativeId, toProgramId, row.name, row.destination_url, row.status, now, now),
      db
        .prepare(
          `INSERT INTO campaign_creative_history (
            id, creative_id, program_id, action, name, destination_url, status, created_at
          ) VALUES (?, ?, ?, 'created', ?, ?, ?, ?)`,
        )
        .bind(id("crh"), creativeId, toProgramId, row.name, row.destination_url, row.status, now),
    ]);
  }
}

export type CreativeClickStat = {
  key: string | null;
  clicks: number;
  bot_clicks: number;
  cost_cents: number;
  registrations: number;
  ftds: number;
  revenue_by_currency: Record<string, number>;
};

type ClickAggregate = { k: string | null; clicks: number; bot_clicks: number; cost: number };

const CREATIVE_SET = "c.creative_id IS NOT NULL AND c.creative_id != ''";

function safeSlot(slot: string | null): string | null {
  return slot && SUB_SLOTS.has(slot) ? slot : null;
}

/** Capve creative id wins. Otherwise the network creative slot. Used on the conversion join, not the click scan. */
function creativeKeySql(slot: string | null): string {
  const chosen = safeSlot(slot);
  const network = chosen ? `NULLIF(TRIM(c.${chosen}), '')` : "NULL";
  return `CASE WHEN ${CREATIVE_SET} THEN c.creative_id ELSE ${network} END`;
}

/** One creative id, via the partial index. Empty when the id is null. */
export function creativeIdLookupQuery(programId: string, creativeId: string) {
  return {
    sql: `SELECT 1 AS hit FROM clicks
          WHERE program_id = ? AND creative_id = ? AND creative_id IS NOT NULL
          LIMIT 1`,
    binds: [programId, creativeId] as Array<string | number>,
  };
}

/** Per-creative click counts. `creative_id IN` implies the partial index predicate. */
export function creativeClickCountQuery(programId: string, creativeIds: string[]) {
  const marks = creativeIds.map(() => "?").join(",");
  return {
    sql: `SELECT creative_id AS id, COUNT(*) AS n FROM clicks
          WHERE program_id = ? AND creative_id IS NOT NULL AND creative_id IN (${marks})
          GROUP BY creative_id`,
    binds: [programId, ...creativeIds] as Array<string | number>,
  };
}

/**
 * Clicks that stored a Capve creative id, for one time window.
 * Reads only columns in idx_clicks_creative_stats. Exported so tests explain this SQL.
 */
export function creativeIdClickQuery(
  programId: string,
  from: number,
  to: number,
  excludeMaterializedWae = false,
  samplesOnly = false,
) {
  const waeFilter = samplesOnly ? " AND c.user_agent = 'Capve Funnel Test'" : excludeMaterializedWae ? " AND substr(c.id, 1, 6) != 'clk_w_'" : "";
  return {
    sql: `SELECT c.creative_id AS k,
           COUNT(*) AS clicks,
           COALESCE(SUM(c.is_bot), 0) AS bot_clicks,
           COALESCE(SUM(CASE WHEN c.is_bot = 0 THEN c.cost_cents END), 0) AS cost
         FROM clicks c
         WHERE c.program_id = ?
           AND c.created_at >= ? AND c.created_at <= ?
           AND ${CREATIVE_SET}${waeFilter}
         GROUP BY c.creative_id`,
    binds: [programId, from, to] as Array<string | number>,
  };
}

/**
 * Every click in the window, grouped by the network creative slot.
 * Does not read creative_id or cpa_cost_cents. With no slot the key is null and
 * the aggregate stays on idx_clicks_program_created_stats.
 */
export function networkCreativeClickQuery(
  programId: string,
  slot: string | null,
  from: number,
  to: number,
  excludeMaterializedWae = false,
  samplesOnly = false,
) {
  const chosen = safeSlot(slot);
  const key = chosen ? `NULLIF(TRIM(c.${chosen}), '')` : "NULL";
  const waeFilter = samplesOnly ? " AND c.user_agent = 'Capve Funnel Test'" : excludeMaterializedWae ? " AND substr(c.id, 1, 6) != 'clk_w_'" : "";
  return {
    sql: `SELECT ${key} AS k,
           COUNT(*) AS clicks,
           COALESCE(SUM(c.is_bot), 0) AS bot_clicks,
           COALESCE(SUM(CASE WHEN c.is_bot = 0 THEN c.cost_cents END), 0) AS cost
         FROM clicks c
         WHERE c.program_id = ?
           AND c.created_at >= ? AND c.created_at <= ?${waeFilter}
         GROUP BY k`,
    binds: [programId, from, to] as Array<string | number>,
  };
}

/**
 * Network-slot totals of clicks that already have a Capve creative id.
 * Subtracting these from networkCreativeClickQuery counts each click once.
 * The slot columns are in idx_clicks_creative_stats, and the predicate matches it.
 */
export function creativeShadowClickQuery(
  programId: string,
  slot: string,
  from: number,
  to: number,
  excludeMaterializedWae = false,
  samplesOnly = false,
) {
  const chosen = safeSlot(slot);
  if (!chosen) throw new Error("invalid creative slot");
  const waeFilter = samplesOnly ? " AND c.user_agent = 'Capve Funnel Test'" : excludeMaterializedWae ? " AND substr(c.id, 1, 6) != 'clk_w_'" : "";
  return {
    sql: `SELECT NULLIF(TRIM(c.${chosen}), '') AS k,
           COUNT(*) AS clicks,
           COALESCE(SUM(c.is_bot), 0) AS bot_clicks,
           COALESCE(SUM(CASE WHEN c.is_bot = 0 THEN c.cost_cents END), 0) AS cost
         FROM clicks c
         WHERE c.program_id = ?
           AND c.created_at >= ? AND c.created_at <= ?
           AND ${CREATIVE_SET}${waeFilter}
         GROUP BY k`,
    binds: [programId, from, to] as Array<string | number>,
  };
}

/**
 * Registrations, FTDs and revenue for one conversion-time window.
 * CROSS JOIN keeps the click lookup on the primary key. The planner must not
 * turn this into a scan of clicks.
 */
export function creativeEventQuery(
  programId: string,
  slot: string | null,
  from: number,
  to: number,
  offsetMinutes?: number,
) {
  const key = creativeKeySql(slot);
  // Brand deal: the click's offer, else the campaign offer, else an unlocked destination match.
  const brandId = joinedConversionBrandIdSql("c", "cv");
  const revenue = effectiveRevenueCentsSql(offsetMinutes, "cv", brandId);
  const currency = effectiveRevenueCurrencySql(offsetMinutes, "cv", brandId);
  return {
    sql: `SELECT ${key} AS k, cv.event AS ev, ${currency} AS cur,
           cv.click_id AS click_id,
           COALESCE(SUM(${revenue}), 0) AS revenue
         FROM conversions cv
         CROSS JOIN clicks c ON c.id = cv.click_id
         WHERE cv.program_id = ? AND c.program_id = cv.program_id
           AND ${approvedStatusSql("cv")}
           AND cv.created_at >= ? AND cv.created_at <= ?
         GROUP BY k, ev, cur, cv.click_id`,
    binds: [programId, from, to] as Array<string | number>,
  };
}

/**
 * CPA for conversions in one window whose click falls in the report's click range.
 * One row per click. Callers add each click_id once, so a postback split across
 * windows does not charge CPA twice. CROSS JOIN keeps the outer scan on conversions.
 */
export function creativeCpaQuery(
  programId: string,
  slot: string | null,
  convFrom: number,
  convTo: number,
  clickFrom: number,
  clickTo: number,
) {
  const key = creativeKeySql(slot);
  return {
    sql: `SELECT MAX(${key}) AS k, cv.click_id AS click_id,
           MAX(CASE WHEN c.is_bot = 0 THEN COALESCE(c.cpa_cost_cents, 0) ELSE 0 END) AS cpa
         FROM conversions cv
         CROSS JOIN clicks c ON c.id = cv.click_id
         WHERE cv.program_id = ?
           AND c.program_id = cv.program_id
           AND ${approvedStatusSql("cv")}
           AND cv.created_at >= ? AND cv.created_at <= ?
           AND c.created_at >= ? AND c.created_at <= ?
         GROUP BY cv.click_id`,
    binds: [programId, convFrom, convTo, clickFrom, clickTo] as Array<string | number>,
  };
}

function applyClicks(groups: Map<string, CreativeClickStat>, rows: ClickAggregate[], sign: 1 | -1) {
  for (const row of rows) {
    const acc = take(groups, row.k);
    acc.clicks += sign * row.clicks;
    acc.bot_clicks += sign * row.bot_clicks;
    acc.cost_cents += sign * row.cost;
  }
}

function take(groups: Map<string, CreativeClickStat>, keyValue: string | null) {
  const mapKey = keyValue ?? "\u0000";
  let acc = groups.get(mapKey);
  if (!acc) {
    acc = {
      key: keyValue,
      clicks: 0,
      bot_clicks: 0,
      cost_cents: 0,
      registrations: 0,
      ftds: 0,
      revenue_by_currency: {},
    };
    groups.set(mapKey, acc);
  }
  return acc;
}

export async function creativeClickStats(
  db: D1Database,
  programId: string,
  slot: string | null,
  range: { from?: number; to?: number; tz_offset_minutes?: number; query_budget?: D1QueryBudget; storage_env?: Env },
): Promise<{ rows: CreativeClickStat[]; currency: string }> {
  const chosen = safeSlot(slot);
  const budget = range.query_budget ?? new D1QueryBudget();
  const boundedRange = range.from != null && range.to != null;
  // Reserve metadata + time-bounds calls (currency, clickBounds, convBounds, convExtent).
  budget.reserve(1 + (boundedRange ? 0 : 2) + 1);
  const [currencyRow, clickBounds, convBounds, convExtent] = await Promise.all([
    db
      .prepare(
        `SELECT UPPER(COALESCE(ts.currency, 'USD')) AS currency
         FROM programs p
         LEFT JOIN traffic_sources ts ON ts.id = p.traffic_source_id
         WHERE p.id = ?`,
      )
      .bind(programId)
      .first<{ currency: string }>(),
    programTimeBounds(db, "clicks", programId, range),
    programTimeBounds(db, "conversions", programId, range),
    // Full conversion span. A postback can arrive after the click window, and CPA
    // still belongs to the click. Chunks of this span stay bounded.
    programTimeBounds(db, "conversions", programId, {}),
  ]);

  const tiered =
    range.storage_env && hasTieredClickStorage(range.storage_env)
      ? await queryTieredCreativeClicks({ ...range.storage_env, DB: db }, programId, chosen, clickBounds, range)
      : null;

  const groups = new Map<string, CreativeClickStat>();
  const effectiveClickBounds = tiered ? tiered.effectiveRange : clickBounds;
  const clickWindows = tiered
    ? tiered.d1Ranges.flatMap((r) => r.samplesOnly ? [r] : chunkWindows(r.from, r.to))
    : clickBounds
      ? chunkWindows(clickBounds.from, clickBounds.to)
      : [];
  const excludeWae = Boolean(tiered?.excludeMaterializedWae);
  const convWindows = convBounds ? chunkWindows(convBounds.from, convBounds.to) : [];
  const cpaFrom = convExtent
    ? range.from != null
      ? Math.min(range.from, convExtent.from)
      : convExtent.from
    : null;
  const cpaWindows = effectiveClickBounds && cpaFrom != null && convExtent
    ? chunkWindows(cpaFrom, convExtent.to)
    : [];
  // Reserve all click, event, and CPA scan calls up front before launching any scans.
  budget.reserve(clickWindows.length * (chosen ? 3 : 2) + convWindows.length + cpaWindows.length);
  // Chunks run REPORT_QUERY_CONCURRENCY at a time. Each chunk's statements are
  // sequential so a window never stacks extra scans on top of that limit.
  const clickParts = await mapPool(clickWindows, REPORT_QUERY_CONCURRENCY, async (window) => {
    const samplesOnly = "samplesOnly" in window && Boolean(window.samplesOnly);
    const owned = creativeIdClickQuery(programId, window.from, window.to, excludeWae, samplesOnly);
    const ownedRows = await db.prepare(owned.sql).bind(...owned.binds).all<ClickAggregate>();
    const network = networkCreativeClickQuery(programId, chosen, window.from, window.to, excludeWae, samplesOnly);
    const networkRows = await db.prepare(network.sql).bind(...network.binds).all<ClickAggregate>();
    const shadowQuery = chosen ? creativeShadowClickQuery(programId, chosen, window.from, window.to, excludeWae, samplesOnly) : null;
    const shadow = shadowQuery
      ? await db.prepare(shadowQuery.sql).bind(...shadowQuery.binds).all<ClickAggregate>()
      : null;
    return { owned: ownedRows.results ?? [], network: networkRows.results ?? [], shadow: shadow?.results ?? [] };
  });
  for (const part of clickParts) {
    applyClicks(groups, part.owned, 1);
    applyClicks(groups, part.network, 1);
    if (chosen) {
      applyClicks(groups, part.shadow, -1);
    } else {
      let clicks = 0;
      let bot_clicks = 0;
      let cost = 0;
      for (const row of part.owned) {
        clicks += row.clicks;
        bot_clicks += row.bot_clicks;
        cost += row.cost;
      }
      if (clicks || bot_clicks || cost) applyClicks(groups, [{ k: null, clicks, bot_clicks, cost }], -1);
    }
  }
  if (tiered && tiered.extraRows.length > 0) {
    applyClicks(groups, tiered.extraRows, 1);
  }

  const eventParts = await mapPool(convWindows, REPORT_QUERY_CONCURRENCY, async (window) => {
    const query = creativeEventQuery(programId, chosen, window.from, window.to, range.tz_offset_minutes);
    const result = await db.prepare(query.sql).bind(...query.binds).all<{
      k: string | null;
      ev: string | null;
      cur: string | null;
      click_id: string;
      revenue: number;
    }>();
    return result.results ?? [];
  });
  const seenEvents = new Set<string>();
  for (const rows of eventParts) {
    for (const row of rows) {
      const acc = take(groups, row.k);
      const code = row.cur || "USD";
      acc.revenue_by_currency[code] = (acc.revenue_by_currency[code] ?? 0) + row.revenue;
      const mark = `${row.click_id}|${row.ev ?? ""}`;
      if (seenEvents.has(mark)) continue;
      seenEvents.add(mark);
      if (row.ev === "registration") acc.registrations += 1;
      if (row.ev === "ftd") acc.ftds += 1;
    }
  }

  const cpaParts = await mapPool(cpaWindows, REPORT_QUERY_CONCURRENCY, async (window) => {
    const query = creativeCpaQuery(
      programId,
      chosen,
      window.from,
      window.to,
      effectiveClickBounds!.from,
      effectiveClickBounds!.to,
    );
    const result = await db
      .prepare(query.sql)
      .bind(...query.binds)
      .all<{ k: string | null; click_id: string; cpa: number }>();
    return result.results ?? [];
  });
  const seenClicks = new Set<string>();
  for (const rows of cpaParts) {
    for (const row of rows) {
      if (seenClicks.has(row.click_id)) continue;
      seenClicks.add(row.click_id);
      take(groups, row.k).cost_cents += row.cpa;
    }
  }

  const rows = [...groups.values()].filter(
    (row) =>
      row.clicks !== 0 ||
      row.bot_clicks !== 0 ||
      row.cost_cents !== 0 ||
      row.registrations !== 0 ||
      row.ftds !== 0 ||
      Object.values(row.revenue_by_currency).some((cents) => cents !== 0),
  );
  return { rows, currency: currencyRow?.currency || "USD" };
}
