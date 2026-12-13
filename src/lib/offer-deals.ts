import type { Deal, Offer, Program } from "./api";
import { urlToken } from "../../worker/lib/url-token";

/**
 * Brand a campaign uses for deal revenue.
 * Same order as campaignListBrandIdSql in worker/lib/deal-revenue.ts:
 * the selected offer's brand, otherwise an unlocked destination-URL token
 * when every branded offer with that token belongs to one brand.
 */
export function brandIdForCampaign(
  program: Pick<Program, "offer_id" | "offer_locked" | "destination_url">,
  offers: Pick<Offer, "id" | "brand_id" | "url">[],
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
  return brands.size === 1 ? [...brands][0] : null;
}

export function campaignsForBrand(
  brandId: string,
  programs: Program[],
  offers: Offer[],
): Program[] {
  return programs.filter((program) => brandIdForCampaign(program, offers) === brandId);
}

export function openDeal(deals: Deal[], event: "ftd" | "registration"): Deal | null {
  return deals.find((deal) => deal.event_type === event && deal.effective_to == null) ?? null;
}

export function hasOpenDeal(deals: Deal[]): boolean {
  return openDeal(deals, "ftd") != null || openDeal(deals, "registration") != null;
}

/** Case-insensitive match on the trimmed name. Brands are unique per account that way. */
export function findBrandByName<T extends { name: string }>(brands: T[], name: string): T | null {
  const key = name.trim().toLowerCase();
  if (!key) return null;
  return brands.find((brand) => brand.name.trim().toLowerCase() === key) ?? null;
}

/** Dollars or euros typed in the deal form, as integer cents. Null when the amount is not usable. */
export function parseDealAmount(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < 0) return null;
  const cents = Math.round(value * 100);
  if (!Number.isSafeInteger(cents)) return null;
  return cents;
}

export function centsToAmount(cents: number): string {
  return (cents / 100).toFixed(2);
}

/** Calendar day in an IANA timezone, YYYY-MM-DD. Falls back to UTC if the zone is unknown. */
export function calendarDay(timeZone: string, now = new Date()): string {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(now);
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

export function dealPeriod(deal: Pick<Deal, "effective_from" | "effective_to">): string {
  return deal.effective_to ? `${deal.effective_from} – ${deal.effective_to}` : `${deal.effective_from} – current`;
}

export function eventLabel(event: string): string {
  if (event === "ftd") return "FTD";
  if (event === "registration") return "Registration";
  return event;
}

/** First names, then a +N when the list is longer than `max`. */
export function summarizeNames(names: string[], max = 2): string {
  if (names.length === 0) return "";
  if (names.length <= max) return names.join(", ");
  return `${names.slice(0, max).join(", ")} +${names.length - max}`;
}
