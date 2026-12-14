import type { Env } from "../types";
import { queryWaeSql, waeDatasetName } from "./wae-clicks";

type Batch = { id: string; points: number; sent_at: number | null };

export const pointId = (batch: Batch, index: number) => `${batch.id}:${index}`;

export async function visiblePoints(env: Env, batch: Batch): Promise<Set<string>> {
  const ids = Array.from({ length: batch.points }, (_, i) => pointId(batch, i));
  const rows = await queryWaeSql(env,
    `SELECT blob17 AS point_id FROM ${waeDatasetName(env)}
     WHERE blob1 = 'cost_adj' AND blob17 IN (${ids.map(id => `'${id}'`).join(",")})
     GROUP BY point_id`);
  return new Set(rows.map(row => String(row.point_id)).filter(id => ids.includes(id)));
}
