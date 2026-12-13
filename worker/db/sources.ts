import { HTTPException } from "hono/http-exception";
import { costFence, spendBusy, withCostLease } from "../lib/wae-cost-lease";
import { enqueueAdjustments, serializeCostUpdate, type CostScope, type CostWriteBudget } from "../lib/wae-cost-batches";
import { SUB_KEYS } from "../lib/click-context";
import { normalizePropellerTokens, withCreativeToken, type SourceToken } from "../lib/source-templates";
import { id } from "../lib/utils";
import type { Env } from "../types";
import {
  applyArchivedR2CostUpdate,
  getGzipJson,
  putGzipJson,
  fallbackSpendInvalidations,
  loadArchivedR2CostMatches,
  overlapsFinalSnapshot,
  firstRefreshableWaeDay,
  utcDayString,
  utcDayStartMs,
  type ArchiveDayRow,
} from "../lib/click-archive";
import { hasTieredClickStorage, loadTieredClickPlan, type TimeInterval } from "../lib/click-query";
import {
  DEFAULT_HOT_DAYS,
  MAX_WAE_COST_WRITES_PER_INVOCATION,
  costSlices,
  queryWaeCostGroupsForAdjustment,
  resolveClickStorageMode,
  type WaeCostAdjustmentGroup,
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
  delayed?: number;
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
    last_sync_error: [row?.last_sync_error, row?.delayed && "Spend processing delayed. Retrying automatically."]
      .filter(Boolean).join(" ") || null,
  };
}

export async function getSourceSettingsRow(db: D1Database, sourceId: string) {
  return db
    .prepare(`SELECT s.*, EXISTS (SELECT 1 FROM source_cost_jobs j
        WHERE j.source_id = s.traffic_source_id AND j.delayed = 1) AS delayed
      FROM traffic_source_settings s WHERE traffic_source_id = ?`)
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
    delayed: current?.delayed,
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
  pending_adjustments?: number;
  incomplete_adjustments?: number;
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
    jobId?: string;
  },
  env?: Partial<Env>,
  budget: CostWriteBudget = { remaining: MAX_WAE_COST_WRITES_PER_INVOCATION },
): Promise<CostUpdate> {
  const run = async (lease?: string) => {
    if (input.jobId && !await db.prepare("SELECT 1 FROM source_cost_jobs WHERE id = ?")
      .bind(input.jobId).first()) throw new Error("Spend job superseded");
    if (!env?.CLICKS_ARCHIVE) return applyCostUpdateLocked(db, input, env, budget, lease);
    // Register before planning. An archive that publishes first will be in the plan.
    // Otherwise invalidate its snapshot and block new snapshots until the write finishes.
    const token = crypto.randomUUID();
    // Acquire the range in one statement. Exact filters on the same dimension
    // with different values prove the replacements cannot touch the same click.
    const now = Date.now();
    const [guard] = await db.batch([
      db.prepare(`INSERT INTO click_archive_guards
        (token, account_id, program_id, from_ms, to_ms, kind, expires_at, source_id, filters)
        SELECT ?1, ?2, ?3, ?4, ?5, 'cost', ?6, ?7, ?8
        WHERE NOT EXISTS (
          SELECT 1 FROM click_archive_guards g
          WHERE g.kind = 'cost' AND g.account_id = ?2 AND g.expires_at > ?9
            AND g.from_ms <= ?5 AND g.to_ms >= ?4
            AND (g.program_id IS NULL OR ?3 IS NULL OR g.program_id = ?3)
            AND (g.source_id IS NULL OR ?7 IS NULL OR g.source_id = ?7)
            AND NOT EXISTS (SELECT 1 FROM json_each(g.filters) a JOIN json_each(?8) b
              ON json_extract(a.value, '$.dim') = json_extract(b.value, '$.dim')
              AND json_extract(a.value, '$.value') != json_extract(b.value, '$.value'))
        )`)
        .bind(token, input.userId, input.programId ?? null, input.from, input.to, now + 16 * 60_000,
          input.programId ? null : input.trafficSourceId ?? null, JSON.stringify(input.filters ?? []), now),
      db.prepare(`UPDATE click_archive_guards SET dirty = 1
        WHERE kind = 'archive' AND account_id = ? AND (? IS NULL OR program_id = ?)
          AND from_ms <= ? AND to_ms >= ?
          AND EXISTS (SELECT 1 FROM click_archive_guards WHERE token = ?)`)
        .bind(input.userId, input.programId ?? null, input.programId ?? null, input.to, input.from, token),
    ]);
    if (!guard!.meta.changes) spendBusy();
    try {
      return await applyCostUpdateLocked(db, input, env, budget, lease);
    } finally {
      await db.prepare("DELETE FROM click_archive_guards WHERE token = ?").bind(token).run();
    }
  };
  const fullEnv = { ...env, DB: db } as Env;
  return resolveClickStorageMode(fullEnv) === "wae" ? serializeCostUpdate(fullEnv, input, run) : run();
}

async function applyCostUpdateLocked(
  db: D1Database,
  input: Parameters<typeof applyCostUpdate>[1],
  env: Partial<Env> | undefined,
  budget: CostWriteBudget,
  lease?: string,
): Promise<CostUpdate> {
  const filters = input.filters ?? [];
  const now = Date.now();
  let updated = 0;
  const updateId = id("cst");
  let pending = 0;
  let logged = false;
  function auditRow(): CostUpdate {
    const filterDim = filters.map((f) => f.dim).join(",") || null;
    const filterValue = filters.map((f) => f.value).join(",") || null;
    const log: CostUpdate = {
      id: updateId,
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
    return log;
  }
  const scope = input.programId
    ? { sql: "program_id = ?", binds: [input.programId] }
    : input.trafficSourceId
      ? {
          sql: "program_id IN (SELECT id FROM programs WHERE user_id = ? AND traffic_source_id = ?)",
          binds: [input.userId, input.trafficSourceId],
        }
      : null;
  if (scope) {
    const fullEnv = env ? ({ ...env, DB: db } as Env) : undefined;
    const useTieredUpdate = Boolean(fullEnv && hasTieredClickStorage(fullEnv));

    if (useTieredUpdate && fullEnv) {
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

      if (targetProgramIds.length > 0) {
        const programBounds = new Map<string, TimeInterval | null>();
        for (const pid of targetProgramIds) {
          programBounds.set(pid, { from: input.from, to: input.to });
        }
        const plan = await loadTieredClickPlan(fullEnv, targetProgramIds, programBounds, {
          from: input.from,
          to: input.to,
          now,
        });

        // Reject the whole replacement before changing any tier. Invalidating the
        // last eligible export would leave no later cron run to publish the edit.
        const cutover = plan.state.cutover_at;
        if (fullEnv.CLICKS_ARCHIVE && plan.mode === "wae" && cutover != null && targetProgramIds.some(pid => {
          const part = plan.byProgram.get(pid);
          return part?.waeRanges.some(range => overlapsFinalSnapshot(range.from, range.to, now))
            || part?.d1Ranges.some(range => !range.samplesOnly && range.to >= cutover
              && overlapsFinalSnapshot(Math.max(range.from, cutover), range.to, now));
        })) {
          throw new HTTPException(409, { message: "The final click archive is being published. Retry the spend update after 01:00 UTC." });
        }

        // Fast path: when no R2-archived days or WAE slices overlap this range, run a single
        // scoped D1 update directly (avoids per-program round-trips and WAE invalidation).
        if (!plan.hasNonD1Data && plan.mode !== "wae") {
          const where = [
            scope.sql,
            "created_at >= ?",
            "created_at <= ?",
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
        } else {
        const d1FilterSql = filters.map((f) => `${f.dim} = ?`);
        const d1FilterVals = filters.map((f) => f.value);
        const excludeWaeSql = plan.excludeMaterializedWae ? "substr(id, 1, 6) != 'clk_w_'" : null;

        // 1. Count matching human clicks across R2-archived days in bounded memory and fail
        //    loudly if any manifest part is missing (before any tier is mutated).
        const allR2Days: ArchiveDayRow[] = [];
        for (const pid of targetProgramIds) {
          const part = plan.byProgram.get(pid);
          if (part && part.r2Days.length > 0) allR2Days.push(...part.r2Days);
        }
        const r2Loaded = await loadArchivedR2CostMatches(
          fullEnv,
          allR2Days,
          input.from,
          input.to,
          filters,
        );
        const r2Humans = r2Loaded.totalMatched;

        // Freeze the observed groups before computing the global denominator.
        // Spill full pages to R2 so the second pass sees exactly the same traffic.
        const pages: string[] = [];
        let buffer: Entry[] = [];
        let waeHumans = 0;
        const shares = new Map<string, { pid: string; day: string; humans: number }>();
        const bucket = fullEnv.CLICKS_ARCHIVE!;
        const spill = async () => {
          const key = `work/cost/${updateId}/${pages.length}.json.gz`;
          pages.push(key);
          // Register before uploading. A terminated Worker cannot run finally.
          await db.prepare(`INSERT INTO wae_generation_cleanup VALUES (?, ?, ?)
            ON CONFLICT(rollup_key) DO UPDATE SET raw_keys_json = excluded.raw_keys_json`)
            .bind(pages[0], JSON.stringify(pages.slice(1)), now + 86_400_000).run();
          await putGzipJson(bucket, key, buffer);
          buffer = [];
        };
        let journaled = false;
        try {
          for (const pid of targetProgramIds) {
            for (const range of plan.byProgram.get(pid)?.waeRanges ?? []) {
              for await (const slice of costSlices(range.from, range.to, (from, to) =>
                queryWaeCostGroupsForAdjustment(fullEnv, pid, from, to, filters))) {
                for (const group of slice.value) {
                  if (group.humans <= 0) continue;
                  waeHumans += group.humans;
                  const day = utcDayString(group.hour_mid_ms);
                  const key = day + pid;
                  const share = shares.get(key) ?? { pid, day, humans: 0 };
                  share.humans += group.humans;
                  shares.set(key, share);
                  buffer.push({ pid, group });
                  if (buffer.length === 2000) await spill();
                }
              }
            }
          }

          if (pages.length && buffer.length) await spill();

          // 3. Count matching human clicks in unarchived D1 slices RIGHT before writing (with zero
          //    remote I/O between count and update) and cap each slice with `created_at <= snapshotTs`
          //    and `LIMIT slice.count` so concurrent arrivals cannot inflate the written total.
          const d1SnapshotTs = Math.min(input.to, Date.now());
          const d1Slices: Array<{ pid: string; from: number; to: number; count: number }> = [];
          for (const pid of targetProgramIds) {
            const part = plan.byProgram.get(pid);
            if (!part) continue;
            for (const range of part.d1Ranges) {
              if (range.samplesOnly) continue;
              const sliceTo = Math.min(range.to, d1SnapshotTs);
              if (sliceTo < range.from) continue;
              const conds = [
                "program_id = ?",
                "created_at >= ?",
                "created_at <= ?",
                "is_bot = 0",
                ...(excludeWaeSql ? [excludeWaeSql] : []), "COALESCE(user_agent, '') != 'Capve Funnel Test'",
                ...d1FilterSql,
              ];
              const count = await db
                .prepare(`SELECT COUNT(*) AS n FROM clicks WHERE ${conds.join(" AND ")}`)
                .bind(pid, range.from, sliceTo, ...d1FilterVals)
                .first<{ n: number }>();
              const n = count?.n ?? 0;
              if (n > 0) {
                d1Slices.push({ pid, from: range.from, to: sliceTo, count: n });
              }
            }
          }
          const d1Count = d1Slices.reduce((sum, s) => sum + s.count, 0);

          const totalHumans = d1Count + r2Humans + waeHumans;
          updated = totalHumans;

          if (totalHumans > 0) {
            const d1TargetCents =
              d1Count > 0 ? Math.round((input.totalCents * d1Count) / totalHumans) : 0;
            const remainingAfterD1 = input.totalCents - d1TargetCents;
            const r2TargetCents =
              r2Humans > 0
                ? waeHumans > 0
                  ? Math.round((remainingAfterD1 * r2Humans) / (r2Humans + waeHumans))
                  : remainingAfterD1
                : 0;
            const waeTargetTotalCents = remainingAfterD1 - r2TargetCents;

            // Apply writes in safest recoverable order: R2 (idempotent per-day rewrite with CAS) ->
            // D1 (single atomic db.batch across all slices) -> durable WAE batches.
            if (r2Humans > 0) {
              await applyArchivedR2CostUpdate(fullEnv, r2Loaded.days, r2TargetCents, undefined, undefined,
                lease ? () => costFence(db, input.userId, lease, input.jobId) : undefined);
            }

            if (d1Count > 0) {
              let remCents = d1TargetCents;
              let remCount = d1Count;
              const d1Stmts: D1PreparedStatement[] = [];
              for (const slice of d1Slices) {
                const sliceTarget =
                  slice.count === remCount
                    ? remCents
                    : Math.round((remCents * slice.count) / remCount);
                remCents -= sliceTarget;
                remCount -= slice.count;
                const base = Math.floor(sliceTarget / slice.count);
                const remainder = sliceTarget - base * slice.count;
                const conds = [
                  "program_id = ?",
                  "created_at >= ?",
                  "created_at <= ?",
                  "is_bot = 0",
                  ...(excludeWaeSql ? [excludeWaeSql] : []), "COALESCE(user_agent, '') != 'Capve Funnel Test'",
                  ...d1FilterSql,
                ].join(" AND ");
                d1Stmts.push(
                  db
                    .prepare(
                      `WITH matched AS (
                         SELECT id, ROW_NUMBER() OVER (ORDER BY created_at, id) AS rn
                         FROM clicks
                         WHERE ${conds}
                         ORDER BY created_at, id
                         LIMIT ?
                       )
                       UPDATE clicks SET cost_cents = ? + CASE
                         WHEN (SELECT rn FROM matched WHERE matched.id = clicks.id) <= ? THEN 1 ELSE 0 END
                       WHERE id IN (SELECT id FROM matched)`,
                    )
                    .bind(slice.pid, slice.from, slice.to, ...d1FilterVals, slice.count, base, remainder),
                );
              }
              if (d1Stmts.length > 0) {
                if (plan.mode === "wae") {
                  d1Stmts.push(...fallbackSpendInvalidations(db, d1Slices, now));
                }
                if (lease) d1Stmts.unshift(costFence(db, input.userId, lease, input.jobId));
                await db.batch(d1Stmts);
              }
            }

            if (waeHumans && fullEnv.CLICKS_AE) {
              const scope = { ...input, updateId };
              const jobCleanup = input.jobId
                ? [db.prepare("DELETE FROM source_cost_jobs WHERE id = ?").bind(input.jobId)]
                : [];
              if (pages.length) {
                if (!lease) throw new Error("Missing spend lease");
                const allocation = { scope, pages, waeTargetTotalCents, waeHumans, shares: [...shares.values()] };
                // The journal owns all pages once this batch commits. A lost
                // response must never cause finally to delete recoverable data.
                // Deleting source_cost_jobs in the same batch prevents a retry
                // from allocating the same job twice if finishAllocation fails.
                journaled = true;
                await db.batch([
                  costFence(db, input.userId, lease, input.jobId),
                  insertCostLog(db, auditRow()),
                  db.prepare("INSERT INTO wae_cost_plans(account_id, update_id, allocation) VALUES (?, ?, ?)")
                    .bind(input.userId, updateId, JSON.stringify(allocation)),
                  db.prepare("DELETE FROM wae_generation_cleanup WHERE rollup_key = ?").bind(pages[0]),
                  ...jobCleanup,
                ]);
                logged = true;
                pending = await finishAllocation(fullEnv, allocation, lease, budget, 0);
              } else {
                pending = await enqueueAdjustments(fullEnv, { ...scope, lease },
                  allocatePage(buffer, waeTargetTotalCents, waeHumans), budget, [
                    insertCostLog(db, auditRow()),
                    ...jobCleanup,
                  ]);
                logged = true;
              }
            }
          }
        } finally {
          if (pages.length && !journaled) {
            try {
              for (let i = 0; i < pages.length; i += 1000) await bucket.delete(pages.slice(i, i + 1000));
              await db.prepare("DELETE FROM wae_generation_cleanup WHERE rollup_key = ?").bind(pages[0]).run();
            } catch {
              console.warn("[cost] Staging cleanup deferred", updateId);
            }
          }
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

  const log = auditRow();
  if (!logged) {
    if (input.jobId) {
      await db.batch([
        ...(lease ? [costFence(db, input.userId, lease, input.jobId)] : []),
        insertCostLog(db, log),
        db.prepare("DELETE FROM source_cost_jobs WHERE id = ?").bind(input.jobId),
      ]);
    } else {
      await insertCostLog(db, log).run();
    }
  }
  return pending ? { ...log, pending_adjustments: pending } : log;
}

function insertCostLog(db: D1Database, log: CostUpdate) {
  return db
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
    );
}

type Entry = { pid: string; group: WaeCostAdjustmentGroup };
type Allocation = {
  scope: CostScope & { updateId: string };
  pages: string[];
  waeTargetTotalCents: number;
  waeHumans: number;
  shares: { pid: string; day: string; humans: number }[];
};

function allocatePage(page: Entry[], waeTargetTotalCents: number, waeHumans: number) {
  const pendingWaeWrites: Parameters<typeof enqueueAdjustments>[2] = [];
  for (const { pid, group } of page) {
    const targetCents = (waeTargetTotalCents * group.humans) / waeHumans;
    const deltaCents = targetCents - group.existing_cost;
    if (Math.abs(deltaCents) > 0.0001 || group.unknown_costs > 0) {
      pendingWaeWrites.push({
        program_id: pid,
        created_at: group.hour_mid_ms,
        delta_cost_cents: deltaCents,
        resolved_unknown_costs: group.unknown_costs,
        affiliate_id: group.affiliate_id,
        offer_id: group.offer_id,
        lander_id: group.lander_id,
        path_id: group.path_id,
        traffic_source_id: group.traffic_source_id,
        creative_id: group.creative_id,
        country: group.country,
        device_type: group.device_type,
        os: group.os,
        browser: group.browser,
        sub1: group.sub1,
        sub2: group.sub2,
        sub3: group.sub3,
        sub4: group.sub4,
        sub5: group.sub5,
        packed_subs: group.packed_subs,
        packed_geo: group.packed_geo,
        asn: group.asn ?? 0,
        external_id: group.external_id || null,
        ip: group.ip ?? null,
        user_agent: group.user_agent ?? null,
        is_unique: group.is_unique,
      });
    }
  }
  return pendingWaeWrites;
}

async function finishAllocation(env: Env, plan: Allocation, lease: string, budget: CostWriteBudget, start: number) {
  const { pages, scope, waeTargetTotalCents, waeHumans } = plan;
  const bucket = env.CLICKS_ARCHIVE!;
  const first = firstRefreshableWaeDay(Date.now());
  const expired = plan.shares.filter(share => share.day < first);
  const touchesOldest = plan.shares.some(share => share.day === first);
  const oldest = utcDayStartMs(first);
  // A snapshot can still publish on either side of midnight. Do not race it.
  const checkWindow = () => {
    const now = Date.now();
    if (firstRefreshableWaeDay(now) !== first || (touchesOldest && overlapsFinalSnapshot(oldest, oldest, now))) spendBusy();
  };
  let pending = 0;
  for (let i = expired.length === plan.shares.length ? pages.length : start; i < pages.length; i++) {
    const page = await getGzipJson<Entry[]>(bucket, pages[i]!);
    if (!page) throw new Error("Missing spend allocation page");
    // Advance in the same transaction as each ledger delta. After acceptance
    // the job may be superseded, but its frozen replacement must finish first.
    checkWindow();
    const live = expired.length ? page.filter(({ group }) => utcDayString(group.hour_mid_ms) >= first) : page;
    pending += await enqueueAdjustments(env, { ...scope, jobId: undefined, lease },
      allocatePage(live, waeTargetTotalCents, waeHumans), budget, [
        env.DB.prepare("UPDATE wae_cost_plans SET next_page = ? WHERE update_id = ?").bind(i + 1, scope.updateId),
      ]);
  }
  checkWindow();
  // Transfer the whole day, including previously committed pages that the
  // final snapshot might have missed. Replacing the total is idempotent.
  const repairs = expired.map(({ pid, day, humans }) => [pid, day, waeTargetTotalCents * humans / waeHumans]);
  await env.DB.batch([
    costFence(env.DB, scope.userId, lease),
    env.DB.prepare(`INSERT INTO wae_cost_archive_repairs(update_id, program_id, day, filters, cents)
      SELECT ?, json_extract(value,'$[0]'), json_extract(value,'$[1]'), ?, json_extract(value,'$[2]')
      FROM json_each(?)`).bind(scope.updateId, JSON.stringify(scope.filters ?? []), JSON.stringify(repairs)),
    env.DB.prepare("INSERT INTO wae_generation_cleanup VALUES (?, ?, ?)").bind(pages[0], JSON.stringify(pages.slice(1)), Date.now() + 86_400_000),
    env.DB.prepare("DELETE FROM wae_cost_plans WHERE update_id = ?").bind(scope.updateId),
  ]);
  try {
    for (let i = 0; i < pages.length; i += 1000) await bucket.delete(pages.slice(i, i + 1000));
    await env.DB.prepare("DELETE FROM wae_generation_cleanup WHERE rollup_key = ?").bind(pages[0]).run();
  } catch {
    console.warn("[cost] Staging cleanup deferred", scope.updateId);
  }
  return pending + repairs.length;
}

// An expired plan can no longer be reconciled by the live snapshot cron.
// Retry one partition at a time without blocking unrelated campaigns or days.
export async function resumeArchivedAllocation(env: Env) {
  const now = Date.now();
  const repair = await env.DB.prepare(`SELECT r.*, u.user_id, u.from_ms, u.to_ms FROM wae_cost_archive_repairs r
    JOIN cost_updates u ON u.id = r.update_id WHERE r.terminal_reason IS NULL AND r.retry_at <= ?
    AND NOT EXISTS (SELECT 1 FROM wae_cost_leases l WHERE l.account_id = u.user_id AND l.expires_at > ?)
    ORDER BY r.retry_at LIMIT 1`).bind(now, now).first<{
      user_id: string; program_id: string; day: string; update_id: string; from_ms: number; to_ms: number;
      filters: string; cents: number;
    }>();
  if (!repair) return;
  const key = [repair.update_id, repair.program_id, repair.day];
  try {
    await withCostLease(env.DB, repair.user_id, async lease => {
      const row = await env.DB.prepare(`SELECT a.* FROM click_archive_days a
        JOIN wae_cost_archive_repairs r ON a.program_id = r.program_id AND a.day = r.day
        WHERE r.update_id = ? AND r.program_id = ? AND r.day = ? AND r.terminal_reason IS NULL AND a.source = 'wae'`)
        .bind(...key).first<ArchiveDayRow>();
      if (!row) {
        // Past the 90-day retention window + 1-day final-snapshot grace period, no archive can ever appear.
        // Mark terminal so newer spend edits are not blocked indefinitely by 409.
        if (Date.now() >= utcDayStartMs(repair.day) + (DEFAULT_HOT_DAYS + 1) * 86_400_000) {
          await env.DB.batch([
            costFence(env.DB, repair.user_id, lease),
            env.DB.prepare(
              "UPDATE wae_cost_archive_repairs SET terminal_reason = 'missing_archive' WHERE update_id = ? AND program_id = ? AND day = ?",
            ).bind(...key),
          ]);
          console.warn("[cost] Expired allocation marked incomplete (missing_archive)", key);
          return;
        }
        throw new Error("Missing expired spend archive");
      }
      const matches = await loadArchivedR2CostMatches(env, [row], repair.from_ms, repair.to_ms,
        JSON.parse(repair.filters), true);
      if (!matches.totalMatched) {
        // A finalized archive past the refresh window with zero signed observations for a sampled cohort
        // cannot gain observations on retry. Mark terminal so future replacements can proceed.
        if (!row.needs_refresh && repair.day < firstRefreshableWaeDay(Date.now())) {
          await env.DB.batch([
            costFence(env.DB, repair.user_id, lease),
            env.DB.prepare(
              "UPDATE wae_cost_archive_repairs SET terminal_reason = 'no_matching_clicks' WHERE update_id = ? AND program_id = ? AND day = ?",
            ).bind(...key),
          ]);
          console.warn("[cost] Expired allocation marked incomplete (no_matching_clicks)", key);
          return;
        }
        throw new Error("No matching archived signed clicks");
      }
      await applyArchivedR2CostUpdate(env, matches.days, repair.cents, undefined, undefined,
        () => costFence(env.DB, repair.user_id, lease));
      await env.DB.batch([
        costFence(env.DB, repair.user_id, lease),
        env.DB.prepare("DELETE FROM wae_cost_archive_repairs WHERE update_id = ? AND program_id = ? AND day = ?").bind(...key),
      ]);
    }, true);
  } catch (error) {
    await env.DB.prepare("UPDATE wae_cost_archive_repairs SET retry_at = ? WHERE update_id = ? AND program_id = ? AND day = ? AND terminal_reason IS NULL")
      .bind(Date.now() + 3_600_000, ...key).run();
    console.error("[cost] Expired allocation repair deferred", key, error);
  }
}

export async function resumeCostAllocation(env: Env, budget: CostWriteBudget) {
  const row = await env.DB.prepare(`SELECT account_id, update_id FROM wae_cost_plans p WHERE retry_at <= ?
    AND NOT EXISTS (SELECT 1 FROM wae_cost_leases l WHERE l.account_id = p.account_id AND expires_at > ?)
    ORDER BY retry_at LIMIT 1`).bind(Date.now(), Date.now()).first<{ account_id: string; update_id: string }>();
  if (!row) return;
  try {
    await withCostLease(env.DB, row.account_id, async lease => {
      const saved = await env.DB.prepare("SELECT allocation, next_page FROM wae_cost_plans WHERE update_id = ?")
        .bind(row.update_id).first<{ allocation: string; next_page: number }>();
      if (saved) await finishAllocation(env, JSON.parse(saved.allocation), lease, budget, saved.next_page);
    }, true);
  } catch (error) {
    await env.DB.prepare("UPDATE wae_cost_plans SET retry_at = ? WHERE update_id = ?")
      .bind(Date.now() + 60_000, row.update_id).run();
    console.error("[cost] Allocation recovery deferred", row.update_id, error);
  }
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
      `SELECT u.*, (SELECT SUM(points) FROM (
          SELECT points FROM wae_cost_batches b WHERE b.update_id = u.id AND sent_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM wae_cost_owners o WHERE o.batch_id = b.id)
          UNION ALL SELECT points FROM wae_cost_owners WHERE update_id = u.id
          UNION ALL SELECT 1 FROM wae_cost_plans WHERE update_id = u.id
          UNION ALL SELECT 1 FROM wae_cost_archive_repairs WHERE update_id = u.id AND terminal_reason IS NULL
        )) AS pending_adjustments,
        (SELECT COUNT(*) FROM wae_cost_archive_repairs WHERE update_id = u.id AND terminal_reason IS NOT NULL) AS incomplete_adjustments
       FROM cost_updates u
       WHERE user_id = ? AND (program_id = ? OR (program_id IS NULL AND traffic_source_id = ?))
       ORDER BY created_at DESC LIMIT ?`,
    )
    .bind(userId, programId, trafficSourceId, limit)
    .all<CostUpdate>();
  return results ?? [];
}
