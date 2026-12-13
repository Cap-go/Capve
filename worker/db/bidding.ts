import { BIDDING_DEFAULTS, BIDDING_MODEL, type BiddingConfig, type BiddingResult, type BiddingRun } from "../../shared/bidding";
import { BiddingError, modelDecisions, parseBiddingConfig, ruleDecision, type ZoneEvidence } from "../lib/bidding";
import { effectiveRevenueCentsSql, effectiveRevenueCurrencySql } from "../lib/deal-revenue";
import { approvedStatusSql } from "../lib/metrics";
import { getAccountTimezone } from "./settings";
import { timeZoneOffsetMinutes } from "../lib/timezone";
import { hasTieredClickStorage, loadTieredClickPlan } from "../lib/click-query";
import { queryWaeBiddingCohort } from "../lib/wae-clicks";
import { queryR2ArchivedGroupedClicks } from "../lib/click-archive";
import type { Env } from "../types";

export async function biddingSettings(db: D1Database, campaignId: string) {
  const row = await db.prepare("SELECT config, revision, next_run_at FROM bidding_settings WHERE program_id = ?")
    .bind(campaignId).first<{ config: string; revision: number; next_run_at: number }>();
  return { config: row ? parseBiddingConfig(JSON.parse(row.config)) : { ...BIDDING_DEFAULTS },
    revision: row?.revision ?? 0, next_run_at: row?.next_run_at ?? 0 };
}

export async function latestBiddingRun(db: D1Database, campaignId: string): Promise<BiddingRun | null> {
  const row = await db.prepare(`SELECT r.id, r.created_at, r.result FROM bidding_runs r
    JOIN bidding_settings s ON s.program_id = r.program_id AND s.revision = r.revision
    WHERE r.program_id = ? ORDER BY r.created_at DESC LIMIT 1`).bind(campaignId)
    .first<{ id: string; created_at: number; result: string }>();
  return row ? { ...row, result: JSON.parse(row.result) as BiddingResult } : null;
}

async function loadTieredBiddingCohort(
  env: Env,
  campaignId: string,
  config: BiddingConfig,
  from: number,
  to: number,
  now: number,
  offset: number,
): Promise<ZoneEvidence[]> {
  const revenueCents = effectiveRevenueCentsSql(offset, "conv");
  const revenueCurrency = effectiveRevenueCurrencySql(offset, "conv");

  const plan = hasTieredClickStorage(env)
    ? await loadTieredClickPlan(env, [campaignId], new Map([[campaignId, { from, to: to - 1 }]]), {
        from,
        to: to - 1,
        now,
        allowUnprunedD1PartialRead: true,
        rollupDim: config.dimension,
      })
    : null;
  const part = plan?.byProgram.get(campaignId);

  if (!plan?.hasNonD1Data || !part) {
    // Pure D1 fast path (single SQL query).
    const rows = await env.DB.prepare(`WITH cohort AS (
      SELECT * FROM clicks WHERE program_id = ? AND created_at >= ? AND created_at < ? AND is_bot = 0
        AND ${config.dimension} IS NOT NULL AND TRIM(${config.dimension}) != ''
    ), cv AS (
      SELECT conv.click_id AS click_id, COUNT(*) AS conversions,
        SUM(CASE WHEN ${revenueCurrency} = ? THEN ${revenueCents} ELSE 0 END) AS revenue_cents,
        SUM(CASE WHEN ${revenueCurrency} != ? THEN 1 ELSE 0 END) AS foreign_revenue
      FROM conversions conv WHERE conv.click_id IN (SELECT id FROM cohort) AND conv.program_id = ? AND conv.created_at <= ? AND ${approvedStatusSql("conv")}
        AND LOWER(TRIM(conv.status)) NOT IN ('pending', 'hold') GROUP BY conv.click_id
    ) SELECT c.${config.dimension} AS zone, COUNT(*) AS clicks,
      SUM(CASE WHEN cv.conversions > 0 THEN 1 ELSE 0 END) AS conversions,
      COALESCE(SUM(c.cost_cents), 0) AS cost_cents,
      SUM(CASE WHEN c.cost_cents IS NULL OR c.cost_cents < 0 THEN 1 ELSE 0 END) AS unknown_costs,
      COALESCE(SUM(cv.revenue_cents), 0) AS revenue_cents,
      COALESCE(SUM(cv.foreign_revenue), 0) AS foreign_revenue
      FROM cohort c LEFT JOIN cv ON cv.click_id = c.id
      GROUP BY c.${config.dimension} ORDER BY c.${config.dimension} LIMIT 101`)
      .bind(campaignId, from, to, config.currency, config.currency, campaignId, now)
      .all<ZoneEvidence>();
    return rows.results;
  }

  // Tiered cohort: combine human clicks/spend from unpruned D1 + WAE + R2 with D1 conversions
  // (every converted click is materialized in D1 `clicks`, so conversions/revenue stay exact).
  const byZone = new Map<string, ZoneEvidence>();
  const accFor = (zone: string): ZoneEvidence => {
    let acc = byZone.get(zone);
    if (!acc) {
      acc = {
        zone,
        clicks: 0,
        conversions: 0,
        cost_cents: 0,
        unknown_costs: 0,
        revenue_cents: 0,
        foreign_revenue: 0,
      };
      byZone.set(zone, acc);
    }
    return acc;
  };

  const excludeWaeSql = plan.excludeMaterializedWae ? " AND substr(id, 1, 6) != 'clk_w_'" : "";

  const [d1Parts, waeMap, r2Map, convRows] = await Promise.all([
    Promise.all(
      part.d1Ranges.map(async (r) => {
        const res = await env.DB.prepare(
          `SELECT ${config.dimension} AS zone,
                  COUNT(*) AS clicks,
                  COALESCE(SUM(cost_cents), 0) AS cost_cents,
                  SUM(CASE WHEN cost_cents IS NULL OR cost_cents < 0 THEN 1 ELSE 0 END) AS unknown_costs
           FROM clicks
           WHERE program_id = ? AND created_at >= ? AND created_at <= ? AND is_bot = 0
             ${r.samplesOnly ? "AND user_agent = 'Capve Funnel Test'" : ""}
             AND ${config.dimension} IS NOT NULL AND TRIM(${config.dimension}) != ''${excludeWaeSql}
           GROUP BY ${config.dimension}`,
        )
          .bind(campaignId, r.from, r.to)
          .all<{ zone: string; clicks: number; cost_cents: number; unknown_costs: number }>();
        return res.results ?? [];
      }),
    ),
    part.waeRanges.length > 0
      ? Promise.all(
          part.waeRanges.map((wr) =>
            queryWaeBiddingCohort(
              env,
              campaignId,
              config.dimension,
              wr.from,
              Math.min(to, wr.to + 1),
            ),
          ),
        ).then((maps) => {
          const merged = new Map<string, { clicks: number; cost_cents: number; unknown_costs: number }>();
          for (const m of maps) {
            for (const [k, v] of m) {
              const cur = merged.get(k) ?? { clicks: 0, cost_cents: 0, unknown_costs: 0 };
              cur.clicks += v.clicks;
              cur.cost_cents += v.cost_cents;
              cur.unknown_costs += v.unknown_costs;
              merged.set(k, cur);
            }
          }
          return merged;
        })
      : Promise.resolve(
          new Map<string, { clicks: number; cost_cents: number; unknown_costs: number }>(),
        ),
    part.r2Days.length > 0
      ? queryR2ArchivedGroupedClicks(env, part.r2Days, config.dimension, from, to - 1, 0)
      : Promise.resolve(new Map()),
    env.DB.prepare(
      `WITH cv AS (
         SELECT conv.click_id AS click_id, COUNT(*) AS conversions,
           SUM(CASE WHEN ${revenueCurrency} = ? THEN ${revenueCents} ELSE 0 END) AS revenue_cents,
           SUM(CASE WHEN ${revenueCurrency} != ? THEN 1 ELSE 0 END) AS foreign_revenue
         FROM conversions conv
         JOIN clicks c ON c.id = conv.click_id
         WHERE conv.program_id = ? AND c.program_id = ?
           AND c.created_at >= ? AND c.created_at < ? AND c.is_bot = 0
           AND c.${config.dimension} IS NOT NULL AND TRIM(c.${config.dimension}) != ''
           AND conv.created_at <= ? AND ${approvedStatusSql("conv")}
           AND LOWER(TRIM(conv.status)) NOT IN ('pending', 'hold')
         GROUP BY conv.click_id
       )
       SELECT c.${config.dimension} AS zone,
              COUNT(*) AS conversions,
              COALESCE(SUM(cv.revenue_cents), 0) AS revenue_cents,
              COALESCE(SUM(cv.foreign_revenue), 0) AS foreign_revenue
       FROM cv
       JOIN clicks c ON c.id = cv.click_id
       GROUP BY c.${config.dimension}`,
    )
      .bind(config.currency, config.currency, campaignId, campaignId, from, to, now)
      .all<{ zone: string; conversions: number; revenue_cents: number; foreign_revenue: number }>(),
  ]);

  for (const rows of d1Parts) {
    for (const r of rows) {
      const acc = accFor(r.zone);
      acc.clicks += r.clicks;
      acc.cost_cents += r.cost_cents;
      acc.unknown_costs += r.unknown_costs;
    }
  }
  for (const [zone, v] of waeMap) {
    const acc = accFor(zone);
    acc.clicks += v.clicks;
    acc.cost_cents += v.cost_cents;
    acc.unknown_costs += v.unknown_costs;
  }
  for (const [rawKey, bucket] of r2Map) {
    const zone = rawKey?.trim();
    if (!zone) continue;
    const humans = Math.max(0, bucket.clicks - bucket.bots);
    if (humans <= 0 && bucket.click_cost_cents === 0 && !(bucket.unknown_costs && bucket.unknown_costs > 0)) {
      continue;
    }
    const acc = accFor(zone);
    acc.clicks += humans;
    acc.cost_cents += bucket.click_cost_cents;
    acc.unknown_costs += bucket.unknown_costs ?? 0;
  }
  for (const r of convRows.results ?? []) {
    const acc = accFor(r.zone);
    acc.conversions += r.conversions;
    acc.revenue_cents += r.revenue_cents;
    acc.foreign_revenue += r.foreign_revenue;
  }

  return [...byZone.values()].sort((a, b) => a.zone.localeCompare(b.zone)).slice(0, 101);
}

export async function analyzeBidding(env: Env, campaignId: string, accountId: string, now = Date.now()): Promise<BiddingRun> {
  const campaign = await env.DB.prepare("SELECT status FROM programs WHERE id = ? AND user_id = ?")
    .bind(campaignId, accountId).first<{ status: string }>();
  if (!campaign || campaign.status !== "active") throw new BiddingError("Choose an active campaign", 409);
  const { config, revision } = await biddingSettings(env.DB, campaignId);
  if (!config.enabled) throw new BiddingError("Enable the bidding beta for this campaign first", 409);
  if (!env.AI) throw new BiddingError("Workers AI is not configured on this install", 503);
  const claimed = await env.DB.prepare(`UPDATE bidding_settings SET next_run_at = ?
    WHERE program_id = ? AND revision = ? AND next_run_at <= ?`).bind(now + 15 * 60_000, campaignId, revision, now).run();
  if (!claimed.meta.changes) throw new BiddingError("Analysis is limited to once every 15 minutes per campaign", 429);

  const to = now - config.conversion_lag_hours * 3600_000;
  const from = to - config.window_hours * 3600_000;
  const offset = timeZoneOffsetMinutes(await getAccountTimezone(env.DB, accountId), from);
  const zoneRows = await loadTieredBiddingCohort(env, campaignId, config, from, to, now, offset);
  if (zoneRows.length > 100) throw new BiddingError("Beta supports up to 100 zones per window. Shorten the analysis window.");
  const decisions = await modelDecisions(env.AI, zoneRows.map((row) => ruleDecision(row, config)));
  const result: BiddingResult = { model: BIDDING_MODEL, from, to, config, decisions };
  const run = { id: `bid_${crypto.randomUUID()}`, created_at: now, result };
  const saved = await env.DB.prepare(`INSERT INTO bidding_runs (id, program_id, revision, created_at, result)
    SELECT ?, ?, ?, ?, ? WHERE EXISTS (
      SELECT 1 FROM bidding_settings s JOIN programs p ON p.id = s.program_id
      WHERE s.program_id = ? AND s.revision = ? AND p.status = 'active' AND p.user_id = ?
    )`).bind(run.id, campaignId, revision, now, JSON.stringify(result), campaignId, revision, accountId).run();
  if (!saved.meta.changes) throw new BiddingError("Settings or campaign changed during analysis. Result discarded.", 409);
  await env.DB.prepare(`DELETE FROM bidding_runs WHERE program_id = ? AND id NOT IN (
    SELECT id FROM bidding_runs WHERE program_id = ? ORDER BY created_at DESC LIMIT 20
  )`).bind(campaignId, campaignId).run();
  return run;
}
