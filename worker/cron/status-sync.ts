import { recordStatusSyncResult } from "../db/sources";
import { openSecret } from "../lib/secret-box";
import type { Env } from "../types";
import type { FetchFn } from "./cost-providers";
import { mapAdcashCampaignStatus, mapPropellerCampaignStatus, type DeliveryStatus } from "./status-map";

/** Daily, on its own cron so it does not share a D1 invocation with retention or cost sync. */
export const STATUS_SYNC_CRON = "41 5 * * *";

/** Workers Free allows 50 D1 queries per invocation. This job stays under that. */
export const STATUS_SYNC_QUERY_BUDGET = 45;
/** Workers Free allows 50 subrequests. Token exchanges count. */
export const STATUS_SYNC_SUBREQUEST_BUDGET = 40;
/** Programs read per run. A full page resumes the next day; a short page starts over. */
export const STATUS_SYNC_PAGE = 30;

export const ADCASH_CLIENT_API = "https://adcash.myadcash.com/client-api/v1";
export const ADCASH_CLIENT_TOKEN_URL = `${ADCASH_CLIENT_API}/auth/token`;
const PROPELLER_ORIGIN = "https://ssp-api.propellerads.com";
const ADCASH_CAMPAIGN_PATH = /^\/client-api\/v1\/campaigns\/\d{1,15}$/;
const PROPELLER_CAMPAIGN_PATH = /^\/v5\/adv\/campaigns\/\d{1,15}$/;

export type StatusSyncResult = {
  programs_seen: number;
  updated: number;
  unchanged: number;
  skipped: number;
  failed: number;
  queries_used: number;
};

type Row = {
  mapping_id: string;
  user_id: string;
  traffic_source_id: string;
  program_id: string;
  external_campaign_id: string;
  program_status: string;
  api_provider: string;
  api_key_sealed: string | null;
  status_api_key_sealed: string | null;
  program_ord: string;
};

type ReadResult =
  | { kind: "status"; status: DeliveryStatus }
  | { kind: "unknown" }
  | { kind: "failed" }
  | { kind: "skipped" };

type Decision = {
  current: string;
  desired: DeliveryStatus | null;
  conflict: boolean;
  failed: boolean;
  unread: boolean;
};

/**
 * Rejects every network call that is not a campaign-status read or the Adcash
 * Client API token exchange. Pause, resume, bid and budget URLs never match.
 */
export function assertNetworkReadOnly(url: string, method?: string): void {
  const verb = (method ?? "GET").toUpperCase();
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("Refusing a network call with an invalid URL");
  }
  if (parsed.protocol !== "https:") throw new Error("Refusing a non-HTTPS network call");
  if (verb === "POST" && url === ADCASH_CLIENT_TOKEN_URL) return;
  if (verb !== "GET") throw new Error(`Refusing ${verb} to the advertising network`);
  const path = parsed.pathname.replace(/\/+$/, "");
  const adcash = parsed.origin === "https://adcash.myadcash.com" && ADCASH_CAMPAIGN_PATH.test(path);
  const propeller = parsed.origin === PROPELLER_ORIGIN && PROPELLER_CAMPAIGN_PATH.test(path);
  if (!adcash && !propeller) throw new Error("Refusing a read outside the campaign status endpoints");
}

const ELIGIBLE = `
  p.status IN ('active', 'paused')
  AND (
    (s.api_provider = 'propellerads' AND IFNULL(TRIM(s.api_key_sealed), '') != '')
    OR (s.api_provider = 'adcash' AND IFNULL(TRIM(s.status_api_key_sealed), '') != '')
  )`;

function campaignRecord(body: unknown): Record<string, unknown> | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const record = body as Record<string, unknown>;
  const data = record.data;
  if (data && typeof data === "object" && !Array.isArray(data)) return data as Record<string, unknown>;
  return record;
}

async function readJson(
  fetchFn: FetchFn,
  url: string,
  init: RequestInit,
): Promise<{ ok: true; body: unknown } | { ok: false }> {
  assertNetworkReadOnly(url, init.method);
  let response: Response;
  try {
    response = await fetchFn(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(15_000) });
  } catch {
    return { ok: false };
  }
  if (!response.ok || (response.status >= 300 && response.status < 400)) {
    await response.body?.cancel().catch(() => {});
    return { ok: false };
  }
  try {
    return { ok: true, body: await response.json() };
  } catch {
    return { ok: false };
  }
}

function observe(decisions: Map<string, Decision>, row: Row, result: ReadResult) {
  const decision = decisions.get(row.program_id) ?? {
    current: row.program_status,
    desired: null,
    conflict: false,
    failed: false,
    unread: false,
  };
  decision.current = row.program_status;
  if (result.kind === "failed") decision.failed = true;
  else if (result.kind === "status") {
    if (decision.desired && decision.desired !== result.status) decision.conflict = true;
    else decision.desired = result.status;
  } else decision.unread = true;
  decisions.set(row.program_id, decision);
}

function readsFor(rows: Row[], exchanged: Set<string>): number {
  let reads = 0;
  const sources = new Set<string>();
  for (const row of rows) {
    if (!/^\d{1,15}$/.test(row.external_campaign_id.trim())) continue;
    reads += 1;
    if (row.api_provider === "adcash" && !exchanged.has(row.traffic_source_id)) sources.add(row.traffic_source_id);
  }
  return reads + sources.size;
}

/**
 * Reads linked Adcash and PropellerAds campaign status and copies it onto the
 * Capve campaign (active or paused). The network is the source of truth for a
 * linked campaign: a manual change stands until the next successful read.
 * Unlinked campaigns, archived campaigns, unknown statuses and failed reads
 * are left unchanged. One failure does not stop the rest of the run.
 * Nothing is paused, resumed or edited on the networks.
 */
export async function syncCampaignStatuses(
  env: Pick<Env, "DB" | "AUTH_SECRET">,
  options: { fetchFn?: FetchFn; pageSize?: number; subrequestBudget?: number } = {},
): Promise<StatusSyncResult> {
  const fetchFn = options.fetchFn ?? fetch;
  const pageSize = options.pageSize ?? STATUS_SYNC_PAGE;
  const subrequestBudget = options.subrequestBudget ?? STATUS_SYNC_SUBREQUEST_BUDGET;
  const result: StatusSyncResult = {
    programs_seen: 0,
    updated: 0,
    unchanged: 0,
    skipped: 0,
    failed: 0,
    queries_used: 0,
  };
  const db = env.DB;

  const count = () => {
    result.queries_used += 1;
    if (result.queries_used > STATUS_SYNC_QUERY_BUDGET) {
      throw new Error("status sync stopped: D1 query budget reached");
    }
  };

  count();
  const progress = await db
    .prepare("SELECT cursor FROM status_sync_progress WHERE id = 1")
    .first<{ cursor: string }>();
  const cursor = progress?.cursor ?? "";

  count();
  const listed = await db
    .prepare(
      `SELECT m.id AS mapping_id, m.user_id, m.traffic_source_id, m.program_id,
              m.external_campaign_id, p.status AS program_status, s.api_provider,
              s.api_key_sealed, s.status_api_key_sealed, chosen.ord AS program_ord
       FROM (
         SELECT m.program_id AS program_id, MIN(m.id) AS ord
         FROM traffic_source_campaign_mapping m
         JOIN programs p ON p.id = m.program_id AND p.user_id = m.user_id
         JOIN traffic_source_settings s ON s.traffic_source_id = m.traffic_source_id AND s.user_id = m.user_id
         WHERE ${ELIGIBLE}
         GROUP BY m.program_id
         HAVING MIN(m.id) > ?
         ORDER BY MIN(m.id)
         LIMIT ?
       ) chosen
       JOIN traffic_source_campaign_mapping m ON m.program_id = chosen.program_id
       JOIN programs p ON p.id = m.program_id AND p.user_id = m.user_id
       JOIN traffic_source_settings s ON s.traffic_source_id = m.traffic_source_id AND s.user_id = m.user_id
       WHERE ${ELIGIBLE}
       ORDER BY chosen.ord, m.id`,
    )
    .bind(cursor, pageSize)
    .all<Row>();
  const rows = listed.results ?? [];

  const groups: Row[][] = [];
  for (const row of rows) {
    const last = groups[groups.length - 1];
    if (last && last[0].program_id === row.program_id) last.push(row);
    else groups.push([row]);
  }

  const decisions = new Map<string, Decision>();
  const exchanged = new Set<string>();
  const accessBySource = new Map<string, string | null>();
  const credentialBySource = new Map<string, string | null>();
  /** Per-source outcome for the API connections page. First failure wins. */
  const sourceSync = new Map<string, string | null>();
  let readsUsed = 0;
  const handled: Row[][] = [];

  const markSource = (sourceId: string, error: string | null) => {
    if (!sourceSync.has(sourceId)) {
      sourceSync.set(sourceId, error);
      return;
    }
    if (error && sourceSync.get(sourceId) == null) sourceSync.set(sourceId, error);
  };

  const credential = async (row: Row): Promise<string | null> => {
    if (credentialBySource.has(row.traffic_source_id)) return credentialBySource.get(row.traffic_source_id) ?? null;
    const sealed = row.api_provider === "adcash" ? row.status_api_key_sealed : row.api_key_sealed;
    let opened: string | null = null;
    if (sealed) {
      try {
        opened = await openSecret(sealed, env.AUTH_SECRET);
      } catch {
        opened = null;
      }
    }
    credentialBySource.set(row.traffic_source_id, opened);
    return opened;
  };

  for (const group of groups) {
    const needed = readsFor(group, exchanged);
    if (needed > STATUS_SYNC_SUBREQUEST_BUDGET) {
      for (const row of group) observe(decisions, row, { kind: "skipped" });
      handled.push(group);
      continue;
    }
    if (readsUsed + needed > subrequestBudget) break;
    for (const row of group) {
      const externalId = row.external_campaign_id.trim();
      if (!/^\d{1,15}$/.test(externalId)) {
        observe(decisions, row, { kind: "skipped" });
        continue;
      }
      try {
        const secret = await credential(row);
        if (!secret) {
          markSource(row.traffic_source_id, "Status API credential could not be opened");
          observe(decisions, row, { kind: "failed" });
          continue;
        }
        if (row.api_provider === "adcash") {
          if (!accessBySource.has(row.traffic_source_id)) {
            readsUsed += 1;
            exchanged.add(row.traffic_source_id);
            const exchangedToken = await readJson(fetchFn, ADCASH_CLIENT_TOKEN_URL, {
              method: "POST",
              headers: { Accept: "application/json", "Content-Type": "application/json" },
              body: JSON.stringify({ api_token: secret }),
            });
            const access = exchangedToken.ok
              ? (campaignRecord(exchangedToken.body)?.access_token ?? null)
              : null;
            accessBySource.set(
              row.traffic_source_id,
              typeof access === "string" && access.trim() ? access : null,
            );
            if (!accessBySource.get(row.traffic_source_id)) {
              markSource(row.traffic_source_id, "Client API token exchange failed");
            }
          }
          const access = accessBySource.get(row.traffic_source_id);
          if (!access) {
            markSource(row.traffic_source_id, "Client API token exchange failed");
            observe(decisions, row, { kind: "failed" });
            continue;
          }
          readsUsed += 1;
          const loaded = await readJson(fetchFn, `${ADCASH_CLIENT_API}/campaigns/${externalId}`, {
            method: "GET",
            headers: { Accept: "application/json", Authorization: `Bearer ${access}` },
          });
          if (!loaded.ok) {
            markSource(row.traffic_source_id, "Campaign status read failed");
            observe(decisions, row, { kind: "failed" });
            continue;
          }
          const status = mapAdcashCampaignStatus(campaignRecord(loaded.body)?.status);
          markSource(row.traffic_source_id, null);
          observe(decisions, row, status ? { kind: "status", status } : { kind: "unknown" });
          continue;
        }
        readsUsed += 1;
        const loaded = await readJson(fetchFn, `${PROPELLER_ORIGIN}/v5/adv/campaigns/${externalId}`, {
          method: "GET",
          headers: { Accept: "application/json", Authorization: `Bearer ${secret}` },
        });
        if (!loaded.ok) {
          markSource(row.traffic_source_id, "Campaign status read failed");
          observe(decisions, row, { kind: "failed" });
          continue;
        }
        const record = campaignRecord(loaded.body);
        const status = mapPropellerCampaignStatus(record?.status, record?.is_archived);
        markSource(row.traffic_source_id, null);
        observe(decisions, row, status ? { kind: "status", status } : { kind: "unknown" });
      } catch (err) {
        console.error("[status-sync] campaign skipped", {
          trafficSourceId: row.traffic_source_id,
          programId: row.program_id,
          reason: err instanceof Error ? err.name : "error",
        });
        markSource(row.traffic_source_id, "Campaign status read failed");
        observe(decisions, row, { kind: "failed" });
      }
    }
    handled.push(group);
  }

  const changes: Array<{ id: string; status: DeliveryStatus }> = [];
  for (const group of handled) {
    const decision = decisions.get(group[0].program_id);
    if (!decision) continue;
    result.programs_seen += 1;
    if (decision.failed) {
      result.failed += 1;
      continue;
    }
    if (decision.conflict || decision.unread || !decision.desired || decision.desired === decision.current) {
      if (decision.conflict || decision.unread || !decision.desired) result.skipped += 1;
      else result.unchanged += 1;
      continue;
    }
    if (decision.current !== "active" && decision.current !== "paused") {
      result.skipped += 1;
      continue;
    }
    changes.push({ id: group[0].program_id, status: decision.desired });
  }

  const chunkSize = 20;
  for (let index = 0; index < changes.length; index += chunkSize) {
    const chunk = changes.slice(index, index + chunkSize);
    const when = chunk.map(() => "WHEN ? THEN ?").join(" ");
    const ids = chunk.map(() => "?").join(", ");
    const binds: string[] = [];
    for (const change of chunk) binds.push(change.id, change.status);
    for (const change of chunk) binds.push(change.id);
    count();
    const written = await db
      .prepare(
        `UPDATE programs SET status = CASE id ${when} ELSE status END
         WHERE id IN (${ids}) AND status IN ('active', 'paused')`,
      )
      .bind(...binds)
      .run();
    result.updated += written.meta.changes ?? 0;
  }

  let nextCursor = cursor;
  if (groups.length === 0) nextCursor = "";
  else if (handled.length === 0) nextCursor = cursor;
  else if (handled.length < groups.length) nextCursor = handled[handled.length - 1][0].program_ord;
  else if (groups.length < pageSize) nextCursor = "";
  else {
    const last = handled[handled.length - 1][0].program_ord;
    count();
    const more = await db
      .prepare(
        `SELECT m.program_id
         FROM traffic_source_campaign_mapping m
         JOIN programs p ON p.id = m.program_id AND p.user_id = m.user_id
         JOIN traffic_source_settings s ON s.traffic_source_id = m.traffic_source_id AND s.user_id = m.user_id
         WHERE ${ELIGIBLE}
         GROUP BY m.program_id
         HAVING MIN(m.id) > ?
         LIMIT 1`,
      )
      .bind(last)
      .first();
    nextCursor = more ? last : "";
  }

  for (const [sourceId, error] of sourceSync) {
    if (result.queries_used >= STATUS_SYNC_QUERY_BUDGET) break;
    count();
    await recordStatusSyncResult(db, sourceId, error);
  }

  count();
  await db.prepare("UPDATE status_sync_progress SET cursor = ? WHERE id = 1").bind(nextCursor).run();
  return result;
}

export type OneProgramStatusSyncResult = {
  program_id: string;
  updated: boolean;
  status: string | null;
  reason: string | null;
};

/**
 * Immediately sync status for one Capve campaign from its linked external IDs.
 * Used after the user confirms a Campaign ID link suggestion.
 */
export async function syncOneProgramStatus(
  env: Pick<Env, "DB" | "AUTH_SECRET">,
  programId: string,
  options: { fetchFn?: FetchFn } = {},
): Promise<OneProgramStatusSyncResult> {
  const fetchFn = options.fetchFn ?? fetch;
  const { results } = await env.DB.prepare(
    `SELECT m.id AS mapping_id, m.user_id, m.traffic_source_id, m.program_id,
            m.external_campaign_id, p.status AS program_status, s.api_provider,
            s.api_key_sealed, s.status_api_key_sealed, m.id AS program_ord
     FROM traffic_source_campaign_mapping m
     JOIN programs p ON p.id = m.program_id AND p.user_id = m.user_id
     JOIN traffic_source_settings s ON s.traffic_source_id = m.traffic_source_id AND s.user_id = m.user_id
     WHERE m.program_id = ? AND ${ELIGIBLE}`,
  )
    .bind(programId)
    .all<Row>();
  const rows = results ?? [];
  if (rows.length === 0) {
    return { program_id: programId, updated: false, status: null, reason: "no_eligible_mapping" };
  }

  const decisions = new Map<string, Decision>();
  const credentialBySource = new Map<string, string | null>();
  const accessBySource = new Map<string, string | null>();
  const exchanged = new Set<string>();

  const credential = async (row: Row): Promise<string | null> => {
    if (credentialBySource.has(row.traffic_source_id)) return credentialBySource.get(row.traffic_source_id) ?? null;
    const sealed = row.api_provider === "adcash" ? row.status_api_key_sealed : row.api_key_sealed;
    let opened: string | null = null;
    if (sealed) {
      try {
        opened = await openSecret(sealed, env.AUTH_SECRET);
      } catch {
        opened = null;
      }
    }
    credentialBySource.set(row.traffic_source_id, opened);
    return opened;
  };

  for (const row of rows) {
    const externalId = row.external_campaign_id.trim();
    if (!/^\d{1,15}$/.test(externalId)) {
      observe(decisions, row, { kind: "skipped" });
      continue;
    }
    try {
      const secret = await credential(row);
      if (!secret) {
        observe(decisions, row, { kind: "failed" });
        continue;
      }
      if (row.api_provider === "adcash") {
        if (!accessBySource.has(row.traffic_source_id)) {
          exchanged.add(row.traffic_source_id);
          const exchangedToken = await readJson(fetchFn, ADCASH_CLIENT_TOKEN_URL, {
            method: "POST",
            headers: { Accept: "application/json", "Content-Type": "application/json" },
            body: JSON.stringify({ api_token: secret }),
          });
          const access = exchangedToken.ok
            ? (campaignRecord(exchangedToken.body)?.access_token ?? null)
            : null;
          accessBySource.set(
            row.traffic_source_id,
            typeof access === "string" && access.trim() ? access : null,
          );
        }
        const access = accessBySource.get(row.traffic_source_id);
        if (!access) {
          observe(decisions, row, { kind: "failed" });
          continue;
        }
        const loaded = await readJson(fetchFn, `${ADCASH_CLIENT_API}/campaigns/${externalId}`, {
          method: "GET",
          headers: { Accept: "application/json", Authorization: `Bearer ${access}` },
        });
        if (!loaded.ok) {
          observe(decisions, row, { kind: "failed" });
          continue;
        }
        const status = mapAdcashCampaignStatus(campaignRecord(loaded.body)?.status);
        observe(decisions, row, status ? { kind: "status", status } : { kind: "unknown" });
        continue;
      }
      const loaded = await readJson(fetchFn, `${PROPELLER_ORIGIN}/v5/adv/campaigns/${externalId}`, {
        method: "GET",
        headers: { Accept: "application/json", Authorization: `Bearer ${secret}` },
      });
      if (!loaded.ok) {
        observe(decisions, row, { kind: "failed" });
        continue;
      }
      const record = campaignRecord(loaded.body);
      const status = mapPropellerCampaignStatus(record?.status, record?.is_archived);
      observe(decisions, row, status ? { kind: "status", status } : { kind: "unknown" });
    } catch {
      observe(decisions, row, { kind: "failed" });
    }
  }

  const decision = decisions.get(programId);
  if (!decision) {
    return { program_id: programId, updated: false, status: null, reason: "unread" };
  }
  if (decision.failed) {
    return { program_id: programId, updated: false, status: null, reason: "failed" };
  }
  if (decision.conflict || decision.unread || !decision.desired) {
    return { program_id: programId, updated: false, status: decision.desired, reason: "skipped" };
  }
  if (decision.desired === decision.current) {
    return { program_id: programId, updated: false, status: decision.desired, reason: "unchanged" };
  }
  if (decision.current !== "active" && decision.current !== "paused") {
    return { program_id: programId, updated: false, status: decision.desired, reason: "skipped" };
  }
  await env.DB.prepare(
    `UPDATE programs SET status = ? WHERE id = ? AND status IN ('active', 'paused')`,
  )
    .bind(decision.desired, programId)
    .run();
  return { program_id: programId, updated: true, status: decision.desired, reason: null };
}
