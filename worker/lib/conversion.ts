import {
  getAffiliateByCode,
  getClickById,
  getProgramById,
  getTrackedClick,
  recordConversion,
  type ConversionInput,
  type ConversionRecordStatus,
} from "../db/queries";
import { isPostbackApprovedStatus } from "./metrics";
import { getTriggersForEvent } from "../db/ops";
import { postbacksForConversion } from "../db/postbacks";
import { fireS2SPostback } from "./postback";
import type { Defer } from "./background";
import { fireTriggerWebhooks } from "./triggers";
import { id } from "./utils";
import type { Env } from "../types";
import { getClickVerifySecrets, isSignedClickId, verifySignedClickId } from "./click-token";
import { isWaeReadReady, queryWaeClickById, type WaeClickRecord } from "./wae-clicks";
import { lookupArchivedLegacyClickById, lookupR2ArchivedClickById } from "./click-archive";

export type PendingClickMaterialize = {
  id: string;
  program_id: string;
  affiliate_id: string;
  offer_id: string | null;
  is_bot: boolean;
  created_at: number;
  traffic_source_id: string | null;
  enriched: (Partial<WaeClickRecord> & { lp_clicked_at?: number | null }) | null;
  /** True when `enriched` came from a stored click snapshot (R2/WAE) whose `cpa_cost_cents` (even null) must be preserved. */
  has_cpa_snapshot?: boolean;
};

export type CreateConversionParams = {
  program_id: string;
  affiliate_id: string;
  click_id?: string | null;
  order_id: string;
  amount: number;
  status?: string;
  status2?: string | null;
  /** Conversion event (registration, ftd, ...); null = plain conversion. */
  event?: string | null;
  currency?: string;
  disable_s2s?: boolean;
  warning_flags?: string | null;
  /**
   * Binom-style status upsert: a repeat for the same click + order id updates
   * the stored conversion. Only fields flagged here overwrite stored values.
   */
  upsert?: { status: boolean; amount: boolean };
  /**
   * Optional click row to materialize atomically in the same D1 batch/transaction
   * as the conversion insert (prevents unvalidated postbacks from writing clicks
   * and prevents concurrent archive pruning from deleting a restored click mid-flight).
   */
  materialize_click?: PendingClickMaterialize | null;
};

/** Deterministic sampling so every status change of one click is sent (or not) consistently. */
function sampled(key: string, percent: number): boolean {
  if (percent >= 100) return true;
  if (percent <= 0) return false;
  let hash = 0;
  for (let i = 0; i < key.length; i++) hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
  return hash % 100 < percent;
}

/**
 * Fires every outgoing postback matching the conversion event: the campaign's
 * (every new or updated conversion, all statuses), and its traffic source's and the
 * clicked offer's network's (only when the conversion becomes approved, so once per
 * conversion; traffic source ones sampled by postback_percent).
 */
async function fireConversionPostbacks(
  db: D1Database,
  program: { id: string; user_id: string; traffic_source_id?: string | null },
  becameApproved: boolean,
  macros: {
    conversion_id: string;
    click_id: string | null;
    payout: number;
    status: string;
    status2: string | null;
    event: string | null;
    currency: string;
    order_id: string;
    affiliate_code: string;
  },
) {
  const click = macros.click_id ? await getTrackedClick(db, macros.click_id) : null;
  const network = click?.offer_id
    ? await db
        .prepare("SELECT network_id FROM offers WHERE id = ? AND user_id = ?")
        .bind(click.offer_id, program.user_id)
        .first<{ network_id: string | null }>()
    : null;
  const postbacks = await postbacksForConversion(
    db,
    {
      user_id: program.user_id,
      program_id: program.id,
      traffic_source_id: program.traffic_source_id ?? null,
      network_id: network?.network_id ?? null,
    },
    macros.event,
  );
  if (postbacks.length === 0) return;

  let sourcePercent = 100;
  if (program.traffic_source_id && postbacks.some((pb) => pb.traffic_source_id)) {
    const source = await db
      .prepare("SELECT postback_percent FROM traffic_sources WHERE id = ?")
      .bind(program.traffic_source_id)
      .first<{ postback_percent: number | null }>();
    sourcePercent = source?.postback_percent ?? 100;
  }
  const sourceSampled = sampled(macros.click_id ?? macros.order_id, sourcePercent);

  const values = {
    click_id: macros.click_id ?? "",
    external_id: click?.external_id ?? "",
    payout: String(macros.payout),
    status: macros.status,
    status2: macros.status2 ?? undefined,
    event: macros.event ?? undefined,
    currency: macros.currency,
    order_id: macros.order_id,
    affiliate_code: macros.affiliate_code,
  };
  await Promise.all(
    postbacks
      .filter((pb) => {
        if (pb.program_id) return true;
        if (!becameApproved) return false;
        return pb.traffic_source_id ? sourceSampled : true;
      })
      .map((pb) =>
        fireS2SPostback(pb.url, values, { db, postbackId: pb.id, conversionId: macros.conversion_id }),
      ),
  );
}

export async function createConversion(
  db: D1Database,
  program: {
    id: string;
    user_id: string;
    traffic_source_id?: string | null;
  },
  affiliate: { id: string; code: string },
  params: CreateConversionParams,
  /**
   * Runs outgoing postbacks and triggers after the response (ctx.waitUntil).
   * Omitted = awaited inline.
   */
  defer?: Defer,
): Promise<{
  status: ConversionRecordStatus;
  conversion: {
    affiliate_code: string;
    click_id: string | null;
    order_id: string;
    amount: number;
    amount_cents: number;
    status: string;
    status2: string | null;
    event: string | null;
    currency: string;
    warning_flags: string | null;
  };
}> {
  const amountCents = Math.round(params.amount * 100);
  const preStatements = params.materialize_click
    ? [buildMaterializeClickStatement(db, params.materialize_click)]
    : undefined;
  const recorded = await recordConversion(
    db,
    {
      id: id("cnv"),
      program_id: params.program_id,
      affiliate_id: params.affiliate_id,
      click_id: params.click_id ?? null,
      order_id: params.order_id,
      amount_cents: amountCents,
      status: params.status ?? "lead",
      status2: params.status2 ?? null,
      event: params.event ?? null,
      currency: params.currency ?? "USD",
      warning_flags: params.warning_flags ?? null,
      created_at: Date.now(),
    } satisfies ConversionInput,
    params.upsert
      ? {
          status: params.upsert.status ? (params.status ?? "lead") : undefined,
          status2: params.upsert.status ? (params.status2 ?? null) : undefined,
          amount_cents: params.upsert.amount ? amountCents : undefined,
        }
      : undefined,
    preStatements,
  );

  const stored = recorded.conversion;

  // Source/network postbacks fire on the not-approved → approved transition only,
  // never again on later payout or status updates of an approved conversion.
  const becameApproved =
    isPostbackApprovedStatus(stored.status) &&
    (recorded.status === "created" || !isPostbackApprovedStatus(recorded.previous_status));
  const sideEffects = async () => {
    // Brand deals fill Capve's own reports. Outgoing S2S postbacks and trigger
    // webhooks keep the stored postback payout and currency, including zero.
    const payout = stored.amount_cents / 100;
    await fireConversionPostbacks(db, program, becameApproved, {
      conversion_id: stored.id,
      click_id: stored.click_id,
      payout,
      status: stored.status,
      status2: stored.status2,
      event: stored.event,
      currency: stored.currency,
      order_id: stored.order_id,
      affiliate_code: affiliate.code,
    });

    const triggers = await getTriggersForEvent(db, program.user_id, program.id, "conversion");
    await fireTriggerWebhooks(triggers, {
      click_id: stored.click_id,
      payout,
      status: stored.status,
      order_id: stored.order_id,
      event: stored.event,
      affiliate_code: affiliate.code,
      program_id: program.id,
    });
  };

  if (recorded.status !== "duplicate" && !params.disable_s2s) {
    if (defer) defer(sideEffects());
    else await sideEffects();
  }

  return {
    status: recorded.status,
    conversion: {
      affiliate_code: affiliate.code,
      click_id: stored.click_id,
      order_id: stored.order_id,
      amount: stored.amount_cents / 100,
      amount_cents: stored.amount_cents,
      status: stored.status,
      status2: stored.status2,
      event: stored.event,
      currency: stored.currency,
      warning_flags: stored.warning_flags,
    },
  };
}

/**
 * Builds the `INSERT OR IGNORE INTO clicks` statement for materializing a single converted
 * WAE/archived click into D1.
 * - Optional routing FKs (`path_id`, `lander_id`, `offer_id`, `creative_id`, `traffic_source_id`)
 *   resolve via scalar subqueries so deleted entities become NULL instead of failing FK checks.
 * - Preserves an explicit archived `cpa_cost_cents` snapshot (including NULL) rather than
 *   falling back to the traffic source's current CPA rate.
 * - Because `clk_w_` IDs are excluded from `billing_count_click` and WAE click scans,
 *   materializing converted clicks never double-counts billing or report clicks.
 */
export function buildMaterializeClickStatement(
  db: D1Database,
  click: PendingClickMaterialize,
): D1PreparedStatement {
  const e = click.enriched;
  const hasCpaSnapshot =
    click.has_cpa_snapshot === true ||
    Boolean(e && Object.prototype.hasOwnProperty.call(e, "cpa_cost_cents") && e.cpa_cost_cents !== undefined);
  return db
    .prepare(
      `INSERT OR IGNORE INTO clicks (
        id, program_id, affiliate_id, ip, user_agent,
        path_id, lander_id, offer_id, creative_id,
        country, continent, region, city, device_type, os, browser,
        isp, asn, language, connection, referrer_domain, external_id,
        sub1, sub2, sub3, sub4, sub5, sub6, sub7, sub8, sub9, sub10,
        cost_cents, traffic_source_id, cpa_cost_cents,
        is_unique, is_bot, created_at, lp_clicked_at
      ) VALUES (
        ?, ?, ?, ?, ?,
        (SELECT id FROM paths WHERE id = ?),
        (SELECT id FROM landers WHERE id = ?),
        (SELECT id FROM offers WHERE id = ?),
        ?,
        ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
        ?,
        ?,
        CASE WHEN ? = 1 THEN ? ELSE (
          SELECT CASE WHEN ts.cost_type = 'cpa' THEN ts.default_cost_cents END
          FROM programs p JOIN traffic_sources ts ON ts.id = p.traffic_source_id
          WHERE p.id = ?
        ) END,
        ?, ?, ?, ?
      ) ON CONFLICT(id) DO UPDATE SET
        ip = excluded.ip,
        user_agent = excluded.user_agent,
        path_id = excluded.path_id,
        lander_id = excluded.lander_id,
        creative_id = excluded.creative_id,
        country = excluded.country,
        continent = excluded.continent,
        region = excluded.region,
        city = excluded.city,
        device_type = excluded.device_type,
        os = excluded.os,
        browser = excluded.browser,
        isp = excluded.isp,
        asn = excluded.asn,
        language = excluded.language,
        connection = excluded.connection,
        referrer_domain = excluded.referrer_domain,
        external_id = excluded.external_id,
        sub1 = excluded.sub1,
        sub2 = excluded.sub2,
        sub3 = excluded.sub3,
        sub4 = excluded.sub4,
        sub5 = excluded.sub5,
        sub6 = excluded.sub6,
        sub7 = excluded.sub7,
        sub8 = excluded.sub8,
        sub9 = excluded.sub9,
        sub10 = excluded.sub10,
        is_unique = excluded.is_unique,
        traffic_source_id = excluded.traffic_source_id,
        cpa_cost_cents = excluded.cpa_cost_cents,
        cost_cents = COALESCE(clicks.cost_cents, excluded.cost_cents),
        lp_clicked_at = COALESCE(clicks.lp_clicked_at, excluded.lp_clicked_at)
      WHERE ? AND substr(clicks.id, 1, 6) = 'clk_w_' AND clicks.user_agent IS NULL
        AND clicks.country IS NULL AND clicks.device_type IS NULL`,
    )
    .bind(
      click.id,
      click.program_id,
      click.affiliate_id,
      e?.ip ?? null,
      e?.user_agent ?? null,
      e?.path_id ?? null,
      e?.lander_id ?? null,
      e?.offer_id ?? click.offer_id ?? null,
      e?.creative_id ?? null,
      e?.country ?? null,
      e?.continent ?? null,
      e?.region ?? null,
      e?.city ?? null,
      e?.device_type ?? null,
      e?.os ?? null,
      e?.browser ?? null,
      e?.isp ?? null,
      e?.asn ?? null,
      e?.language ?? null,
      e?.connection ?? null,
      e?.referrer_domain ?? null,
      e?.external_id ?? null,
      e?.sub1 ?? null,
      e?.sub2 ?? null,
      e?.sub3 ?? null,
      e?.sub4 ?? null,
      e?.sub5 ?? null,
      e?.sub6 ?? null,
      e?.sub7 ?? null,
      e?.sub8 ?? null,
      e?.sub9 ?? null,
      e?.sub10 ?? null,
      e?.cost_cents ?? null,
      e?.traffic_source_id ?? click.traffic_source_id ?? null,
      hasCpaSnapshot ? 1 : 0,
      e?.cpa_cost_cents ?? null,
      click.program_id,
      e?.is_unique === false ? 0 : 1,
      click.is_bot ? 1 : 0,
      click.created_at,
      e?.lp_clicked_at ?? null,
      e ? 1 : 0,
    );
}

async function materializeConvertedClick(
  db: D1Database,
  click: PendingClickMaterialize,
): Promise<void> {
  await buildMaterializeClickStatement(db, click).run();
}

export async function resolveAffiliateFromClick(
  db: D1Database,
  clickId: string,
  programId?: string,
  env?: Env,
  options?: { materialize?: boolean },
) {
  const shouldMaterialize = options?.materialize !== false;
  let click = await getClickById(db, clickId);

  const retryEnrichment = click && click.user_agent == null && click.country == null && click.device_type == null;
  if ((!click || retryEnrichment) && env && isSignedClickId(clickId)) {
    const payload = click ? { ...click, is_bot: Boolean(click.is_bot) }
      : await verifySignedClickId(getClickVerifySecrets(env), clickId);
    if (!payload) return null;
    if (programId && payload.program_id !== programId) return null;

    const program = await getProgramById(db, payload.program_id);
    if (!program) return null;

    const affiliate = await db
      .prepare("SELECT id, program_id, name, code, created_at FROM affiliates WHERE id = ?")
      .bind(payload.affiliate_id)
      .first<{ id: string; program_id: string; name: string; code: string; created_at: number }>();
    if (!affiliate || affiliate.program_id !== program.id) return null;

    // Best-effort enrichment from WAE or R2 raw archive; handle failures independently
    // so a WAE error still falls back to R2 before resorting to a bare click row.
    let enriched: Partial<WaeClickRecord> | null = null;
    let hasCpaSnapshot = false;
    if (isWaeReadReady(env)) {
      try {
        enriched = await queryWaeClickById(env, payload.program_id, clickId, payload.created_at);
      } catch {
        enriched = null;
      }
    }
    if (!enriched && env.CLICKS_ARCHIVE) {
      try {
        enriched = await lookupR2ArchivedClickById(env, payload.program_id, clickId, payload.created_at);
        if (enriched) hasCpaSnapshot = true;
      } catch {
        enriched = null;
      }
    }

    const pendingMaterialize: PendingClickMaterialize = {
      id: clickId,
      program_id: payload.program_id,
      affiliate_id: payload.affiliate_id,
      offer_id: payload.offer_id,
      is_bot: payload.is_bot,
      created_at: payload.created_at,
      traffic_source_id: program.traffic_source_id ?? null,
      enriched,
      has_cpa_snapshot: hasCpaSnapshot,
    };

    if (shouldMaterialize) {
      await materializeConvertedClick(db, pendingMaterialize);
      const materialized = (await getClickById(db, clickId)) ?? {
        id: clickId,
        program_id: payload.program_id,
        affiliate_id: payload.affiliate_id,
        ip: enriched?.ip ?? null,
        user_agent: enriched?.user_agent ?? null,
        created_at: payload.created_at,
      };
      return { click: materialized, program, affiliate, pendingMaterialize: null };
    }

    return {
      click: {
        id: clickId,
        program_id: payload.program_id,
        affiliate_id: payload.affiliate_id,
        ip: enriched?.ip ?? null,
        user_agent: enriched?.user_agent ?? null,
        created_at: payload.created_at,
      },
      program,
      affiliate,
      pendingMaterialize,
    };
  }

  if (!click && env && !isSignedClickId(clickId) && env.CLICKS_ARCHIVE) {
    const archived = await lookupArchivedLegacyClickById({ ...env, DB: db }, clickId, programId);
    if (archived && (!programId || archived.program_id === programId)) {
      const program = await getProgramById(db, archived.program_id);
      if (!program) return null;
      const affiliate = await db
        .prepare("SELECT id, program_id, name, code, created_at FROM affiliates WHERE id = ?")
        .bind(archived.affiliate_id)
        .first<{ id: string; program_id: string; name: string; code: string; created_at: number }>();
      if (!affiliate || affiliate.program_id !== program.id) return null;

      const pendingMaterialize: PendingClickMaterialize = {
        id: archived.id,
        program_id: archived.program_id,
        affiliate_id: archived.affiliate_id,
        offer_id: archived.offer_id ?? null,
        is_bot: Boolean(archived.is_bot),
        created_at: archived.created_at,
        traffic_source_id: archived.traffic_source_id ?? program.traffic_source_id ?? null,
        enriched: archived,
        has_cpa_snapshot: true,
      };

      if (shouldMaterialize) {
        await materializeConvertedClick(db, pendingMaterialize);
        const restored = (await getClickById(db, archived.id)) ?? {
          id: archived.id,
          program_id: archived.program_id,
          affiliate_id: archived.affiliate_id,
          ip: archived.ip ?? null,
          user_agent: archived.user_agent ?? null,
          created_at: archived.created_at,
        };
        return { click: restored, program, affiliate, pendingMaterialize: null };
      }

      return {
        click: {
          id: archived.id,
          program_id: archived.program_id,
          affiliate_id: archived.affiliate_id,
          ip: archived.ip ?? null,
          user_agent: archived.user_agent ?? null,
          created_at: archived.created_at,
        },
        program,
        affiliate,
        pendingMaterialize,
      };
    }
  }

  if (!click) return null;
  if (programId && click.program_id !== programId) return null;

  const program = await getProgramById(db, click.program_id);
  if (!program) return null;

  const affiliates = await db
    .prepare("SELECT id, program_id, name, code, created_at FROM affiliates WHERE id = ?")
    .bind(click.affiliate_id)
    .first<{ id: string; program_id: string; name: string; code: string; created_at: number }>();

  if (!affiliates) return null;

  // Pruning may race the conversion batch after this read. Reinsert the snapshot
  // if it disappeared, in the same transaction that takes the conversion FK.
  const pendingMaterialize: PendingClickMaterialize | null =
    !shouldMaterialize && env?.CLICKS_ARCHIVE && !isSignedClickId(clickId)
      && click.user_agent !== "Capve Funnel Test" ? {
        ...click, is_bot: Boolean(click.is_bot), has_cpa_snapshot: true,
        enriched: { ...click, is_bot: Boolean(click.is_bot), is_unique: Boolean(click.is_unique) },
      } : null;
  return { click, program, affiliate: affiliates, pendingMaterialize };
}

export async function resolveAffiliateByCode(
  db: D1Database,
  programId: string,
  affiliateCode: string,
) {
  const affiliate = await getAffiliateByCode(db, affiliateCode);
  if (!affiliate || affiliate.program_id !== programId) return null;
  const program = await getProgramById(db, programId);
  if (!program) return null;
  return { program, affiliate };
}
