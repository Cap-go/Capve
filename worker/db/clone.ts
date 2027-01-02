import { destinationToken, relinkUnlockedCampaigns } from "./brands";
import { relinkUnlockedCampaignBrands } from "./campaign-brands";
import { getProgram, listPrograms, updateProgram } from "../db/queries";
import { createPath, createRule, getOrCreateRotation, getRotationConfig } from "../db/routing";
import type { PathWithEntities } from "../types-routing";
import { getTrafficFilter, saveTrafficFilter } from "./antifraud";
import { copyCampaignCreatives } from "./creatives";
import { withUniqueCampaignKey } from "./entities";
import { copyCampaignPostbacks } from "./postbacks";
import type { Program } from "../types";
import { apiKey, convertSecret, id, slugify } from "../lib/utils";

export async function bulkUpdatePrograms(
  db: D1Database,
  accountUserId: string,
  programIds: string[],
  updates: {
    status?: string;
    group_id?: string | null;
    traffic_source_id?: string | null;
    tags?: string | null;
  },
): Promise<number> {
  let changed = 0;
  for (const programId of programIds) {
    const program = await updateProgram(db, programId, accountUserId, updates);
    if (program) changed += 1;
  }
  return changed;
}

export type CloneCreativeName = { id: string; name: string };

export type CloneProgramOptions = {
  name?: string;
  destination_url?: string | null;
  /** Renames keyed by source creative id so order never mismatches. */
  creative_names?: CloneCreativeName[];
};

export async function cloneProgram(
  db: D1Database,
  accountUserId: string,
  programId: string,
  nameOrOptions?: string | CloneProgramOptions,
): Promise<Program | null> {
  const source = await getProgram(db, programId, accountUserId);
  if (!source) return null;

  const options: CloneProgramOptions =
    typeof nameOrOptions === "string" || nameOrOptions === undefined
      ? { name: nameOrOptions }
      : nameOrOptions;

  const cloneName = options.name?.trim() || `${source.name} (copy)`;
  const destinationUrl =
    options.destination_url === undefined ? source.destination_url : options.destination_url;
  const secret = convertSecret();
  const base: Omit<Program, "campaign_key"> & { convert_secret: string } = {
    id: id("prg"),
    user_id: accountUserId,
    name: cloneName,
    slug: slugify(cloneName),
    api_key: apiKey(),
    destination_url: destinationUrl,
    offer_id: source.offer_id,
    offer_locked: source.offer_locked,
    brand_id: source.brand_id,
    brand_locked: source.brand_locked,
    convert_secret: secret,
    group_id: source.group_id,
    traffic_source_id: source.traffic_source_id,
    lenient_postbacks: source.lenient_postbacks,
    tags: source.tags,
    status: "paused",
    created_at: Date.now(),
  };

  const program = await withUniqueCampaignKey(cloneName, async (campaign_key) => {
    const candidate = { ...base, campaign_key };
    await insertClonedProgram(db, candidate);
    return candidate;
  });

  await copyCampaignPostbacks(db, source.id, program.id);
  const nameOverridesById =
    options.creative_names?.reduce<Record<string, string>>((acc, row) => {
      const trimmed = row.name?.trim();
      const sourceId = row.id?.trim();
      if (sourceId && trimmed) acc[sourceId] = trimmed;
      return acc;
    }, {}) ?? undefined;
  await copyCampaignCreatives(db, source.id, program.id, Date.now(), nameOverridesById);
  const filter = await getTrafficFilter(db, source.id);
  await saveTrafficFilter(db, { ...filter, program_id: program.id });

  const config = await getRotationConfig(db, source.id);
  if (config.paths.length > 0 || config.rules.length > 0) {
    const pathIdMap = new Map<string, string>();
    const copyPath = async (path: PathWithEntities, ruleId: string | null) => {
      const created = await createPath(db, program.id, {
        name: path.name,
        flow_type: path.flow_type,
        weight: path.weight,
        sort_order: path.sort_order,
        direct_url: path.direct_url,
        lander_id: path.lander_id,
        offer_id: path.offer_id,
        landers: path.landers.length > 0 ? path.landers : undefined,
        offers: path.offers.length > 0 ? path.offers : undefined,
        enabled: path.enabled,
        rule_id: ruleId,
      });
      pathIdMap.set(path.id, created.id);
    };
    for (const path of config.paths) await copyPath(path, null);
    for (const rule of config.rules) {
      const created = await createRule(db, program.id, {
        name: rule.name,
        conditions: rule.conditions,
        timezone: rule.timezone,
        sort_order: rule.sort_order,
        enabled: rule.enabled,
      });
      for (const path of rule.paths) await copyPath(path, created.id);
    }
    const fixedPathId = config.rotation.fixed_path_id
      ? (pathIdMap.get(config.rotation.fixed_path_id) ?? null)
      : null;
    await db
      .prepare("UPDATE rotations SET mode = ?, fixed_path_id = ? WHERE program_id = ?")
      .bind(config.rotation.mode, fixedPathId, program.id)
      .run();
  } else {
    await getOrCreateRotation(db, program.id);
  }

  return getProgram(db, program.id, accountUserId);
}

async function insertClonedProgram(
  db: D1Database,
  program: Program & { convert_secret: string },
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO programs (
        id, user_id, name, slug, api_key, destination_url, destination_token, offer_id, offer_locked,
        brand_id, brand_locked, convert_secret,
        campaign_key, group_id, traffic_source_id, tags, status, lenient_postbacks, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      program.id,
      program.user_id,
      program.name,
      program.slug,
      program.api_key,
      program.destination_url,
      destinationToken(program.destination_url),
      program.offer_locked ? program.offer_id : null,
      program.offer_locked ?? 0,
      program.brand_id ?? null,
      program.brand_locked ?? 0,
      program.convert_secret,
      program.campaign_key,
      program.group_id,
      program.traffic_source_id,
      program.tags,
      program.status,
      program.lenient_postbacks ?? 1,
      program.created_at,
    )
    .run();
  if ((program.offer_locked ?? 0) === 0) await relinkUnlockedCampaigns(db, program.user_id);
  if ((program.brand_locked ?? 0) === 0) await relinkUnlockedCampaignBrands(db, program.user_id);
}

export async function listOwnedPrograms(db: D1Database, accountUserId: string) {
  return listPrograms(db, accountUserId);
}
