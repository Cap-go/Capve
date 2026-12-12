import type { Env } from "../types";
import { queryWaeSql, waeDatasetName } from "./wae-clicks";

type Batch = { id: string; points: number; sent_at: number | null };

export const pointId = (batch: Batch, index: number) => `${batch.id}:${index}`;

export async function visiblePoints(env: Env, batch: Batch): Promise<Set<string>> {
  const ids = Array.from({ length: batch.points }, (_, i) => pointId(batch, i));
  const rows = await queryWaeSql(env,
    `SELECT blob17 AS point_id FROM ${waeDatasetName(env)}
     WHERE blob1 = 'cost_adj' AND blob17 IN (${ids.map(id => `'${id}'`).join(",")})
     GROUP BY blob17`);
  return new Set(rows.map(row => String(row.point_id)).filter(id => ids.includes(id)));
}

/** Check before reading spend. An update that starts later also bumps the snapshot version. */
export async function archiveCostsVisible(env: Env, programId: string, day: string): Promise<boolean> {
  const batches = await env.DB.prepare(
    `SELECT b.id, b.points, b.sent_at FROM wae_cost_batch_days d
     JOIN wae_cost_batches b ON b.id = d.batch_id WHERE d.program_id = ? AND d.day = ?`,
  ).bind(programId, day).all<Batch>();
  for (const batch of batches.results) {
    if (batch.sent_at == null || (await visiblePoints(env, batch)).size !== batch.points) return false;
    // The entire batch is visible, including points targeting other days or campaigns.
    await env.DB.prepare("DELETE FROM wae_cost_batches WHERE id = ?").bind(batch.id).run();
  }
  return true;
}
