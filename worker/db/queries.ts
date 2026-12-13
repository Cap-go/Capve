import type {
  Affiliate,
  AffiliateStats,
  Click,
  ClickLogRow,
  ConversionLogRow,
  Env,
  Program,
  ProgramStats,
} from "../types";
import {
  hasTieredClickStorage,
  queryTieredAffiliateTotals,
  queryTieredClickLog,
} from "../lib/click-query";
import { campaignKeyFromName } from "./entities";
import { affiliateCode, id, isUniqueConstraintError } from "../lib/utils";
import { effectiveRevenueCentsSql, effectiveRevenueCurrencySql, joinedBrandIdSql } from "../lib/deal-revenue";
import { destinationToken, relinkUnlockedCampaigns } from "./brands";
import {
  approvedStatusSql,
  computeEventMetrics,
  conversionRatePct,
  primaryCurrency,
} from "../lib/metrics";
import { getAccountTimezone } from "./settings";
import { timeZoneOffsetMinutes } from "../lib/timezone";

const PROGRAM_COLUMNS =
  "id, user_id, name, slug, api_key, destination_url, offer_id, offer_locked, campaign_key, group_id, traffic_source_id, tags, status, lenient_postbacks, created_at";

const USER_COLUMNS =
  "id, email, name, email_verified, is_platform_admin, session_version, created_at";

export async function getUserByEmail(db: D1Database, email: string) {
  return db
    .prepare(`SELECT ${USER_COLUMNS} FROM users WHERE email = ?`)
    .bind(email.toLowerCase())
    .first<{
      id: string;
      email: string;
      name: string | null;
      email_verified: number;
      is_platform_admin: number;
      session_version: number;
      created_at: number;
    }>();
}

export async function getUserById(db: D1Database, userId: string) {
  return db
    .prepare(`SELECT ${USER_COLUMNS} FROM users WHERE id = ?`)
    .bind(userId)
    .first<{
      id: string;
      email: string;
      name: string | null;
      email_verified: number;
      is_platform_admin: number;
      session_version: number;
      created_at: number;
    }>();
}

export async function getUserPasswordHash(db: D1Database, email: string) {
  return db
    .prepare("SELECT password_hash FROM users WHERE email = ?")
    .bind(email.toLowerCase())
    .first<{ password_hash: string | null }>();
}

export async function createUser(
  db: D1Database,
  user: {
    id: string;
    email: string;
    password_hash: string;
    name?: string | null;
    created_at: number;
  },
) {
  // New accounts start unverified; invites and platform admin need a verified email.
  await db
    .prepare(
      "INSERT INTO users (id, email, password_hash, name, email_verified, is_platform_admin, created_at) VALUES (?, ?, ?, ?, 0, 0, ?)",
    )
    .bind(user.id, user.email.toLowerCase(), user.password_hash, user.name ?? null, user.created_at)
    .run();
}

/** Sets the password and bumps session_version so every existing session is revoked. */
export async function updateUserPassword(db: D1Database, userId: string, passwordHash: string) {
  await db
    .prepare(
      "UPDATE users SET password_hash = ?, session_version = session_version + 1 WHERE id = ?",
    )
    .bind(passwordHash, userId)
    .run();
}

export async function bumpSessionVersion(db: D1Database, userId: string) {
  await db
    .prepare("UPDATE users SET session_version = session_version + 1 WHERE id = ?")
    .bind(userId)
    .run();
}

export async function markEmailVerified(db: D1Database, userId: string) {
  await db.prepare("UPDATE users SET email_verified = 1 WHERE id = ?").bind(userId).run();
}

export async function listPrograms(db: D1Database, userId: string): Promise<Program[]> {
  const { results } = await db
    .prepare(`SELECT ${PROGRAM_COLUMNS} FROM programs WHERE user_id = ? ORDER BY created_at DESC`)
    .bind(userId)
    .all<Program>();
  return results ?? [];
}

export async function getProgram(db: D1Database, programId: string, userId: string) {
  return db
    .prepare(`SELECT ${PROGRAM_COLUMNS} FROM programs WHERE id = ? AND user_id = ?`)
    .bind(programId, userId)
    .first<Program>();
}

export async function getProgramById(db: D1Database, programId: string) {
  return db
    .prepare(`SELECT ${PROGRAM_COLUMNS} FROM programs WHERE id = ?`)
    .bind(programId)
    .first<Program>();
}

export async function getProgramByConvertSecret(db: D1Database, secret: string) {
  return db
    .prepare(`SELECT ${PROGRAM_COLUMNS} FROM programs WHERE convert_secret = ?`)
    .bind(secret)
    .first<Program>();
}

export async function createProgram(
  db: D1Database,
  program: Program & { convert_secret: string },
) {
  await db
    .prepare(
      `INSERT INTO programs (
        id, user_id, name, slug, api_key, destination_url, destination_token, offer_id, offer_locked, convert_secret,
        campaign_key, group_id, traffic_source_id, tags, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      program.id,
      program.user_id,
      program.name,
      program.slug,
      program.api_key,
      program.destination_url,
      destinationToken(program.destination_url),
      program.offer_id ?? null,
      program.offer_locked ?? 0,
      program.convert_secret,
      program.campaign_key ?? null,
      program.group_id ?? null,
      program.traffic_source_id ?? null,
      program.tags ?? null,
      program.status ?? "active",
      program.created_at,
    )
    .run();
  if ((program.offer_locked ?? 0) === 0) await relinkUnlockedCampaigns(db, program.user_id);
}

export async function updateProgram(
  db: D1Database,
  programId: string,
  userId: string,
  updates: {
    name?: string;
    destination_url?: string | null;
    group_id?: string | null;
    traffic_source_id?: string | null;
    tags?: string | null;
    status?: string;
    lenient_postbacks?: number;
    offer_id?: string | null;
    offer_locked?: number;
  },
): Promise<Program | null> {
  const existing = await getProgram(db, programId, userId);
  if (!existing) return null;

  const next = {
    name: updates.name?.trim() || existing.name,
    destination_url:
      updates.destination_url === undefined
        ? existing.destination_url
        : updates.destination_url,
    group_id: updates.group_id === undefined ? existing.group_id : updates.group_id,
    traffic_source_id:
      updates.traffic_source_id === undefined
        ? existing.traffic_source_id
        : updates.traffic_source_id,
    tags: updates.tags === undefined ? existing.tags : updates.tags,
    status: updates.status ?? existing.status,
    lenient_postbacks: updates.lenient_postbacks ?? existing.lenient_postbacks,
    offer_id: updates.offer_id === undefined ? existing.offer_id : updates.offer_id,
    offer_locked: updates.offer_locked === undefined ? existing.offer_locked : updates.offer_locked,
  };

  await db
    .prepare(
      `UPDATE programs SET name = ?, destination_url = ?, destination_token = ?,
       offer_id = ?, offer_locked = ?,
       group_id = ?, traffic_source_id = ?, tags = ?, status = ?, lenient_postbacks = ?
       WHERE id = ? AND user_id = ?`,
    )
    .bind(
      next.name,
      next.destination_url,
      destinationToken(next.destination_url),
      next.offer_locked === 0 ? null : next.offer_id,
      next.offer_locked,
      next.group_id,
      next.traffic_source_id,
      next.tags,
      next.status,
      next.lenient_postbacks,
      programId,
      userId,
    )
    .run();

  if (next.offer_locked === 0) await relinkUnlockedCampaigns(db, userId);
  return getProgram(db, programId, userId);
}

export async function listAffiliates(db: D1Database, programId: string): Promise<Affiliate[]> {
  const { results } = await db
    .prepare(
      "SELECT id, program_id, name, code, created_at FROM affiliates WHERE program_id = ? ORDER BY created_at DESC",
    )
    .bind(programId)
    .all<Affiliate>();
  return results ?? [];
}

export async function getAffiliateByCode(db: D1Database, code: string) {
  return db
    .prepare("SELECT id, program_id, name, code, created_at FROM affiliates WHERE code = ?")
    .bind(code)
    .first<Affiliate>();
}

export async function createAffiliate(db: D1Database, affiliate: Affiliate) {
  await db
    .prepare("INSERT INTO affiliates (id, program_id, name, code, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(affiliate.id, affiliate.program_id, affiliate.name, affiliate.code, affiliate.created_at)
    .run();
}

export async function createAffiliateWithUniqueCode(
  db: D1Database,
  input: { program_id: string; name: string },
  maxAttempts = 8,
): Promise<Affiliate> {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const affiliate: Affiliate = {
      id: id("aff"),
      program_id: input.program_id,
      name: input.name,
      code: affiliateCode(),
      created_at: Date.now(),
    };
    try {
      await createAffiliate(db, affiliate);
      return affiliate;
    } catch (error) {
      if (isUniqueConstraintError(error)) continue;
      throw error;
    }
  }
  throw new Error("Could not generate unique affiliate code");
}

export async function getClickById(db: D1Database, clickId: string) {
  return db
    .prepare(
      "SELECT * FROM clicks WHERE id = ?",
    )
    .bind(clickId)
    .first<Click & { is_bot: number; is_unique: number; offer_id: string | null; traffic_source_id: string | null;
      lp_clicked_at: number | null; country: string | null; device_type: string | null }>();
}

const CLICK_CONTEXT_COLUMNS = [
  "country",
  "continent",
  "asn",
  "language",
  "connection",
  "region",
  "city",
  "device_type",
  "os",
  "browser",
  "isp",
  "referrer_domain",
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
  "external_id",
  "cost_cents",
  "visitor_hash",
] as const;

export type ClickContextColumns = Partial<
  Record<(typeof CLICK_CONTEXT_COLUMNS)[number], string | number | null>
>;

/** Traffic source of the click's campaign at click time (bind: program id). */
const CLICK_SOURCE_SQL =
  "FROM programs p JOIN traffic_sources ts ON ts.id = p.traffic_source_id WHERE p.id = ?";

export async function recordClick(
  db: D1Database,
  click: {
    id: string;
    program_id: string;
    affiliate_id: string;
    ip?: string | null;
    user_agent?: string | null;
    path_id?: string | null;
    lander_id?: string | null;
    offer_id?: string | null;
    /** Campaign creative id from `cr`, including an unknown or inactive id. */
    creative_id?: string | null;
    is_unique?: boolean;
    /**
     * When set, `is_unique` is computed inside the INSERT (no prior click with the
     * same visitor_hash on this campaign since this time): one D1 round trip.
     */
    unique_since?: number;
    is_bot?: boolean;
    created_at: number;
  } & ClickContextColumns,
) {
  const contextValues = CLICK_CONTEXT_COLUMNS.map((column) => click[column] ?? null);
  const costIndex = CLICK_CONTEXT_COLUMNS.indexOf("cost_cents");
  const contextPlaceholders = CLICK_CONTEXT_COLUMNS.map((column) =>
    // Without an explicit `cost`, snapshot the source's CPC/CPM cost now (history stays fixed).
    column === "cost_cents"
      ? `COALESCE(?, (SELECT CASE ts.cost_type WHEN 'cpc' THEN ts.default_cost_cents
          WHEN 'cpm' THEN ts.default_cost_cents / 1000.0 END ${CLICK_SOURCE_SQL}))`
      : "?",
  );
  const explicitCost = contextValues[costIndex];
  const uniqueInline = click.unique_since != null;
  const uniqueSql = uniqueInline
    ? "NOT EXISTS (SELECT 1 FROM clicks WHERE program_id = ? AND visitor_hash = ? AND created_at >= ?)"
    : "?";
  const uniqueBinds = uniqueInline
    ? [click.program_id, click.visitor_hash ?? null, click.unique_since!]
    : [click.is_unique === false ? 0 : 1];
  const row = await db
    .prepare(
      `INSERT INTO clicks (
        id, program_id, affiliate_id, ip, user_agent,
        path_id, lander_id, offer_id, creative_id, ${CLICK_CONTEXT_COLUMNS.join(", ")},
        traffic_source_id, cpa_cost_cents,
        is_unique, is_bot, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ${contextPlaceholders.join(", ")},
        (SELECT traffic_source_id FROM programs WHERE id = ?),
        CASE WHEN ? IS NULL THEN (SELECT CASE WHEN ts.cost_type = 'cpa' THEN ts.default_cost_cents END
          ${CLICK_SOURCE_SQL}) END,
        ${uniqueSql}, ?, ?) RETURNING is_unique`,
    )
    .bind(
      click.id,
      click.program_id,
      click.affiliate_id,
      click.ip ?? null,
      click.user_agent ?? null,
      click.path_id ?? null,
      click.lander_id ?? null,
      click.offer_id ?? null,
      click.creative_id ?? null,
      ...contextValues.flatMap((value, index) =>
        index === costIndex ? [value, click.program_id] : [value],
      ),
      click.program_id,
      explicitCost,
      click.program_id,
      ...uniqueBinds,
      click.is_bot ? 1 : 0,
      click.created_at,
    )
    .first<{ is_unique: number }>();
  return Boolean(row?.is_unique);
}

/** Unique = no click from the same ip+UA hash on this campaign within the window. */
export async function isUniqueVisitor(
  db: D1Database,
  programId: string,
  visitorHash: string,
  since: number,
): Promise<boolean> {
  const row = await db
    .prepare(
      "SELECT 1 AS hit FROM clicks WHERE program_id = ? AND visitor_hash = ? AND created_at >= ? LIMIT 1",
    )
    .bind(programId, visitorHash, since)
    .first<{ hit: number }>();
  return !row;
}

export type TrackedClick = {
  id: string;
  program_id: string;
  affiliate_id: string;
  path_id: string | null;
  lander_id: string | null;
  offer_id: string | null;
  external_id: string | null;
  country: string | null;
  lp_clicked_at: number | null;
  created_at: number;
} & Record<`sub${1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10}`, string | null>;

export async function getTrackedClick(db: D1Database, clickId: string) {
  return db
    .prepare(
      `SELECT id, program_id, affiliate_id, path_id, lander_id, offer_id, external_id, country,
        sub1, sub2, sub3, sub4, sub5, sub6, sub7, sub8, sub9, sub10, lp_clicked_at, created_at
       FROM clicks WHERE id = ?`,
    )
    .bind(clickId)
    .first<TrackedClick>();
}

export async function markLpClick(db: D1Database, clickId: string, at: number) {
  await db
    .prepare("UPDATE clicks SET lp_clicked_at = ? WHERE id = ? AND lp_clicked_at IS NULL")
    .bind(at, clickId)
    .run();
}

export async function getOfferForUser(db: D1Database, offerId: string, userId: string) {
  return db
    .prepare("SELECT id, url, payout_cents FROM offers WHERE id = ? AND user_id = ?")
    .bind(offerId, userId)
    .first<{ id: string; url: string; payout_cents: number }>();
}

export type ConversionInput = {
  id: string;
  program_id: string;
  affiliate_id: string;
  click_id?: string | null;
  order_id: string;
  amount_cents: number;
  status?: string;
  status2?: string | null;
  event?: string | null;
  currency?: string;
  warning_flags?: string | null;
  created_at: number;
};

export type ConversionRecordStatus = "created" | "updated" | "duplicate";

export type StoredConversion = {
  id: string;
  click_id: string | null;
  order_id: string;
  amount_cents: number;
  status: string;
  status2: string | null;
  event: string | null;
  currency: string;
  warning_flags: string | null;
};

/**
 * Insert a conversion. On (program_id, order_id) conflict:
 * - without `update`, or for a different click → "duplicate" (idempotent)
 * - with `update` → status/payout are updated when they changed (Binom status upsert);
 *   identical repeats stay "duplicate". Fields left undefined keep the stored value.
 */
export async function recordConversion(
  db: D1Database,
  conversion: ConversionInput,
  update?: { status?: string; status2?: string | null; amount_cents?: number },
  preStatements?: D1PreparedStatement[],
): Promise<{ status: ConversionRecordStatus; conversion: StoredConversion; previous_status?: string }> {
  const inserted: StoredConversion = {
    id: conversion.id,
    click_id: conversion.click_id ?? null,
    order_id: conversion.order_id,
    amount_cents: conversion.amount_cents,
    status: conversion.status ?? "lead",
    status2: conversion.status2 ?? null,
    event: conversion.event ?? null,
    currency: conversion.currency ?? "USD",
    warning_flags: conversion.warning_flags ?? null,
  };
  try {
    const insertStmt = db
      .prepare(
        `INSERT INTO conversions (
          id, program_id, affiliate_id, click_id, order_id,
          amount_cents, status, status2, event, currency, warning_flags, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        conversion.id,
        conversion.program_id,
        conversion.affiliate_id,
        inserted.click_id,
        inserted.order_id,
        inserted.amount_cents,
        inserted.status,
        inserted.status2,
        inserted.event,
        inserted.currency,
        inserted.warning_flags,
        conversion.created_at,
      );
    if (preStatements && preStatements.length > 0) {
      await db.batch([...preStatements, insertStmt]);
    } else {
      await insertStmt.run();
    }
    return { status: "created", conversion: inserted };
  } catch (error) {
    if (!isUniqueConstraintError(error)) throw error;
  }

  const existing = await db
    .prepare(
      `SELECT id, click_id, order_id, amount_cents, status, status2, event, currency, warning_flags
       FROM conversions WHERE program_id = ? AND order_id = ?`,
    )
    .bind(conversion.program_id, conversion.order_id)
    .first<StoredConversion>();
  if (!existing) return { status: "duplicate", conversion: inserted };
  if (existing.click_id !== inserted.click_id) {
    return { status: "duplicate", conversion: existing };
  }

  // A duplicate insert rolled back click enrichment too. Replay it only
  // after verifying the existing order belongs to this click.
  if (existing.click_id && preStatements?.length) await db.batch(preStatements);
  if (!update) return { status: "duplicate", conversion: existing };

  const next: StoredConversion = {
    ...existing,
    status: update.status ?? existing.status,
    status2: update.status2 === undefined ? existing.status2 : update.status2,
    amount_cents: update.amount_cents ?? existing.amount_cents,
  };
  if (
    next.status === existing.status &&
    next.status2 === existing.status2 &&
    next.amount_cents === existing.amount_cents
  ) {
    return { status: "duplicate", conversion: existing };
  }

  await db
    .prepare(
      "UPDATE conversions SET status = ?, status2 = ?, amount_cents = ?, updated_at = ? WHERE id = ?",
    )
    .bind(next.status, next.status2, next.amount_cents, Date.now(), existing.id)
    .run();
  return { status: "updated", conversion: next, previous_status: existing.status };
}

export type LogPage = { limit?: number; offset?: number; from?: number; to?: number };

function logWindow(alias: string, programId: string, page: LogPage) {
  const clauses = [`${alias}.program_id = ?`];
  const params: Array<string | number> = [programId];
  if (page.from !== undefined) {
    clauses.push(`${alias}.created_at >= ?`);
    params.push(page.from);
  }
  if (page.to !== undefined) {
    clauses.push(`${alias}.created_at <= ?`);
    params.push(page.to);
  }
  return { where: clauses.join(" AND "), params };
}

export async function listClickLog(
  db: D1Database,
  programId: string,
  page: LogPage = {},
  storageEnv?: Env,
): Promise<ClickLogRow[]> {
  if (storageEnv && hasTieredClickStorage(storageEnv)) {
    const tiered = await queryTieredClickLog({ ...storageEnv, DB: db }, programId, page);
    if (tiered) return tiered;
  }
  const { where, params } = logWindow("c", programId, page);
  const { results } = await db
    .prepare(
      `SELECT
        c.id, c.program_id, c.affiliate_id, c.ip, c.user_agent, c.created_at,
        a.name AS affiliate_name, a.code AS affiliate_code,
        EXISTS(SELECT 1 FROM conversions cv WHERE cv.click_id = c.id) AS converted
      FROM clicks c
      JOIN affiliates a ON a.id = c.affiliate_id
      WHERE ${where}
      ORDER BY c.created_at DESC
      LIMIT ? OFFSET ?`,
    )
    .bind(...params, page.limit ?? 50, page.offset ?? 0)
    .all<{
      id: string;
      program_id: string;
      affiliate_id: string;
      ip: string | null;
      user_agent: string | null;
      created_at: number;
      affiliate_name: string;
      affiliate_code: string;
      converted: number;
    }>();

  return (results ?? []).map((r) => ({
    id: r.id,
    program_id: r.program_id,
    affiliate_id: r.affiliate_id,
    ip: r.ip,
    user_agent: r.user_agent,
    created_at: r.created_at,
    affiliate_name: r.affiliate_name,
    affiliate_code: r.affiliate_code,
    converted: Boolean(r.converted),
  }));
}

async function programTzOffset(db: D1Database, programId: string, atMs: number): Promise<number> {
  const program = await db
    .prepare("SELECT user_id FROM programs WHERE id = ?")
    .bind(programId)
    .first<{ user_id: string }>();
  if (!program) return 0;
  return timeZoneOffsetMinutes(await getAccountTimezone(db, program.user_id), atMs);
}

export async function listConversionLog(
  db: D1Database,
  programId: string,
  page: LogPage = {},
): Promise<ConversionLogRow[]> {
  const { where, params } = logWindow("cv", programId, page);
  const offset = await programTzOffset(db, programId, page.from ?? Date.now());
  const { results } = await db
    .prepare(
      `SELECT
        cv.id, cv.program_id, cv.affiliate_id, cv.click_id, cv.order_id,
        cv.amount_cents, cv.status, cv.status2, cv.event, cv.currency, cv.warning_flags, cv.created_at,
        ${effectiveRevenueCentsSql(offset)} AS revenue_cents,
        ${effectiveRevenueCurrencySql(offset)} AS revenue_currency,
        a.name AS affiliate_name, a.code AS affiliate_code
      FROM conversions cv
      JOIN affiliates a ON a.id = cv.affiliate_id
      WHERE ${where}
      ORDER BY cv.created_at DESC
      LIMIT ? OFFSET ?`,
    )
    .bind(...params, page.limit ?? 50, page.offset ?? 0)
    .all<ConversionLogRow>();
  return results ?? [];
}

export async function getProgramStats(
  db: D1Database,
  program: Program,
  storageEnv?: Env,
): Promise<ProgramStats> {
  const tiered = storageEnv && hasTieredClickStorage(storageEnv)
    ? await queryTieredAffiliateTotals({ ...storageEnv, DB: db }, program.id)
    : null;
  const scanAll = !tiered || (tiered.d1Ranges === "all" && !tiered.excludeMaterializedWae);
  // Batch the independent reads (affiliates, account timezone, click totals, converted counts) into 1 D1 round trip.
  const [affiliatesRes, tzRes, convertedRes, clickRes] = await db.batch([
    db
      .prepare(
        "SELECT id, program_id, name, code, created_at FROM affiliates WHERE program_id = ? ORDER BY created_at DESC",
      )
      .bind(program.id),
    db.prepare("SELECT timezone FROM account_settings WHERE user_id = ?").bind(program.user_id),
    db
      .prepare(
        `SELECT cv.affiliate_id, COUNT(DISTINCT cv.click_id) AS count
         FROM conversions cv
         WHERE cv.program_id = ? AND cv.click_id IS NOT NULL AND ${approvedStatusSql("cv")}
         GROUP BY cv.affiliate_id`,
      )
      .bind(program.id),
    ...(scanAll ? [db.prepare(
      `SELECT affiliate_id, COUNT(*) AS count, COALESCE(SUM(is_bot), 0) AS bots
       FROM clicks WHERE program_id = ? GROUP BY affiliate_id`,
    ).bind(program.id)] : []),
  ]);
  const affiliates = (affiliatesRes.results ?? []) as Affiliate[];
  const tzRow = (tzRes.results?.[0] as { timezone?: string } | undefined) ?? null;
  let clickRows = { results: (clickRes?.results ?? []) as Array<{ affiliate_id: string; count: number; bots: number }> };
  const convertedRows = { results: (convertedRes.results ?? []) as Array<{ affiliate_id: string; count: number }> };

  // Merge WAE hot clicks + R2 archived days when tiered storage has data for this campaign.
  if (tiered) {
    if (tiered.d1Ranges !== "all" || tiered.excludeMaterializedWae || tiered.extraByAffiliate.size > 0) {
      const merged = new Map<string, { count: number; bots: number }>();
      const addAff = (affId: string, count: number, bots: number) => {
        const cur = merged.get(affId) ?? { count: 0, bots: 0 };
        cur.count += count;
        cur.bots += bots;
        merged.set(affId, cur);
      };
      const waeFilter = tiered.excludeMaterializedWae ? " AND substr(id, 1, 6) != 'clk_w_'" : "";
      if (tiered.d1Ranges === "all") {
        if (tiered.excludeMaterializedWae) {
          const filtered = await db
            .prepare(
              `SELECT affiliate_id, COUNT(*) AS count, COALESCE(SUM(is_bot), 0) AS bots
               FROM clicks WHERE program_id = ?${waeFilter} GROUP BY affiliate_id`,
            )
            .bind(program.id)
            .all<{ affiliate_id: string; count: number; bots: number }>();
          for (const r of filtered.results ?? []) addAff(r.affiliate_id, r.count, r.bots);
        } else {
          for (const r of clickRows.results) addAff(r.affiliate_id, r.count, r.bots);
        }
      } else {
        for (const range of tiered.d1Ranges) {
          const res = await db
            .prepare(
              `SELECT affiliate_id, COUNT(*) AS count, COALESCE(SUM(is_bot), 0) AS bots
               FROM clicks WHERE program_id = ? AND created_at >= ? AND created_at <= ?${waeFilter}
                 ${range.samplesOnly ? "AND user_agent = 'Capve Funnel Test'" : ""}
               GROUP BY affiliate_id`,
            )
            .bind(program.id, range.from, range.to)
            .all<{ affiliate_id: string; count: number; bots: number }>();
          for (const r of res.results ?? []) addAff(r.affiliate_id, r.count, r.bots);
        }
      }
      for (const [affId, extra] of tiered.extraByAffiliate) {
        addAff(affId, extra.clicks, extra.bots);
      }
      clickRows = {
        results: [...merged.entries()].map(([affiliate_id, v]) => ({
          affiliate_id,
          count: v.count,
          bots: v.bots,
        })),
      };
    }
  }
  const offset = timeZoneOffsetMinutes(tzRow?.timezone || "UTC", Date.now());
  const revenueCents = effectiveRevenueCentsSql(offset, "cv", joinedBrandIdSql("c", "p"));
  const revenueCurrency = effectiveRevenueCurrencySql(offset, "cv", joinedBrandIdSql("c", "p"));
  const conversionRows = await db
    .prepare(
      `SELECT cv.affiliate_id, cv.event, ${revenueCurrency} AS rev_cur,
         COUNT(DISTINCT COALESCE(cv.click_id, cv.id)) AS units,
         SUM(CASE WHEN cv.click_id IS NULL THEN 1 ELSE 0 END) AS clickless,
         COALESCE(SUM(${revenueCents}), 0) AS revenue
       FROM conversions cv
       LEFT JOIN clicks c ON c.id = cv.click_id
       JOIN programs p ON p.id = cv.program_id
       WHERE cv.program_id = ? AND ${approvedStatusSql("cv")}
       GROUP BY cv.affiliate_id, cv.event, rev_cur`,
    )
    .bind(program.id)
    .all<{
      affiliate_id: string;
      event: string | null;
      rev_cur: string | null;
      units: number;
      clickless: number;
      revenue: number;
    }>();

  type EventAcc = { count: number; revenue_by_currency: Record<string, number> };
  type ConvAcc = {
    count: number;
    revenue_by_currency: Record<string, number>;
    events: Record<string, EventAcc>;
  };
  const clicksBy = new Map((clickRows.results ?? []).map((r) => [r.affiliate_id, r.count]));
  const botsBy = new Map((clickRows.results ?? []).map((r) => [r.affiliate_id, r.bots]));
  const conversionsBy = new Map<string, ConvAcc>();
  const accFor = (affiliateId: string) => {
    let acc = conversionsBy.get(affiliateId);
    if (!acc) {
      acc = { count: 0, revenue_by_currency: {}, events: {} };
      conversionsBy.set(affiliateId, acc);
    }
    return acc;
  };
  for (const row of convertedRows.results ?? []) accFor(row.affiliate_id).count += row.count;
  const currencyCounts = new Map<string, number>();
  for (const row of conversionRows.results ?? []) {
    const acc = accFor(row.affiliate_id);
    const currency = row.rev_cur || "USD";
    acc.count += row.clickless;
    acc.revenue_by_currency[currency] = (acc.revenue_by_currency[currency] ?? 0) + row.revenue;
    currencyCounts.set(currency, (currencyCounts.get(currency) ?? 0) + row.units);
    if (row.event) {
      const ev = (acc.events[row.event] ??= { count: 0, revenue_by_currency: {} });
      ev.count += row.units;
      ev.revenue_by_currency[currency] = (ev.revenue_by_currency[currency] ?? 0) + row.revenue;
    }
  }
  const currency = primaryCurrency(currencyCounts);
  const eventMetrics = (events: Record<string, EventAcc>, clicks: number) =>
    computeEventMetrics(
      Object.fromEntries(
        Object.entries(events).map(([name, ev]) => [
          name,
          { count: ev.count, revenue_cents: ev.revenue_by_currency[currency] ?? 0 },
        ]),
      ),
      clicks,
      null,
    );
  const addTo = (target: Record<string, number>, source: Record<string, number>) => {
    for (const [key, value] of Object.entries(source)) target[key] = (target[key] ?? 0) + value;
  };

  const stats: AffiliateStats[] = affiliates.map((affiliate) => {
    const clickCount = clicksBy.get(affiliate.id) ?? 0;
    const botCount = botsBy.get(affiliate.id) ?? 0;
    // Bot clicks are listed separately and left out of CR denominators.
    const humanClicks = clickCount - botCount;
    const conversions = conversionsBy.get(affiliate.id);
    const conversionCount = conversions?.count ?? 0;
    const events = conversions?.events ?? {};
    return {
      ...affiliate,
      clicks: clickCount,
      bots: botCount,
      conversions: conversionCount,
      revenue_cents: conversions?.revenue_by_currency[currency] ?? 0,
      conversion_rate: conversionRatePct(conversionCount, humanClicks),
      events: Object.fromEntries(Object.entries(events).map(([name, ev]) => [name, ev.count])),
      event_metrics: eventMetrics(events, humanClicks),
      revenue_by_currency: conversions?.revenue_by_currency ?? {},
    };
  });

  const totals = { clicks: 0, bots: 0, conversions: 0, revenue_cents: 0 };
  const revenueByCurrency: Record<string, number> = {};
  const totalEvents: Record<string, EventAcc> = {};
  for (const row of stats) {
    totals.clicks += row.clicks;
    totals.bots += row.bots;
    totals.conversions += row.conversions;
    totals.revenue_cents += row.revenue_cents;
    addTo(revenueByCurrency, row.revenue_by_currency);
  }
  for (const acc of conversionsBy.values()) {
    for (const [name, ev] of Object.entries(acc.events)) {
      const total = (totalEvents[name] ??= { count: 0, revenue_by_currency: {} });
      total.count += ev.count;
      addTo(total.revenue_by_currency, ev.revenue_by_currency);
    }
  }

  return {
    program,
    totals: {
      ...totals,
      conversion_rate: conversionRatePct(totals.conversions, totals.clicks - totals.bots),
      events: Object.fromEntries(Object.entries(totalEvents).map(([name, ev]) => [name, ev.count])),
      event_metrics: eventMetrics(totalEvents, totals.clicks - totals.bots),
      revenue_by_currency: revenueByCurrency,
    },
    currency,
    affiliates: stats,
  };
}
