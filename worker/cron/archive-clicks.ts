/**
 * Resumable WAE -> R2 click archive & repair cron.
 *
 * Runs every 10 minutes in its own Worker invocation to:
 * 1. Continue pending WAE cost-adjustment batches and cost rollup repairs.
 * 2. Retry pending late-LP repairs on archived days.
 * 3. Snapshot completed Workers Analytics Engine (WAE) UTC days into R2 daily rollups
 *    and lossless gzipped raw NDJSON parts before WAE's 90-day retention window expires.
 */

import { resumeCostBatches } from "../lib/wae-cost-batches";
import { MAX_WAE_COST_WRITES_PER_INVOCATION } from "../lib/wae-clicks";
import type { Env } from "../types";
import {
  archiveWaeDaysToR2,
  retryLateLpRepairs,
  retryCostRollup,
} from "../lib/click-archive";

/** Runs every 10 minutes in its own Worker invocation to drain WAE archive backlogs smoothly. */
export const CLICK_ARCHIVE_CRON = "5,15,25,35,45,55 * * * *";

export type ClickArchiveCronResult = {
  archivedWaeDays: number;
};

export async function runClickArchiveCron(
  env: Env,
  now = Date.now(),
): Promise<ClickArchiveCronResult> {
  if (!env.CLICKS_ARCHIVE) {
    return { archivedWaeDays: 0 };
  }

  try {
    await resumeCostBatches(env, { remaining: MAX_WAE_COST_WRITES_PER_INVOCATION });
  } catch (err) {
    console.error("[cron] cost batch continuation failed", err);
  }
  await retryCostRollup(env, now).catch((err) => console.error("[cron] Cost rollup repair deferred", err));
  await retryLateLpRepairs(env, now).catch((err) => console.error("[cron] LP repair failed", err));

  let archivedWae = { archivedDays: 0, failedDays: 0 };
  try {
    archivedWae = await archiveWaeDaysToR2(env, { now });
  } catch (err) {
    console.error("[cron] archive-clicks WAE archive stage failed", err);
  }

  console.log(
    `click-archive: archived ${archivedWae.archivedDays} WAE day(s), ${archivedWae.failedDays} failed`,
  );

  return {
    archivedWaeDays: archivedWae.archivedDays,
  };
}
