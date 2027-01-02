import { HTTPException } from "hono/http-exception";
import {
  applyCostUpdate,
  resumeCostAllocation,
  resumeArchivedAllocation,
  isCostFilterDim,
  listCostApiSources,
  recordSyncResult,
  type CostFilter,
  type SourceSettingsRow,
} from "../db/sources";
import {
  listCampaignMappings,
  replaceSourceDailyStats,
} from "../db/traffic-source-stats";
import { isWaeReadReady, MAX_WAE_COST_WRITES_PER_INVOCATION, useLocalWaeEmulator } from "../lib/wae-clicks";
import { resumeCostBatches, wakeCostWorkers, type CostWriteBudget } from "../lib/wae-cost-batches";
import { openSecret } from "../lib/secret-box";
import type { SourceToken } from "../lib/source-templates";
import type { Env } from "../types";
import { ensureEurUsdRates } from "../lib/fx";
import { providerSpendCurrency } from "../../shared/currency";
import { COST_PROVIDERS, type FetchFn, type SpendRow } from "./cost-providers";
import { upsertMappingSuggestion, type MappingMatchKind } from "../db/mapping-suggestions";
import {
  fetchExternalCampaignMeta,
  suggestProgramForExternalCampaign,
  suggestionNeedsAttention,
} from "../lib/mapping-suggest";

const DAY_MS = 24 * 60 * 60 * 1000;
/** Cap network lookups while building link suggestions in one sync. */
const MAX_SUGGEST_LOOKUPS = 12;

type UnmappedClass = { matchKind: MappingMatchKind; ignored: boolean };

async function suggestLinksForUnmapped(
  env: Pick<Env, "DB" | "AUTH_SECRET">,
  settings: SourceSettingsRow,
  unmappedSpend: Map<string, number>,
  fetchFn: FetchFn,
): Promise<Map<string, UnmappedClass>> {
  const classes = new Map<string, UnmappedClass>();
  const provider = settings.api_provider;
  if (provider !== "adcash" && provider !== "propellerads") {
    for (const [externalId, spendCents] of unmappedSpend) {
      const row = await upsertMappingSuggestion(env.DB, {
        userId: settings.user_id,
        trafficSourceId: settings.traffic_source_id,
        externalCampaignId: externalId,
        suggestedProgramId: null,
        matchKind: "unread",
        matchDetail: "This advertising platform does not expose landing URLs for matching",
        externalName: null,
        spendCents,
      });
      classes.set(externalId, { matchKind: row.match_kind, ignored: row.ignored === 1 });
    }
    return classes;
  }

  const { results: candidates } = await env.DB.prepare(
    `SELECT id, name, campaign_key FROM programs
     WHERE user_id = ? AND traffic_source_id = ? AND status IN ('active', 'paused')`,
  )
    .bind(settings.user_id, settings.traffic_source_id)
    .all<{ id: string; name: string; campaign_key: string | null }>();

  const sealed =
    provider === "adcash" ? settings.status_api_key_sealed : settings.api_key_sealed;
  let secret: string | null = null;
  if (sealed) {
    try {
      secret = await openSecret(sealed, env.AUTH_SECRET);
    } catch {
      secret = null;
    }
  }

  const accessCache = new Map<string, string | null>();
  let lookups = 0;
  const ranked = [...unmappedSpend.entries()].sort((a, b) => b[1] - a[1]);

  for (const [externalId, spendCents] of ranked) {
    let meta: { urls: string[]; name: string | null } | null = null;
    if (secret && lookups < MAX_SUGGEST_LOOKUPS) {
      lookups += 1;
      meta = await fetchExternalCampaignMeta(
        provider,
        externalId,
        secret,
        fetchFn,
        accessCache,
        settings.traffic_source_id,
      );
    }

    const suggestion = suggestProgramForExternalCampaign(meta, candidates ?? []);
    if (!meta) {
      suggestion.matchDetail =
        provider === "adcash" && !secret
          ? "Add a Client API token to match landing URLs, or link manually"
          : suggestion.matchDetail ?? "Could not read landing URLs from the advertising platform";
    }

    const row = await upsertMappingSuggestion(env.DB, {
      userId: settings.user_id,
      trafficSourceId: settings.traffic_source_id,
      externalCampaignId: externalId,
      suggestedProgramId: suggestion.suggestedProgramId,
      matchKind: suggestion.matchKind,
      matchDetail: suggestion.matchDetail,
      externalName: suggestion.externalName,
      spendCents,
    });
    classes.set(externalId, { matchKind: row.match_kind, ignored: row.ignored === 1 });
  }
  return classes;
}

function utcDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export type CostSyncResult = {
  traffic_source_id: string;
  provider: string;
  days: string[];
  rows: number;
  updates: number;
  queued_groups?: number;
  clicks_updated: number;
  total_cents: number;
  daily_stats_created: number;
  total_impressions: number;
  /** Shown on the traffic source. Null when the pull stored everything it could. */
  warning: string | null;
};

function slotFor(tokens: SourceToken[], kind: "campaign" | "zone") {
  const slot = tokens.find((t) => t.kind === kind)?.slot;
  return isCostFilterDim(slot) ? slot : null;
}

/**
 * Pulls spend for `days` from the source's cost API and stores daily stats (impressions + spend).
 * Spend rows with a campaign mapping (external_campaign_id → program_id) are stored as
 * daily stats and do not overwrite per-click costs, so reports can show both.
 * Rows with no mapping are spread onto clicks through the source's tokens: kind "campaign"
 * (e.g. campaignid → sub2) and kind "zone" (zoneid → sub1). Without those tokens the day's
 * spend is spread over all the source's clicks of that day.
 */
export async function syncSourceCost(
  env: Pick<Env, "DB" | "AUTH_SECRET">,
  settings: SourceSettingsRow,
  options: { days?: string[]; fetchFn?: FetchFn; now?: number; budget?: CostWriteBudget } = {},
): Promise<CostSyncResult> {
  const provider = settings.api_provider ? COST_PROVIDERS[settings.api_provider] : undefined;
  if (!provider) throw new Error(`Unknown cost provider: ${settings.api_provider ?? "none"}`);
  if (!settings.api_key_sealed) throw new Error("No API key stored for this traffic source");
  const apiKey = await openSecret(settings.api_key_sealed, env.AUTH_SECRET);
  if (!apiKey) throw new Error("Stored API key cannot be decrypted (AUTH_SECRET changed?) — set it again");

  const now = options.now ?? Date.now();
  const days = options.days ?? [utcDate(now - DAY_MS), utcDate(now)];
  const sorted = [...days].sort();
  const mappings = await listCampaignMappings(env.DB, settings.traffic_source_id);
  const linkedIds = [...new Set(mappings.map((mapping) => mapping.external_campaign_id.trim()).filter((id) => /^\d+$/.test(id)))];
  if (mappings.length > 0 && linkedIds.length === 0) {
    return {
      traffic_source_id: settings.traffic_source_id,
      provider: provider.id,
      days,
      rows: 0,
      updates: 0,
      clicks_updated: 0,
      total_cents: 0,
      daily_stats_created: 0,
      total_impressions: 0,
      warning: "Linked campaign ids are not numeric, so spend was not imported and existing daily rows were kept.",
    };
  }
  const rows = await provider.fetchSpend(
    apiKey,
    {
      from: sorted[0],
      to: sorted[sorted.length - 1],
      ...(mappings.length > 0 ? { campaignIds: linkedIds } : {}),
    },
    options.fetchFn,
  );
  // Reload mappings after the provider fetch so campaigns linked while the HTTP
  // request was in flight are classified as mapped instead of unmapped click spend.
  const currentMappings = await listCampaignMappings(env.DB, settings.traffic_source_id);
  const programByExternalId = new Map(currentMappings.map(m => [m.external_campaign_id, m.program_id]));

  let tokens: SourceToken[] = [];
  try {
    tokens = JSON.parse(settings.tokens) as SourceToken[];
  } catch {
    tokens = [];
  }
  const campaignSlot = slotFor(tokens, "campaign");
  const zoneSlot = slotFor(tokens, "zone");

  const result: CostSyncResult = {
    traffic_source_id: settings.traffic_source_id,
    provider: provider.id,
    days,
    rows: rows.length,
    updates: 0,
    clicks_updated: 0,
    total_cents: 0,
    daily_stats_created: 0,
    total_impressions: 0,
    warning: null,
  };

  // First pass: store daily stats for each mapped (campaign, zone, day).
  // Mapped rows keep the original per-click cost so the report can show both.
  const dailyStatsMap = new Map<string, { programId: string; date: string; externalCampaignId?: string; externalZoneId?: string; cents: number; impressions: number }>();
  const mappedRows = new Set<number>();
  const unmappedIds = new Set<string>();
  const unmappedSpend = new Map<string, number>();
  let missingCampaignId = 0;

  for (let index = 0; index < rows.length; index++) {
    const row = rows[index] as SpendRow;
    if (!days.includes(row.date)) continue;
    result.total_cents += row.spend_cents;

    if (!row.campaign_id) {
      missingCampaignId += 1;
      continue;
    }
    const programId = programByExternalId.get(row.campaign_id);
    if (!programId) {
      unmappedIds.add(row.campaign_id);
      unmappedSpend.set(row.campaign_id, (unmappedSpend.get(row.campaign_id) ?? 0) + row.spend_cents);
      continue;
    }
    mappedRows.add(index);
    const key = `${programId}|${row.date}|${row.campaign_id}|${row.zone_id ?? ""}`;
    const existing = dailyStatsMap.get(key) ?? {
      programId,
      date: row.date,
      externalCampaignId: row.campaign_id,
      externalZoneId: row.zone_id,
      cents: 0,
      impressions: 0,
    };
    existing.cents += row.spend_cents;
    if (row.impressions !== undefined) existing.impressions += row.impressions;
    dailyStatsMap.set(key, existing);
  }

  // Classify unmapped IDs before warning / click-cost jobs. External creatives
  // (no Capve /c/ landing) are listed neutrally and must not delay spend.
  let unmappedClasses = new Map<string, UnmappedClass>();
  if (unmappedIds.size > 0) {
    try {
      unmappedClasses = await suggestLinksForUnmapped(
        env,
        settings,
        unmappedSpend,
        options.fetchFn ?? fetch,
      );
    } catch (err) {
      console.error("[cost-sync] mapping suggestions failed", err instanceof Error ? err.name : "error");
      for (const externalId of unmappedIds) {
        if (!unmappedClasses.has(externalId)) {
          unmappedClasses.set(externalId, { matchKind: "unread", ignored: false });
        }
      }
    }
  }

  const warnIds = [...unmappedIds].filter((externalId) => {
    const classified = unmappedClasses.get(externalId);
    if (!classified) return true;
    if (classified.ignored) return false;
    return suggestionNeedsAttention(classified.matchKind);
  });

  const notes: string[] = [];
  if (warnIds.length > 0) {
    const ids = warnIds.slice(0, 8).join(", ");
    notes.push(
      `No Capve campaign is linked to external campaign ID(s): ${ids}. Link them on this traffic source so Spend can import.`,
    );
  }
  if (missingCampaignId > 0) {
    notes.push(`${missingCampaignId} spend row(s) had no campaign id, so they were not stored as daily spend.`);
  }
  if (rows.filter((row) => days.includes(row.date)).length === 0) {
    notes.push("Cost API returned no spend rows for these days.");
  }
  result.warning = notes.length > 0 ? notes.join(" ") : null;

  // Second pass: spread Capve-relevant unmapped spend onto clicks. External
  // (non-Capve) unmapped spend is ignored so it cannot mark the source delayed.
  const groups = new Map<string, { date: string; filters: CostFilter[]; cents: number }>();
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index] as SpendRow;
    if (!days.includes(row.date) || mappedRows.has(index)) continue;
    if (row.campaign_id) {
      const classified = unmappedClasses.get(row.campaign_id);
      if (classified && !suggestionNeedsAttention(classified.matchKind)) continue;
    }
    const filters: CostFilter[] = [];
    if (campaignSlot && row.campaign_id) filters.push({ dim: campaignSlot, value: row.campaign_id });
    if (zoneSlot && row.zone_id) filters.push({ dim: zoneSlot, value: row.zone_id });
    const key = `${row.date}|${filters.map((f) => `${f.dim}=${f.value}`).join("&")}`;
    const group = groups.get(key) ?? { date: row.date, filters, cents: 0 };
    group.cents += row.spend_cents;
    groups.set(key, group);
  }

  const budget = options.budget ?? { remaining: MAX_WAE_COST_WRITES_PER_INVOCATION };
  const storage = env as Env;
  const work = [...groups.values()];
  const stage = !useLocalWaeEmulator(storage) || Boolean(storage.COST_WORK);
  // Replace each synced day in full so a dropped zone cannot keep yesterday's cents.
  const spendCurrency = providerSpendCurrency(provider.id) ?? "USD";
  await replaceSourceDailyStats(env.DB, {
    userId: settings.user_id,
    trafficSourceId: settings.traffic_source_id,
    dates: days,
    replaceJobs: stage ? date => sourceJobStatements(storage, settings.user_id, settings.traffic_source_id,
      work.filter(group => group.date === date), date) : undefined,
    rows: [...dailyStatsMap.values()].map((stats) => ({
      programId: stats.programId,
      date: stats.date,
      externalCampaignId: stats.externalCampaignId,
      externalZoneId: stats.externalZoneId,
      impressions: stats.impressions,
      spendCents: stats.cents,
      currency: spendCurrency,
    })),
  });
  for (const stats of dailyStatsMap.values()) {
    result.daily_stats_created += 1;
    result.total_impressions += stats.impressions;
  }

  if (stage) {
    // Even a single group may contend with a different source's account lease.
    await wakeCostWorkers(storage, Math.ceil(work.length / GROUPS_PER_INVOCATION));
    if (work.length) result.queued_groups = work.length;
    work.length = 0;
  }
  const importGroup = async (group: (typeof work)[number]) => {
    const from = Date.parse(`${group.date}T00:00:00Z`);
    const update = await applyCostUpdate(
      env.DB,
      {
        userId: settings.user_id,
        trafficSourceId: settings.traffic_source_id,
        from,
        to: from + DAY_MS - 1,
        filters: group.filters,
        totalCents: group.cents,
        origin: "api",
      },
      env,
      budget,
    );
    result.updates += 1;
    result.clicks_updated += update.clicks_updated;
  };

  // A manual edit may finish while other zones import. Retry only conflicts,
  // once, so a persistent lock cannot block unrelated groups or loop forever.
  let pending = work;
  let persistentConflict: HTTPException | undefined;
  for (let pass = 0; pass < 2 && pending.length; pass++) {
    const conflicts: typeof work = [];
    for (const group of pending) {
      // A later replacement must not overtake an earlier one that can
      // touch the same clicks. Include deferred groups for transitive overlap.
      if (conflicts.some(prior => prior.date === group.date && !prior.filters.some(a =>
        group.filters.some(b => a.dim === b.dim && a.value !== b.value)))) {
        conflicts.push(group);
        continue;
      }
      try {
        await importGroup(group);
      } catch (error) {
        if (!(error instanceof HTTPException && error.status === 409)) throw error;
        conflicts.push(group);
        if (pass === 1) persistentConflict ??= error;
      }
    }
    pending = conflicts;
  }
  // Preserve the existing error contract for manual sync and scheduled sync.
  if (persistentConflict) throw persistentConflict;
  // Warm the EUR/USD cache for these stats days. A failed rate fetch does not fail the import.
  await ensureEurUsdRates(env.DB, days).catch(() => undefined);
  return result;
}

/**
 * Sync every source that has a provider and a stored key, mapped or not.
 * Each source records success or the error before the next one starts, so one
 * failure cannot leave that source on “Never synced” or skip the rest of the run.
 */
export async function syncAllSourceCosts(
  env: Pick<Env, "DB" | "AUTH_SECRET">,
  options: { fetchFn?: FetchFn; now?: number } = {},
): Promise<CostSyncResult[]> {
  const budget = { remaining: MAX_WAE_COST_WRITES_PER_INVOCATION };
  const results: CostSyncResult[] = [];
  for (const settings of await listCostApiSources(env.DB)) {
    let error: string | null = null;
    try {
      const result = await syncSourceCost(env, settings, { ...options, budget });
      results.push(result);
      error = result.warning?.slice(0, 500) ?? null;
    } catch (err) {
      error = (err instanceof Error ? err.message : String(err)).slice(0, 500);
    }
    try {
      await recordSyncResult(env.DB, settings.traffic_source_id, error);
    } catch (err) {
      console.error(`[cost-sync] could not record result for ${settings.traffic_source_id}`, err);
    }
  }
  return results;
}

const GROUPS_PER_INVOCATION = 4;

function sourceJobStatements(env: Env, account: string, source: string,
  groups: { date: string; filters: CostFilter[]; cents: number }[], day: string) {
  // A pull replaces the entire requested day, even if all rows are now mapped.
  const statements = [env.DB.prepare(`DELETE FROM source_cost_jobs
    WHERE source_id = ? AND day = ?`).bind(source, day)];
  for (let i = 0; i < groups.length; i += 100) {
    statements.push(env.DB.prepare(
      // Reinsert superseded jobs so their queue position follows the new
      // provider order, including groups already waiting for a retry.
      `INSERT OR REPLACE INTO source_cost_jobs (id, account_id, source_id, day, filters, cents)
       SELECT lower(hex(randomblob(16))), ?, ?, json_extract(value, '$.date'),
              json_extract(value, '$.filters'), json_extract(value, '$.cents')
       FROM json_each(?) ORDER BY key`,
    ).bind(account, source, JSON.stringify(groups.slice(i, i + 100))));
  }
  return statements;
}

const CLAIMABLE_SOURCE_JOBS = `SELECT j.id FROM source_cost_jobs j WHERE j.retry_at <= ?
  AND NOT EXISTS (
    SELECT 1 FROM source_cost_jobs prior
    WHERE prior.source_id = j.source_id AND prior.day = j.day AND prior.position < j.position
      AND NOT EXISTS (
        SELECT 1 FROM json_each(prior.filters) a JOIN json_each(j.filters) b
          ON json_extract(a.value, '$.dim') = json_extract(b.value, '$.dim')
         AND json_extract(a.value, '$.value') != json_extract(b.value, '$.value')
      )
  )
ORDER BY j.retry_at, j.position`;

export async function runCostWork(env: Env) {
  if (!isWaeReadReady(env)) return;
  const now = Date.now();
  const budget = { remaining: MAX_WAE_COST_WRITES_PER_INVOCATION };
  await resumeCostAllocation(env, budget);
  await resumeArchivedAllocation(env);
  // An earlier overlapping job blocks successors even when it is already
  // claimed or waiting for retry. Jobs claimed together are therefore disjoint.
  const jobs = await env.DB.prepare(
    `UPDATE source_cost_jobs SET retry_at = ? WHERE id IN (
       ${CLAIMABLE_SOURCE_JOBS} LIMIT ?
     ) RETURNING id, account_id, source_id, day, filters, cents`,
  ).bind(now + 16 * 60_000, now, GROUPS_PER_INVOCATION).all<{
    id: string; account_id: string; source_id: string; day: string; filters: string; cents: number;
  }>();
  let progressed = false;
  let deferred = false;
  for (const job of jobs.results) {
    const from = Date.parse(job.day + "T00:00:00Z");
    try {
      await applyCostUpdate(env.DB, {
        userId: job.account_id, trafficSourceId: job.source_id, from, to: from + DAY_MS - 1,
        filters: JSON.parse(job.filters), totalCents: job.cents, origin: "api", jobId: job.id,
      }, env, budget);
      // applyCostUpdate deletes source_cost_jobs atomically with its committed plan/audit log;
      // this DELETE is a fallback no-op for non-transactional callers.
      await env.DB.prepare("DELETE FROM source_cost_jobs WHERE id = ?").bind(job.id).run();
      progressed = true;
    } catch (error) {
      console.error("[cost-sync] Deferred group failed", job.id, error);
      const retry = await env.DB.prepare("UPDATE source_cost_jobs SET retry_at = ?, delayed = 1 WHERE id = ?")
        .bind(now + 60_000, job.id).run();
      if (retry.meta.changes || await env.DB.prepare("SELECT 1 FROM wae_cost_plans WHERE account_id = ?")
        .bind(job.account_id).first()) {
        deferred = true;
      }
    }
  }
  // Initial signals can all arrive while an earlier group blocks its successors.
  // Restart after the retry delay, then continue only while deliveries make progress.
  if (deferred) await wakeCostWorkers(env, 1, 60);
  if (progressed && env.COST_WORK && await env.DB.prepare(
    `${CLAIMABLE_SOURCE_JOBS} LIMIT 1`,
  ).bind(Date.now()).first()) {
    await wakeCostWorkers(env, 1);
  }
  if (budget.remaining) await resumeCostBatches(env, budget);
}
