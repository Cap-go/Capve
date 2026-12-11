import { SUB_KEYS } from "../lib/click-context";
import { normalizePropellerTokens, withCreativeToken, type SourceToken } from "../lib/source-templates";
import { id } from "../lib/utils";
import type { Env } from "../types";
import { getClickStorageState, invalidateArchivedWaeDays } from "../lib/click-archive";
import {
  isWaeReadReady,
  queryWaeFilteredClickCost,
  resolveClickStorageMode,
  writeCostAdjustmentDataPoint,
} from "../lib/wae-clicks";

export type SourceSettingsRow = {
  traffic_source_id: string;
  user_id: string;
  template: string | null;
  tokens: string;
  api_provider: string | null;
  api_key_sealed: string | null;
  /** Long-lived Adcash Client API token. Null for other networks and until it is saved. */
  status_api_key_sealed: string | null;
  last_sync_at: number | null;
  last_sync_error: string | null;
  updated_at: number;
};

/** Public view: the API key is never returned, only whether one is stored. */
export type SourceSettings = {
  traffic_source_id: string;
  template: string | null;
  tokens: SourceToken[];
  api_provider: string | null;
  has_api_key: boolean;
  /** True when a long-lived Adcash Client API token is stored. The token is never returned. */
  has_status_api_key: boolean;
  last_sync_at: number | null;
  last_sync_error: string | null;
};

export function parseTokenJson(raw: string | null | undefined, template?: string | null): SourceToken[] {
  try {
    const value = JSON.parse(raw ?? "[]");
    if (!Array.isArray(value)) return [];
    const parsed = value as SourceToken[];
    const tokens = template === "propellerads" ? normalizePropellerTokens(parsed) : parsed;
    return withCreativeToken(tokens, template);
  } catch {
    return [];
  }
}

export function publicSettings(row: SourceSettingsRow | null, sourceId: string): SourceSettings {
  return {
    traffic_source_id: sourceId,
    template: row?.template ?? null,
    tokens: parseTokenJson(row?.tokens, row?.template),
    api_provider: row?.api_provider ?? null,
    has_api_key: Boolean(row?.api_key_sealed),
    has_status_api_key: Boolean(row?.status_api_key_sealed),
    last_sync_at: row?.last_sync_at ?? null,
    last_sync_error: row?.last_sync_error ?? null,
  };
}

export async function getSourceSettingsRow(db: D1Database, sourceId: string) {
  return db
    .prepare("SELECT * FROM traffic_source_settings WHERE traffic_source_id = ?")
    .bind(sourceId)
    .first<SourceSettingsRow>();
}

/** Tokens of a traffic source, for the click redirect. Empty when none are configured. */
export async function getSourceTokens(db: D1Database, sourceId: string): Promise<SourceToken[]> {
  const row = await db
    .prepare("SELECT tokens, template FROM traffic_source_settings WHERE traffic_source_id = ?")
    .bind(sourceId)
    .first<{ tokens: string; template: string | null }>();
  return parseTokenJson(row?.tokens, row?.template);
}

export async function upsertSourceSettings(
  db: D1Database,
  userId: string,
  sourceId: string,
  patch: {
    template?: string | null;
    tokens?: SourceToken[];
    api_provider?: string | null;
    api_key_sealed?: string | null;
    status_api_key_sealed?: string | null;
  },
): Promise<SourceSettings> {
  const current = await getSourceSettingsRow(db, sourceId);
  const template = patch.template !== undefined ? patch.template : (current?.template ?? null);
  const tokens =
    patch.tokens === undefined
      ? null
      : template === "propellerads"
        ? normalizePropellerTokens(patch.tokens)
        : patch.tokens;
  const next: SourceSettingsRow = {
    traffic_source_id: sourceId,
    user_id: userId,
    template,
    tokens: tokens !== null ? JSON.stringify(tokens) : (current?.tokens ?? "[]"),
    api_provider:
      patch.api_provider !== undefined ? patch.api_provider : (current?.api_provider ?? null),
    api_key_sealed:
      patch.api_key_sealed !== undefined ? patch.api_key_sealed : (current?.api_key_sealed ?? null),
    status_api_key_sealed:
      patch.status_api_key_sealed !== undefined
        ? patch.status_api_key_sealed
        : (current?.status_api_key_sealed ?? null),
    last_sync_at: current?.last_sync_at ?? null,
    last_sync_error: current?.last_sync_error ?? null,
    updated_at: Date.now(),
  };
  await db
    .prepare(
      `INSERT INTO traffic_source_settings
       (traffic_source_id, user_id, template, tokens, api_provider, api_key_sealed, status_api_key_sealed, last_sync_at, last_sync_error, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(traffic_source_id) DO UPDATE SET
         template = excluded.template, tokens = excluded.tokens, api_provider = excluded.api_provider,
         api_key_sealed = excluded.api_key_sealed, status_api_key_sealed = excluded.status_api_key_sealed,
         updated_at = excluded.updated_at`,
    )
    .bind(
      next.traffic_source_id,
      next.user_id,
      next.template,
      next.tokens,
      next.api_provider,
      next.api_key_sealed,
      next.status_api_key_sealed,
      next.last_sync_at,
      next.last_sync_error,
      next.updated_at,
    )
    .run();
  return publicSettings(next, sourceId);
}

export async function recordSyncResult(
  db: D1Database,
  sourceId: string,
  error: string | null,
): Promise<void> {
  await db
    .prepare(
      "UPDATE traffic_source_settings SET last_sync_at = ?, last_sync_error = ? WHERE traffic_source_id = ?",
    )
    .bind(Date.now(), error, sourceId)
    .run();
}

/**
 * Sources the hourly job should sync: a non-empty cost provider and a non-empty
 * stored key. No user filter, no mapping requirement, and no “already synced”
 * filter — a source that has never synced is included. Spend with no campaign
 * link is still spread onto clicks.
 */
export async function listCostApiSources(db: D1Database) {
  const { results } = await db
    .prepare(
      `SELECT s.* FROM traffic_source_settings s
       WHERE s.api_provider IS NOT NULL AND TRIM(s.api_provider) != ''
         AND s.api_key_sealed IS NOT NULL AND TRIM(s.api_key_sealed) != ''
       ORDER BY s.traffic_source_id`,
    )
    .all<SourceSettingsRow>();
  return results ?? [];
}

// ---------------------------------------------------------------------------
// Cost updates
// ---------------------------------------------------------------------------

/** Click columns a cost update can be filtered on. */
export const COST_FILTER_DIMS = [...SUB_KEYS, "country", "external_id"] as const;
export type CostFilterDim = (typeof COST_FILTER_DIMS)[number];

export function isCostFilterDim(value: unknown): value is CostFilterDim {
  return typeof value === "string" && (COST_FILTER_DIMS as readonly string[]).includes(value);
}

export type CostFilter = { dim: CostFilterDim; value: string };

export type CostUpdate = {
  id: string;
  user_id: string;
  program_id: string | null;
  traffic_source_id: string | null;
  from_ms: number;
  to_ms: number;
  filter_dim: string | null;
  filter_value: string | null;
  total_cents: number;
  clicks_updated: number;
  origin: "manual" | "api";
  created_at: number;
};

/**
 * Sets the cost of all matching clicks so they sum to `totalCents` exactly: every click gets
 * floor(total / n) cents and the first `total mod n` clicks (by time) one cent more.
 *
 * This overwrites `clicks.cost_cents` (it does not add), so re-running a sync for the same day
 * is idempotent. Reports already prefer per-click `cost_cents` over the source's default cost,
 * so cost, profit, ROI and CPC follow without report changes. Clicks outside the range or
 * filter keep their cost.
 */
export async function applyCostUpdate(
  db: D1Database,
  input: {
    userId: string;
    /** One campaign, or every campaign of the user that uses `trafficSourceId`. */
    programId?: string;
    trafficSourceId?: string | null;
    from: number;
    to: number;
    filters?: CostFilter[];
    totalCents: number;
    origin?: "manual" | "api";
  },
  env?: Partial<Env>,
): Promise<CostUpdate> {
  const filters = input.filters ?? [];
  const now = Date.now();
  let updated = 0;
  const scope = input.programId
    ? { sql: "program_id = ?", binds: [input.programId] }
    : input.trafficSourceId
      ? {
          sql: "program_id IN (SELECT id FROM programs WHERE user_id = ? AND traffic_source_id = ?)",
          binds: [input.userId, input.trafficSourceId],
        }
      : null;
  if (scope) {
    const waeActive = Boolean(
      env &&
        resolveClickStorageMode(env as Env) === "wae" &&
        env.CLICKS_AE &&
        isWaeReadReady(env as Env),
    );
    const storageState = waeActive ? await getClickStorageState(db) : null;
    const cutoverAt = storageState?.cutover_at ?? null;
    const useTieredUpdate = waeActive && cutoverAt != null && input.to >= cutoverAt;

    if (useTieredUpdate && cutoverAt != null) {
      // Partition [input.from, input.to] cleanly around cutover_at so materialized clk_w_ rows
      // in D1 never shadow post-cutover WAE cost adjustments, and support multi-filter conjunctions.
      const d1To = Math.min(input.to, cutoverAt - 1);
      const waeFrom = Math.max(input.from, cutoverAt);

      let d1Count = 0;
      let d1Where = "";
      let d1Binds: Array<string | number> = [];
      if (d1To >= input.from) {
        d1Where = [
          scope.sql,
          "created_at >= ?",
          "created_at <= ?",
          "is_bot = 0",
          "substr(id, 1, 6) != 'clk_w_'",
          ...filters.map((f) => `${f.dim} = ?`),
        ].join(" AND ");
        d1Binds = [...scope.binds, input.from, d1To, ...filters.map((f) => f.value)];
        const count = await db
          .prepare(`SELECT COUNT(*) AS n FROM clicks WHERE ${d1Where}`)
          .bind(...d1Binds)
          .first<{ n: number }>();
        d1Count = count?.n ?? 0;
      }

      let targetProgramIds: string[] = [];
      if (input.programId) {
        targetProgramIds = [input.programId];
      } else if (input.trafficSourceId) {
        const res = await db
          .prepare("SELECT id FROM programs WHERE user_id = ? AND traffic_source_id = ?")
          .bind(input.userId, input.trafficSourceId)
          .all<{ id: string }>();
        targetProgramIds = (res.results ?? []).map((r) => r.id);
      }

      const waeEntries: Array<{ pid: string; humans: number; existingCost: number }> = [];
      if (waeFrom <= input.to && targetProgramIds.length > 0) {
        const queried = await Promise.all(
          targetProgramIds.map(async (pid) => ({
            pid,
            ...(await queryWaeFilteredClickCost(env as Env, pid, waeFrom, input.to, filters)),
          })),
        );
        for (const item of queried) {
          if (item.humans > 0) {
            waeEntries.push(item);
          }
        }
      }

      const waeHumans = waeEntries.reduce((sum, e) => sum + e.humans, 0);
      const totalHumans = d1Count + waeHumans;
      updated = totalHumans;

      if (totalHumans > 0) {
        const d1TargetCents = Math.round((input.totalCents * d1Count) / totalHumans);
        const waeTargetTotalCents = input.totalCents - d1TargetCents;

        if (d1Count > 0) {
          const base = Math.floor(d1TargetCents / d1Count);
          const remainder = d1TargetCents - base * d1Count;
          await db
            .prepare(
              `WITH matched AS (
                 SELECT id, ROW_NUMBER() OVER (ORDER BY created_at, id) AS rn FROM clicks WHERE ${d1Where}
               )
               UPDATE clicks SET cost_cents = ? + CASE
                 WHEN (SELECT rn FROM matched WHERE matched.id = clicks.id) <= ? THEN 1 ELSE 0 END
               WHERE id IN (SELECT id FROM matched)`,
            )
            .bind(...d1Binds, base, remainder)
            .run();
        }

        if (waeHumans > 0 && env?.CLICKS_AE) {
          const anchorMs = Math.floor((waeFrom + input.to) / 2);
          type AdjFilterKey =
            | "country"
            | "device_type"
            | "os"
            | "browser"
            | "sub1"
            | "sub2"
            | "sub3"
            | "sub4"
            | "sub5"
            | "sub6"
            | "sub7"
            | "sub8"
            | "sub9"
            | "sub10";
          const allowedFilterDims = new Set<string>([
            "country",
            "device_type",
            "os",
            "browser",
            "sub1",
            "sub2",
            "sub3",
            "sub4",
            "sub5",
            "sub6",
            "sub7",
            "sub8",
            "sub9",
            "sub10",
          ]);
          const filterFields: Partial<Record<AdjFilterKey, string>> = {};
          for (const f of filters) {
            if (allowedFilterDims.has(f.dim)) {
              filterFields[f.dim as AdjFilterKey] = f.value;
            }
          }
          const adjustedProgramIds: string[] = [];
          for (const entry of waeEntries) {
            const targetCents = (waeTargetTotalCents * entry.humans) / waeHumans;
            const deltaCents = targetCents - entry.existingCost;
            if (Math.abs(deltaCents) > 0.0001) {
              writeCostAdjustmentDataPoint(env.CLICKS_AE, {
                program_id: entry.pid,
                created_at: anchorMs,
                delta_cost_cents: deltaCents,
                ...filterFields,
              });
              adjustedProgramIds.push(entry.pid);
            }
          }
          if (adjustedProgramIds.length > 0) {
            await invalidateArchivedWaeDays(db, adjustedProgramIds, waeFrom, input.to, env, now);
          }
        }
      }
    } else {
      const where = [
        scope.sql,
        "created_at >= ?",
        "created_at <= ?",
        // Bot clicks carry no cost in reports: spread the spend over human clicks only.
        "is_bot = 0",
        ...filters.map((f) => `${f.dim} = ?`),
      ].join(" AND ");
      const binds = [...scope.binds, input.from, input.to, ...filters.map((f) => f.value)];

      const count = await db
        .prepare(`SELECT COUNT(*) AS n FROM clicks WHERE ${where}`)
        .bind(...binds)
        .first<{ n: number }>();
      updated = count?.n ?? 0;
      if (updated > 0) {
        const base = Math.floor(input.totalCents / updated);
        const remainder = input.totalCents - base * updated;
        await db
          .prepare(
            `WITH matched AS (
               SELECT id, ROW_NUMBER() OVER (ORDER BY created_at, id) AS rn FROM clicks WHERE ${where}
             )
             UPDATE clicks SET cost_cents = ? + CASE
               WHEN (SELECT rn FROM matched WHERE matched.id = clicks.id) <= ? THEN 1 ELSE 0 END
             WHERE id IN (SELECT id FROM matched)`,
          )
          .bind(...binds, base, remainder)
          .run();
      }
    }
  }

  const filterDim = filters.map((f) => f.dim).join(",") || null;
  const filterValue = filters.map((f) => f.value).join(",") || null;
  const log: CostUpdate = {
    id: id("cst"),
    user_id: input.userId,
    program_id: input.programId ?? null,
    traffic_source_id: input.trafficSourceId ?? null,
    from_ms: input.from,
    to_ms: input.to,
    filter_dim: filterDim,
    filter_value: filterValue,
    total_cents: input.totalCents,
    clicks_updated: updated,
    origin: input.origin ?? "manual",
    created_at: now,
  };
  await db
    .prepare(
      `INSERT INTO cost_updates
       (id, user_id, program_id, traffic_source_id, from_ms, to_ms, filter_dim, filter_value, total_cents, clicks_updated, origin, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      log.id,
      log.user_id,
      log.program_id,
      log.traffic_source_id,
      log.from_ms,
      log.to_ms,
      log.filter_dim,
      log.filter_value,
      log.total_cents,
      log.clicks_updated,
      log.origin,
      log.created_at,
    )
    .run();
  return log;
}

/** Cost updates of a campaign, plus source-wide syncs of its traffic source. */
export async function listCostUpdates(
  db: D1Database,
  userId: string,
  programId: string,
  trafficSourceId: string | null,
  limit = 50,
): Promise<CostUpdate[]> {
  const { results } = await db
    .prepare(
      `SELECT * FROM cost_updates
       WHERE user_id = ? AND (program_id = ? OR (program_id IS NULL AND traffic_source_id = ?))
       ORDER BY created_at DESC LIMIT ?`,
    )
    .bind(userId, programId, trafficSourceId, limit)
    .all<CostUpdate>();
  return results ?? [];
}
