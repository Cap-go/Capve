import { id } from "../lib/utils";

export type MappingMatchKind = "landing_url" | "name_guess" | "unmatched" | "external" | "unread";

export type MappingSuggestion = {
  id: string;
  user_id: string;
  traffic_source_id: string;
  external_campaign_id: string;
  suggested_program_id: string | null;
  match_kind: MappingMatchKind;
  match_detail: string | null;
  external_name: string | null;
  spend_cents: number;
  ignored: number;
  updated_at: number;
};

export async function upsertMappingSuggestion(
  db: D1Database,
  input: {
    userId: string;
    trafficSourceId: string;
    externalCampaignId: string;
    suggestedProgramId: string | null;
    matchKind: MappingMatchKind;
    matchDetail: string | null;
    externalName: string | null;
    spendCents: number;
    updatedAt?: number;
  },
): Promise<MappingSuggestion> {
  const updatedAt = input.updatedAt ?? Date.now();
  const existing = await db
    .prepare(
      `SELECT id, ignored FROM traffic_source_mapping_suggestions
       WHERE traffic_source_id = ? AND external_campaign_id = ?`,
    )
    .bind(input.trafficSourceId, input.externalCampaignId)
    .first<{ id: string; ignored: number }>();
  const rowId = existing?.id ?? id("mapsug");
  const ignored = existing?.ignored ?? 0;
  await db
    .prepare(
      `INSERT INTO traffic_source_mapping_suggestions (
         id, user_id, traffic_source_id, external_campaign_id, suggested_program_id,
         match_kind, match_detail, external_name, spend_cents, ignored, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(traffic_source_id, external_campaign_id) DO UPDATE SET
         suggested_program_id = excluded.suggested_program_id,
         match_kind = excluded.match_kind,
         match_detail = excluded.match_detail,
         external_name = excluded.external_name,
         spend_cents = excluded.spend_cents,
         updated_at = excluded.updated_at,
         user_id = excluded.user_id`,
    )
    .bind(
      rowId,
      input.userId,
      input.trafficSourceId,
      input.externalCampaignId,
      input.suggestedProgramId,
      input.matchKind,
      input.matchDetail,
      input.externalName,
      input.spendCents,
      ignored,
      updatedAt,
    )
    .run();
  return {
    id: rowId,
    user_id: input.userId,
    traffic_source_id: input.trafficSourceId,
    external_campaign_id: input.externalCampaignId,
    suggested_program_id: input.suggestedProgramId,
    match_kind: input.matchKind,
    match_detail: input.matchDetail,
    external_name: input.externalName,
    spend_cents: input.spendCents,
    ignored,
    updated_at: updatedAt,
  };
}

export async function listMappingSuggestions(
  db: D1Database,
  trafficSourceId: string,
): Promise<MappingSuggestion[]> {
  const { results } = await db
    .prepare(
      `SELECT id, user_id, traffic_source_id, external_campaign_id, suggested_program_id,
              match_kind, match_detail, external_name, spend_cents, ignored, updated_at
       FROM traffic_source_mapping_suggestions
       WHERE traffic_source_id = ?
       ORDER BY spend_cents DESC, updated_at DESC`,
    )
    .bind(trafficSourceId)
    .all<MappingSuggestion>();
  return results ?? [];
}

/** Capve-relevant unlinked suggestions with spend (excludes external + ignored). */
export async function listAccountUnlinkedSpendSuggestions(
  db: D1Database,
  userId: string,
  limit = 20,
): Promise<
  Array<
    MappingSuggestion & {
      traffic_source_name: string | null;
      suggested_program_name: string | null;
    }
  >
> {
  const { results } = await db
    .prepare(
      `SELECT s.id, s.user_id, s.traffic_source_id, s.external_campaign_id, s.suggested_program_id,
              s.match_kind, s.match_detail, s.external_name, s.spend_cents, s.ignored, s.updated_at,
              ts.name AS traffic_source_name,
              p.name AS suggested_program_name
       FROM traffic_source_mapping_suggestions s
       LEFT JOIN traffic_sources ts ON ts.id = s.traffic_source_id
       LEFT JOIN programs p ON p.id = s.suggested_program_id
       LEFT JOIN traffic_source_campaign_mapping m
         ON m.traffic_source_id = s.traffic_source_id
        AND m.external_campaign_id = s.external_campaign_id
       WHERE s.user_id = ? AND m.id IS NULL AND s.spend_cents > 0
         AND s.ignored = 0 AND s.match_kind != 'external'
       ORDER BY s.spend_cents DESC, s.updated_at DESC
       LIMIT ?`,
    )
    .bind(userId, limit)
    .all<
      MappingSuggestion & {
        traffic_source_name: string | null;
        suggested_program_name: string | null;
      }
    >();
  return results ?? [];
}

export async function setMappingSuggestionIgnored(
  db: D1Database,
  trafficSourceId: string,
  suggestionId: string,
  ignored: boolean,
): Promise<MappingSuggestion | null> {
  await db
    .prepare(
      `UPDATE traffic_source_mapping_suggestions
       SET ignored = ?, updated_at = ?
       WHERE id = ? AND traffic_source_id = ?`,
    )
    .bind(ignored ? 1 : 0, Date.now(), suggestionId, trafficSourceId)
    .run();
  return db
    .prepare(
      `SELECT id, user_id, traffic_source_id, external_campaign_id, suggested_program_id,
              match_kind, match_detail, external_name, spend_cents, ignored, updated_at
       FROM traffic_source_mapping_suggestions
       WHERE id = ? AND traffic_source_id = ?`,
    )
    .bind(suggestionId, trafficSourceId)
    .first<MappingSuggestion>();
}

export async function deleteMappingSuggestion(
  db: D1Database,
  trafficSourceId: string,
  externalCampaignId: string,
): Promise<void> {
  await db
    .prepare(
      `DELETE FROM traffic_source_mapping_suggestions
       WHERE traffic_source_id = ? AND external_campaign_id = ?`,
    )
    .bind(trafficSourceId, externalCampaignId)
    .run();
}
