import { approvedStatusSql } from "../lib/metrics";
import type { CreativeStatus } from "../lib/creatives";
import { id } from "../lib/utils";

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

/** Oldest active creative on the campaign. Used only when the requested one cannot be sent. */
export async function firstActiveCreativeUrl(db: D1Database, programId: string) {
  const row = await db
    .prepare(
      `SELECT destination_url FROM campaign_creatives
       WHERE program_id = ? AND status = 'active'
       ORDER BY created_at ASC
       LIMIT 1`,
    )
    .bind(programId)
    .first<{ destination_url: string }>();
  return row?.destination_url ?? null;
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

export async function listCampaignCreatives(db: D1Database, programId: string) {
  const { results } = await db
    .prepare(
      `SELECT id, program_id, name, destination_url, status, created_at, updated_at
       FROM campaign_creatives WHERE program_id = ?
       ORDER BY created_at ASC`,
    )
    .bind(programId)
    .all<CreativeRow>();
  const creatives = results ?? [];
  if (creatives.length === 0) return { creatives, history: [] as CreativeHistoryRow[], clicks: new Map<string, number>() };

  const ids = creatives.map((row) => row.id);
  const marks = ids.map(() => "?").join(",");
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
    db
      .prepare(
        `SELECT creative_id AS id, COUNT(*) AS n FROM clicks
         WHERE program_id = ? AND creative_id IN (${marks})
         GROUP BY creative_id`,
      )
      .bind(programId, ...ids)
      .all<{ id: string; n: number }>(),
  ]);
  const clicks = new Map<string, number>();
  for (const row of clickResult.results ?? []) clicks.set(row.id, row.n);
  return { creatives, history: historyResult.results ?? [], clicks };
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

export async function creativeHasClicks(db: D1Database, programId: string, creativeId: string) {
  const row = await db
    .prepare(
      `SELECT 1 AS hit FROM clicks WHERE program_id = ? AND creative_id = ? LIMIT 1`,
    )
    .bind(programId, creativeId)
    .first<{ hit: number }>();
  return Boolean(row);
}

export async function deleteCampaignCreative(db: D1Database, programId: string, creativeId: string) {
  await db.batch([
    db.prepare("DELETE FROM campaign_creative_history WHERE creative_id = ? AND program_id = ?").bind(creativeId, programId),
    db.prepare("DELETE FROM campaign_creatives WHERE id = ? AND program_id = ?").bind(creativeId, programId),
  ]);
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

function timeClause(from: number | undefined, to: number | undefined, alias: string) {
  const clauses: string[] = [];
  const binds: number[] = [];
  if (from != null) {
    clauses.push(`${alias}.created_at >= ?`);
    binds.push(from);
  }
  if (to != null) {
    clauses.push(`${alias}.created_at <= ?`);
    binds.push(to);
  }
  return { sql: clauses.length ? ` AND ${clauses.join(" AND ")}` : "", binds };
}

/** Capve creative id wins. Otherwise the network creative slot (creativeid / bannerid). */
function creativeKeySql(slot: string | null): string {
  const network = slot && SUB_SLOTS.has(slot) ? `NULLIF(TRIM(c.${slot}), '')` : "NULL";
  return `CASE WHEN c.creative_id IS NOT NULL AND c.creative_id != '' THEN c.creative_id ELSE ${network} END`;
}

export async function creativeClickStats(
  db: D1Database,
  programId: string,
  slot: string | null,
  range: { from?: number; to?: number },
): Promise<{ rows: CreativeClickStat[]; currency: string }> {
  const key = creativeKeySql(slot);
  const clickTime = timeClause(range.from, range.to, "c");
  const convTime = timeClause(range.from, range.to, "cv");
  const approved = approvedStatusSql("cv");
  const [currencyRow, clicks, events, cpa] = await Promise.all([
    db
      .prepare(
        `SELECT UPPER(COALESCE(ts.currency, 'USD')) AS currency
         FROM programs p
         LEFT JOIN traffic_sources ts ON ts.id = p.traffic_source_id
         WHERE p.id = ?`,
      )
      .bind(programId)
      .first<{ currency: string }>(),
    db
      .prepare(
        `SELECT ${key} AS k,
           COUNT(*) AS clicks,
           COALESCE(SUM(c.is_bot), 0) AS bot_clicks,
           COALESCE(SUM(CASE WHEN c.is_bot = 0 THEN c.cost_cents END), 0) AS cost
         FROM clicks c
         WHERE c.program_id = ?${clickTime.sql}
         GROUP BY k`,
      )
      .bind(programId, ...clickTime.binds)
      .all<{ k: string | null; clicks: number; bot_clicks: number; cost: number }>(),
    db
      .prepare(
        `SELECT ${key} AS k, cv.event AS ev, UPPER(COALESCE(cv.currency, 'USD')) AS cur,
           COUNT(DISTINCT cv.click_id) AS n,
           COALESCE(SUM(cv.amount_cents), 0) AS revenue
         FROM conversions cv
         JOIN clicks c ON c.id = cv.click_id
         WHERE cv.program_id = ? AND c.program_id = cv.program_id
           AND ${approved}${convTime.sql}
         GROUP BY k, ev, cur`,
      )
      .bind(programId, ...convTime.binds)
      .all<{ k: string | null; ev: string | null; cur: string | null; n: number; revenue: number }>(),
    db
      .prepare(
        `SELECT k, COALESCE(SUM(cpa), 0) AS cpa FROM (
           SELECT MAX(${key}) AS k,
             MAX(CASE WHEN c.is_bot = 0 THEN COALESCE(c.cpa_cost_cents, 0) ELSE 0 END) AS cpa
           FROM conversions cv
           JOIN clicks c ON c.id = cv.click_id
           WHERE cv.program_id = ? AND c.program_id = cv.program_id
             AND ${approved}${clickTime.sql}
           GROUP BY cv.click_id
         ) GROUP BY k`,
      )
      .bind(programId, ...clickTime.binds)
      .all<{ k: string | null; cpa: number }>(),
  ]);

  const groups = new Map<string, CreativeClickStat>();
  const get = (keyValue: string | null) => {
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
  };
  for (const row of clicks.results ?? []) {
    const acc = get(row.k);
    acc.clicks = row.clicks;
    acc.bot_clicks = row.bot_clicks;
    acc.cost_cents += row.cost;
  }
  for (const row of cpa.results ?? []) {
    get(row.k).cost_cents += row.cpa;
  }
  for (const row of events.results ?? []) {
    const acc = get(row.k);
    const code = row.cur || "USD";
    acc.revenue_by_currency[code] = (acc.revenue_by_currency[code] ?? 0) + row.revenue;
    if (row.ev === "registration") acc.registrations += row.n;
    if (row.ev === "ftd") acc.ftds += row.n;
  }
  return { rows: [...groups.values()], currency: currencyRow?.currency || "USD" };
}
