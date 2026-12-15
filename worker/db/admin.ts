import type { Env } from "../types";
import { countR2ArchivedDayClicks } from "../lib/click-archive";
import { loadTieredClickPlan } from "../lib/click-query";
import { isWaeReadReady, queryWaeSql, waeDatasetName } from "../lib/wae-clicks";

async function platformClicks(env: Env): Promise<number | null> {
  if (!isWaeReadReady(env)) return null;
  const programs = await env.DB.prepare("SELECT id FROM programs").all<{ id: string }>();
  const ids = programs.results.map((p) => p.id);
  const now = Date.now();
  const plan = await loadTieredClickPlan(env, ids, new Map(ids.map((id) => [id, { from: 0, to: now }])), { now });
  let total = 0;
  const live = new Map<string, { from: number; to: number; ids: Set<string> }>();
  for (const part of plan.byProgram.values()) {
    for (const day of part.r2Days) total += await countR2ArchivedDayClicks(env, day);
    for (const { from, to } of part.waeRanges) {
      const key = `${from}:${to}`;
      const group = live.get(key) ?? { from, to, ids: new Set<string>() };
      group.ids.add(part.programId);
      live.set(key, group);
    }
  }
  // Include local-only clicks (funnel samples + unarchived legacy rows) stored in converted_clicks.
  const samples = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM converted_clicks WHERE local_only = 1",
  ).first<number>("n");
  total += samples ?? 0;

  // Campaigns usually share the same hot interval. Query that interval once.
  for (const { from, to, ids: programIds } of live.values()) {
    const rows = await queryWaeSql<{ program_id: string; clicks: number }>(
      env,
      `SELECT index1 AS program_id, SUM(double2 * _sample_interval) AS clicks
       FROM ${waeDatasetName(env)} WHERE double1 >= ${from} AND double1 <= ${to} GROUP BY program_id`,
    );
    for (const row of rows) if (programIds.has(row.program_id)) total += Math.round(Number(row.clicks));
  }
  return total;
}

export type PlatformOverview = {
  users: number;
  programs: number;
  affiliates: number;
  clicks: number | null;
  conversions: number;
  revenue_cents: number;
};

export type PlatformUserRow = {
  id: string;
  email: string;
  name: string | null;
  is_platform_admin: number;
  program_count: number;
  created_at: number;
};

export async function getPlatformOverview(db: D1Database, env?: Env): Promise<PlatformOverview> {
  const clicks = env ? await platformClicks({ ...env, DB: db }).catch(() => null) : null;
  const row = await db
    .prepare(
      `SELECT
        (SELECT COUNT(*) FROM users) AS users,
        (SELECT COUNT(*) FROM programs) AS programs,
        (SELECT COUNT(*) FROM affiliates) AS affiliates,
        ? AS clicks,
        (SELECT COUNT(*) FROM conversions) AS conversions,
        (SELECT COALESCE(SUM(amount_cents), 0) FROM conversions) AS revenue_cents`,
    )
    .bind(clicks)
    .first<PlatformOverview>();
  return (
    row ?? {
      users: 0,
      programs: 0,
      affiliates: 0,
      clicks: null,
      conversions: 0,
      revenue_cents: 0,
    }
  );
}

export async function listPlatformUsers(
  db: D1Database,
  limit = 50,
  offset = 0,
): Promise<{ users: PlatformUserRow[]; total: number }> {
  const totalRow = await db.prepare("SELECT COUNT(*) AS total FROM users").first<{ total: number }>();
  const { results } = await db
    .prepare(
      `SELECT
        u.id,
        u.email,
        u.name,
        u.is_platform_admin,
        u.created_at,
        (SELECT COUNT(*) FROM programs p WHERE p.user_id = u.id) AS program_count
      FROM users u
      ORDER BY u.created_at DESC
      LIMIT ? OFFSET ?`,
    )
    .bind(limit, offset)
    .all<PlatformUserRow>();

  return { users: results ?? [], total: totalRow?.total ?? 0 };
}
