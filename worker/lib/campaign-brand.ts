/**
 * Campaign brand linking: store brand_id on the campaign so the list can filter
 * and show a Brand column without putting the brand in the campaign name.
 *
 * Inference order (only when brand_locked = 0):
 * 1. Selected / destination-matched offer brand (same as deal revenue)
 * 2. Affiliate link host of destination URL or creatives (e.g. record.betsson.co → Betsson)
 * 3. Campaign name prefix matching a brand name
 *
 * A user-set brand (brand_locked = 1) is never overwritten by inference.
 */

import { urlToken } from "./url-token";

export type BrandRow = { id: string; name: string };

export type OfferBrandRow = {
  id: string;
  brand_id: string | null;
  url: string;
};

export type CampaignBrandInput = {
  name: string;
  offer_id: string | null;
  offer_locked: number;
  destination_url: string | null;
  /** Destination URLs from creatives (and the campaign destination). */
  urls: Array<string | null | undefined>;
};

/** Normalize a brand name for host / prefix matching: letters and digits only. */
export function brandMatchKey(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "");
}

/**
 * Brand of the selected offer, otherwise one brand when every branded offer
 * sharing the unlocked destination token belongs to it.
 */
export function brandIdFromOffer(
  program: Pick<CampaignBrandInput, "offer_id" | "offer_locked" | "destination_url">,
  offers: OfferBrandRow[],
): string | null {
  if (program.offer_id) {
    const selected = offers.find((offer) => offer.id === program.offer_id);
    if (selected?.brand_id) return selected.brand_id;
  }
  if (Number(program.offer_locked) !== 0) return null;
  const token = urlToken(program.destination_url);
  if (!token) return null;
  const brands = new Set<string>();
  for (const offer of offers) {
    if (!offer.brand_id) continue;
    if (urlToken(offer.url) === token) brands.add(offer.brand_id);
  }
  return brands.size === 1 ? [...brands][0]! : null;
}

/**
 * Hostname labels of a URL (e.g. record.betsson.co → record, betsson, co).
 * Ignores invalid URLs.
 */
export function hostLabels(url: string | null | undefined): string[] {
  if (!url?.trim()) return [];
  try {
    const host = new URL(url.trim()).hostname.toLowerCase();
    return host.split(".").filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Match brands whose name equals a hostname label, or equals an exact join of
 * adjacent labels (e.g. bet.sson → Betsson). No substring / includes matching —
 * short brands like "Record" must not hitch onto tracker hosts.
 * Longest brand key wins per URL; conflicting brands across URLs return null.
 */
export function brandIdFromUrls(
  urls: Array<string | null | undefined>,
  brands: BrandRow[],
): string | null {
  const keyed = brands
    .map((brand) => ({ brand, key: brandMatchKey(brand.name) }))
    .filter((row) => row.key.length >= 3)
    .sort((a, b) => b.key.length - a.key.length || a.brand.name.localeCompare(b.brand.name));
  if (keyed.length === 0) return null;

  const matched = new Set<string>();
  for (const url of urls) {
    const labels = hostLabels(url).map((label) => brandMatchKey(label)).filter(Boolean);
    if (labels.length === 0) continue;
    let hit: string | null = null;
    for (const row of keyed) {
      if (labels.some((label) => label === row.key)) {
        hit = row.brand.id;
        break;
      }
      // Adjacent label joins only (exact equality), e.g. ["bet","sson"] → "betsson".
      let foundAdjacent = false;
      for (let start = 0; start < labels.length && !foundAdjacent; start++) {
        let joined = labels[start]!;
        for (let end = start + 1; end < labels.length; end++) {
          joined += labels[end]!;
          if (joined === row.key) {
            foundAdjacent = true;
            break;
          }
          if (joined.length >= row.key.length) break;
        }
      }
      if (foundAdjacent) {
        hit = row.brand.id;
        break;
      }
    }
    if (hit) matched.add(hit);
  }
  return matched.size === 1 ? [...matched][0]! : null;
}

/**
 * Campaign name starts with a brand name (case-insensitive), then end or a separator.
 * Longest brand name wins; ties that disagree return null.
 */
export function brandIdFromCampaignName(name: string, brands: BrandRow[]): string | null {
  const trimmed = name.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  let bestLen = 0;
  const hits = new Set<string>();
  for (const brand of brands) {
    const brandName = brand.name.trim();
    if (brandName.length < 2) continue;
    const prefix = brandName.toLowerCase();
    if (!lower.startsWith(prefix)) continue;
    const next = trimmed[prefix.length];
    if (next !== undefined && !/[\s_\-:/|.,(]/.test(next)) continue;
    if (brandName.length > bestLen) {
      bestLen = brandName.length;
      hits.clear();
      hits.add(brand.id);
    } else if (brandName.length === bestLen) {
      hits.add(brand.id);
    }
  }
  return hits.size === 1 ? [...hits][0]! : null;
}

/** Full inference chain for an unlocked campaign. */
export function inferCampaignBrandId(
  program: CampaignBrandInput,
  brands: BrandRow[],
  offers: OfferBrandRow[],
): string | null {
  return (
    brandIdFromOffer(program, offers) ??
    brandIdFromUrls([program.destination_url, ...program.urls], brands) ??
    brandIdFromCampaignName(program.name, brands)
  );
}
