import { createLocalWaeDataset } from "../worker/lib/wae-local";
import {
  DEFAULT_WAE_DATASET,
  writeClickDataPoint,
  writeLpClickDataPoint,
  type WaeClickRecord,
} from "../worker/lib/wae-clicks";

export type SeedClickInput = Partial<WaeClickRecord> & {
  id: string;
  program_id: string;
  affiliate_id: string;
  created_at: number;
  lp_clicked_at?: number | null;
  is_sample?: boolean;
  local_only?: boolean;
};

function normalizeSeedClick(input: SeedClickInput): WaeClickRecord {
  return {
    id: input.id,
    program_id: input.program_id,
    affiliate_id: input.affiliate_id,
    created_at: input.created_at,
    ip: input.ip ?? null,
    user_agent: input.user_agent ?? null,
    path_id: input.path_id ?? null,
    lander_id: input.lander_id ?? null,
    offer_id: input.offer_id ?? null,
    creative_id: input.creative_id ?? null,
    traffic_source_id: input.traffic_source_id ?? null,
    external_id: input.external_id ?? null,
    country: input.country ?? null,
    continent: input.continent ?? null,
    region: input.region ?? null,
    city: input.city ?? null,
    isp: input.isp ?? null,
    asn: input.asn ?? null,
    language: input.language ?? null,
    connection: input.connection ?? null,
    referrer_domain: input.referrer_domain ?? null,
    device_type: input.device_type ?? null,
    os: input.os ?? null,
    browser: input.browser ?? null,
    sub1: input.sub1 ?? null,
    sub2: input.sub2 ?? null,
    sub3: input.sub3 ?? null,
    sub4: input.sub4 ?? null,
    sub5: input.sub5 ?? null,
    sub6: input.sub6 ?? null,
    sub7: input.sub7 ?? null,
    sub8: input.sub8 ?? null,
    sub9: input.sub9 ?? null,
    sub10: input.sub10 ?? null,
    cost_cents: input.cost_cents ?? null,
    cpa_cost_cents: input.cpa_cost_cents ?? null,
    is_unique: input.is_unique ?? true,
    is_bot: input.is_bot ?? false,
  };
}

/**
 * Writes a click (and optional LP click) directly into the local WAE emulator.
 * Use in tests that previously inserted synthetic historical clicks directly into D1 `clicks`.
 */
export function seedWaeClick(input: SeedClickInput, dataset = DEFAULT_WAE_DATASET): void {
  const click = normalizeSeedClick(input);
  const ae = createLocalWaeDataset(dataset);
  writeClickDataPoint(ae, click);
  if (input.lp_clicked_at != null) {
    writeLpClickDataPoint(ae, {
      click_id: click.id,
      program_id: click.program_id,
      affiliate_id: click.affiliate_id,
      offer_id: click.offer_id,
      lander_id: click.lander_id,
      path_id: click.path_id,
      traffic_source_id: click.traffic_source_id,
      creative_id: click.creative_id,
      ip: click.ip,
      user_agent: click.user_agent,
      external_id: click.external_id,
      country: click.country,
      continent: click.continent,
      region: click.region,
      city: click.city,
      isp: click.isp,
      language: click.language,
      connection: click.connection,
      referrer_domain: click.referrer_domain,
      device_type: click.device_type,
      os: click.os,
      browser: click.browser,
      sub1: click.sub1,
      sub2: click.sub2,
      sub3: click.sub3,
      sub4: click.sub4,
      sub5: click.sub5,
      sub6: click.sub6,
      sub7: click.sub7,
      sub8: click.sub8,
      sub9: click.sub9,
      sub10: click.sub10,
      asn: click.asn,
      is_bot: click.is_bot,
      is_unique: click.is_unique,
      created_at: click.created_at,
    });
  }
}

/**
 * Inserts a materialized converted click into D1 `converted_clicks` (for tests that
 * insert `conversions` rows directly with a `click_id` FK).
 */
export async function seedConvertedClick(db: D1Database, click: SeedClickInput): Promise<void> {
  await db
    .prepare(
      `INSERT OR REPLACE INTO converted_clicks (
        id, program_id, affiliate_id, ip, user_agent, path_id, lander_id, offer_id, creative_id,
        country, continent, region, city, device_type, os, browser, isp, asn, language, connection,
        referrer_domain, external_id, sub1, sub2, sub3, sub4, sub5, sub6, sub7, sub8, sub9, sub10,
        cost_cents, traffic_source_id, cpa_cost_cents, is_unique, is_bot, is_sample, local_only, lp_clicked_at, created_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?, ?, ?
      )`,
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
      click.country ?? null,
      click.continent ?? null,
      click.region ?? null,
      click.city ?? null,
      click.device_type ?? null,
      click.os ?? null,
      click.browser ?? null,
      click.isp ?? null,
      click.asn ?? null,
      click.language ?? null,
      click.connection ?? null,
      click.referrer_domain ?? null,
      click.external_id ?? null,
      click.sub1 ?? null,
      click.sub2 ?? null,
      click.sub3 ?? null,
      click.sub4 ?? null,
      click.sub5 ?? null,
      click.sub6 ?? null,
      click.sub7 ?? null,
      click.sub8 ?? null,
      click.sub9 ?? null,
      click.sub10 ?? null,
      click.cost_cents ?? null,
      click.traffic_source_id ?? null,
      click.cpa_cost_cents ?? null,
      click.is_unique === false ? 0 : 1,
      click.is_bot ? 1 : 0,
      click.is_sample ? 1 : 0,
      (click.local_only ?? click.is_sample) ? 1 : 0,
      click.lp_clicked_at ?? null,
      click.created_at,
    )
    .run();
}
