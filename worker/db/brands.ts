import { id } from "../lib/utils";
import { urlToken } from "../lib/url-token";
import {
  ensureCampaignBrandHostBackfill,
  relinkUnlockedCampaignBrands,
} from "./campaign-brands";
import { getAccountTimezone } from "./settings";
import { listDealsForAccount, type Deal } from "./deals";

export type Brand = {
  id: string;
  user_id: string;
  name: string;
  created_at: number;
};

export type BrandWithDeals = Brand & { deals: Deal[] };

export class BrandError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 = 400,
  ) {
    super(message);
  }
}

function cleanName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) throw new BrandError("Brand name cannot be empty");
  if (trimmed.length > 120) throw new BrandError("Brand name must be 120 characters or fewer");
  return trimmed;
}

export async function listBrands(
  db: D1Database,
  accountId: string,
): Promise<{ timezone: string; brands: BrandWithDeals[] }> {
  // One-shot host-label backfill (SQL migrate cannot parse URLs). Cheap after the flag is set.
  await ensureCampaignBrandHostBackfill(db, accountId);
  const [timezone, listed, deals] = await Promise.all([
    getAccountTimezone(db, accountId),
    db
      .prepare("SELECT id, user_id, name, created_at FROM brands WHERE user_id = ? ORDER BY name")
      .bind(accountId)
      .all<Brand>(),
    listDealsForAccount(db, accountId),
  ]);
  const byBrand = new Map<string, Deal[]>();
  for (const deal of deals) {
    const rows = byBrand.get(deal.brand_id);
    if (rows) rows.push(deal);
    else byBrand.set(deal.brand_id, [deal]);
  }
  const brands = (listed.results ?? []).map((brand) => ({ ...brand, deals: byBrand.get(brand.id) ?? [] }));
  return { timezone, brands };
}

export async function getBrand(db: D1Database, accountId: string, brandId: string): Promise<Brand | null> {
  return db
    .prepare("SELECT id, user_id, name, created_at FROM brands WHERE id = ? AND user_id = ?")
    .bind(brandId, accountId)
    .first<Brand>();
}

export async function createBrand(db: D1Database, accountId: string, name: string): Promise<Brand> {
  const brand: Brand = {
    id: id("brd"),
    user_id: accountId,
    name: cleanName(name),
    created_at: Date.now(),
  };
  try {
    await db
      .prepare("INSERT INTO brands (id, user_id, name, created_at) VALUES (?, ?, ?, ?)")
      .bind(brand.id, brand.user_id, brand.name, brand.created_at)
      .run();
  } catch (error) {
    if (isNameConflict(error)) throw new BrandError(`A brand named "${brand.name}" already exists`, 409);
    throw error;
  }
  await relinkUnlockedCampaignBrands(db, accountId);
  return brand;
}

export async function updateBrand(
  db: D1Database,
  accountId: string,
  brandId: string,
  name: string,
): Promise<Brand | null> {
  const next = cleanName(name);
  const existing = await getBrand(db, accountId, brandId);
  if (!existing) return null;
  try {
    await db
      .prepare("UPDATE brands SET name = ? WHERE id = ? AND user_id = ?")
      .bind(next, brandId, accountId)
      .run();
  } catch (error) {
    if (isNameConflict(error)) throw new BrandError(`A brand named "${next}" already exists`, 409);
    throw error;
  }
  if (next !== existing.name) await relinkUnlockedCampaignBrands(db, accountId);
  return { ...existing, name: next };
}

/** Deletes a brand and its deal history when no offer still uses it. */
export async function deleteBrand(
  db: D1Database,
  accountId: string,
  brandId: string,
): Promise<{ ok: true } | { ok: false; status: 404 | 409; error: string }> {
  const existing = await getBrand(db, accountId, brandId);
  if (!existing) return { ok: false, status: 404, error: "Not found" };
  const used = await db
    .prepare("SELECT COUNT(*) AS n FROM offers WHERE brand_id = ?")
    .bind(brandId)
    .first<{ n: number }>();
  if ((used?.n ?? 0) > 0) {
    return {
      ok: false,
      status: 409,
      error: `Brand is used by ${used?.n} offer${used?.n === 1 ? "" : "s"}. Move those offers first.`,
    };
  }
  await db.batch([
    db
      .prepare("UPDATE programs SET brand_id = NULL WHERE brand_id = ? AND user_id = ?")
      .bind(brandId, accountId),
    db.prepare("DELETE FROM deals WHERE brand_id = ?").bind(brandId),
    db.prepare("DELETE FROM brands WHERE id = ? AND user_id = ?").bind(brandId, accountId),
  ]);
  return { ok: true };
}

export async function offerBrandId(
  db: D1Database,
  accountId: string,
  offerId: string,
): Promise<{ found: false } | { found: true; brand_id: string | null }> {
  const row = await db
    .prepare("SELECT brand_id FROM offers WHERE id = ? AND user_id = ?")
    .bind(offerId, accountId)
    .first<{ brand_id: string | null }>();
  if (!row) return { found: false };
  return { found: true, brand_id: row.brand_id };
}

/**
 * Point unlocked campaigns at the offer whose URL token matches their destination.
 * A token shared by offers of two brands is left unset.
 */
export async function relinkUnlockedCampaigns(db: D1Database, accountId: string): Promise<void> {
  await db
    .prepare(
      `UPDATE programs
       SET offer_id = (
         SELECT o.id FROM offers o
         WHERE o.user_id = programs.user_id
           AND programs.destination_token IS NOT NULL
           AND o.url_token = programs.destination_token
           AND (
             SELECT COUNT(DISTINCT o2.brand_id) FROM offers o2
             WHERE o2.user_id = programs.user_id
               AND o2.url_token = programs.destination_token
               AND o2.brand_id IS NOT NULL
           ) <= 1
         ORDER BY (o.brand_id IS NULL), o.created_at, o.id
         LIMIT 1
       )
       WHERE user_id = ? AND offer_locked = 0`,
    )
    .bind(accountId)
    .run();
}

export function destinationToken(url: string | null | undefined): string | null {
  return urlToken(url);
}

function isNameConflict(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("UNIQUE") && message.toLowerCase().includes("brands");
}
