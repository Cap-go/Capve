import type { Program } from "../types";
import {
  inferCampaignBrandId,
  type BrandRow,
  type OfferBrandRow,
} from "../lib/campaign-brand";

type ProgramBrandRow = {
  id: string;
  name: string;
  offer_id: string | null;
  offer_locked: number;
  destination_url: string | null;
  brand_id: string | null;
  brand_locked: number;
};

/**
 * One-shot Worker host-label backfill that SQL migration 0052 cannot do.
 * Runs at most once per account (account_settings.campaign_brands_host_backfilled).
 */
export async function ensureCampaignBrandHostBackfill(
  db: D1Database,
  accountId: string,
): Promise<void> {
  const row = await db
    .prepare(
      "SELECT campaign_brands_host_backfilled AS done FROM account_settings WHERE user_id = ?",
    )
    .bind(accountId)
    .first<{ done: number | null }>();
  if (row && Number(row.done) === 1) return;

  await relinkUnlockedCampaignBrands(db, accountId);
  await db
    .prepare(
      `INSERT INTO account_settings (user_id, timezone, updated_at, campaign_brands_host_backfilled)
       VALUES (?, 'UTC', ?, 1)
       ON CONFLICT(user_id) DO UPDATE SET
         campaign_brands_host_backfilled = 1,
         updated_at = excluded.updated_at`,
    )
    .bind(accountId, Date.now())
    .run();
}

/**
 * Fill brand_id on unlocked campaigns (brand_locked = 0) from offer, URL host, then name.
 * Idempotent: skips rows that already hold the inferred brand; never touches locked brands.
 * Call from write paths that change inference inputs — not from listPrograms.
 */
export async function relinkUnlockedCampaignBrands(
  db: D1Database,
  accountId: string,
): Promise<{ updated: number }> {
  const [brands, offers, programs, creatives] = await Promise.all([
    db
      .prepare("SELECT id, name FROM brands WHERE user_id = ?")
      .bind(accountId)
      .all<BrandRow>(),
    db
      .prepare("SELECT id, brand_id, url FROM offers WHERE user_id = ?")
      .bind(accountId)
      .all<OfferBrandRow>(),
    db
      .prepare(
        `SELECT id, name, offer_id, offer_locked, destination_url, brand_id, brand_locked
         FROM programs WHERE user_id = ? AND status != 'archived'`,
      )
      .bind(accountId)
      .all<ProgramBrandRow>(),
    db
      .prepare(
        `SELECT c.program_id, c.destination_url
         FROM campaign_creatives c
         JOIN programs p ON p.id = c.program_id
         WHERE p.user_id = ? AND p.status != 'archived'`,
      )
      .bind(accountId)
      .all<{ program_id: string; destination_url: string }>(),
  ]);

  const brandList = brands.results ?? [];
  const offerList = offers.results ?? [];
  const urlsByProgram = new Map<string, string[]>();
  for (const row of creatives.results ?? []) {
    const list = urlsByProgram.get(row.program_id) ?? [];
    list.push(row.destination_url);
    urlsByProgram.set(row.program_id, list);
  }

  const statements: D1PreparedStatement[] = [];
  for (const program of programs.results ?? []) {
    if (Number(program.brand_locked) !== 0) continue;
    const inferred = inferCampaignBrandId(
      {
        name: program.name,
        offer_id: program.offer_id,
        offer_locked: program.offer_locked,
        destination_url: program.destination_url,
        urls: urlsByProgram.get(program.id) ?? [],
      },
      brandList,
      offerList,
    );
    if (inferred === program.brand_id) continue;
    statements.push(
      db
        .prepare(
          "UPDATE programs SET brand_id = ? WHERE id = ? AND user_id = ? AND brand_locked = 0",
        )
        .bind(inferred, program.id, accountId),
    );
  }

  if (statements.length > 0) {
    // D1 batch is capped; chunk to stay under the limit.
    const chunk = 50;
    for (let i = 0; i < statements.length; i += chunk) {
      await db.batch(statements.slice(i, i + chunk));
    }
  }
  return { updated: statements.length };
}

/** Apply a user brand choice. Null brand_id with locked keeps the campaign unbranded. */
export async function setCampaignBrand(
  db: D1Database,
  accountId: string,
  programId: string,
  brandId: string | null,
  locked: boolean,
): Promise<void> {
  await db
    .prepare(
      "UPDATE programs SET brand_id = ?, brand_locked = ? WHERE id = ? AND user_id = ?",
    )
    .bind(brandId, locked ? 1 : 0, programId, accountId)
    .run();
}

export type ProgramWithBrand = Program & {
  brand_id: string | null;
  brand_locked: number;
  brand_name: string | null;
};
