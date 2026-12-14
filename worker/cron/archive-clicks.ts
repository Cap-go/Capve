/**
 * Daily lossless click archive & pruning cron.
 *
 * Order of operations (strictly archive-first, zero data loss):
 * 1. Archive completed D1 `clicks` days older than `D1_ARCHIVE_AFTER_DAYS` (defaults to
 *    `CLICK_HOT_DAYS`, 90) into R2 (daily rollups + gzipped raw NDJSON), verifying R2 persistence via `head()`.
 * 2. Prune non-converted D1 `clicks` rows ONLY for days already verified in R2 older than
 *    `D1_PRUNE_AFTER_DAYS` (for `source = 'd1'`, defaults to `CLICK_HOT_DAYS`) or `CLICK_HOT_DAYS` (for `source = 'wae'`).
 *    Converted clicks stay in D1 forever so conversion joins & FKs never break.
 * 3. Snapshot completed Workers Analytics Engine (WAE) days into R2 daily rollups
 *    before WAE's 90-day retention window expires.
 */

import { resumeCostBatches } from "../lib/wae-cost-batches";
import { MAX_WAE_COST_WRITES_PER_INVOCATION } from "../lib/wae-clicks";
import type { Env } from "../types";
import {
  archiveD1ClicksToR2,
  archiveWaeDaysToR2,
  pruneArchivedD1Clicks,
  recoverExpiredFallbackDay,
  retryLateLpRepairs,
  retryCostRollup,
} from "../lib/click-archive";

/** Runs every 10 minutes in its own Worker invocation to drain D1/WAE archive backlogs smoothly. */
export const CLICK_ARCHIVE_CRON = "5,15,25,35,45,55 * * * *";

export type ClickArchiveCronResult = {
  archivedD1Days: number;
  archivedD1Clicks: number;
  prunedD1Clicks: number;
  finalizedD1Days: number;
  archivedWaeDays: number;
};

export async function runClickArchiveCron(
  env: Env,
  now = Date.now(),
): Promise<ClickArchiveCronResult> {
  if (!env.CLICKS_ARCHIVE) {
    return {
      archivedD1Days: 0,
      archivedD1Clicks: 0,
      prunedD1Clicks: 0,
      finalizedD1Days: 0,
      archivedWaeDays: 0,
    };
  }

  try {
    await resumeCostBatches(env, { remaining: MAX_WAE_COST_WRITES_PER_INVOCATION });
  } catch (err) {
    console.error("[cron] cost batch continuation failed", err);
  }
  await retryCostRollup(env, now).catch(err => console.error("[cron] Cost rollup repair deferred", err));
  await retryLateLpRepairs(env, now).catch(err => console.error("[cron] LP repair failed", err));
  await recoverExpiredFallbackDay(env, now).catch(err => console.error("[cron] expired fallback repair deferred", err));
  let archivedD1 = { archivedDays: 0, archivedClicks: 0 };
  let prunedD1 = { prunedClicks: 0, finalizedDays: 0 };
  let archivedWae = { archivedDays: 0, failedDays: 0 };

  try {
    archivedD1 = await archiveD1ClicksToR2(env, { now });
  } catch (err) {
    console.error("[cron] archive-clicks D1 archive stage failed", err);
  }
  try {
    prunedD1 = await pruneArchivedD1Clicks(env, { now, pruneGraceMs: 60_000 });
  } catch (err) {
    console.error("[cron] archive-clicks D1 prune stage failed", err);
  }
  try {
    archivedWae = await archiveWaeDaysToR2(env, { now });
  } catch (err) {
    console.error("[cron] archive-clicks WAE archive stage failed", err);
  }

  console.log(
    `click-archive: archived ${archivedD1.archivedDays} D1 day(s) (${archivedD1.archivedClicks} clicks), ` +
      `pruned ${prunedD1.prunedClicks} D1 clicks (${prunedD1.finalizedDays} day(s) finalized), ` +
      `archived ${archivedWae.archivedDays} WAE day(s), ${archivedWae.failedDays} failed`,
  );

  return {
    archivedD1Days: archivedD1.archivedDays,
    archivedD1Clicks: archivedD1.archivedClicks,
    prunedD1Clicks: prunedD1.prunedClicks,
    finalizedD1Days: prunedD1.finalizedDays,
    archivedWaeDays: archivedWae.archivedDays,
  };
}
