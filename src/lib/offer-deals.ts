import type { Deal, Offer, Program } from "./api";
import { urlToken } from "../../worker/lib/url-token";

/**
 * Brand shown on the campaigns list / Offers Campaigns card.
 * Stored program.brand_id wins (including a user-locked choice). Otherwise the
 * same order as campaignListBrandIdSql: selected offer brand, then unlocked
 * destination-URL token when every branded offer with that token is one brand.
 *
 * Server deal revenue still uses offer / destination-token SQL (joinedBrandIdSql),
 * not this stored brand alone — an offer-less brand link brands the list only.
 */
export function brandIdForCampaign(
  program: Pick<Program, "offer_id" | "offer_locked" | "destination_url" | "brand_id" | "brand_locked">,
  offers: Pick<Offer, "id" | "brand_id" | "url">[],
): string | null {
  if (program.brand_id) return program.brand_id;
  // Explicit user choice (including Unlink / None) skips offer and URL inference.
  if (Number(program.brand_locked) === 1) return null;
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

/** True when the campaign is on the brand for the list but has no offer for deal revenue. */
export function campaignNeedsOfferForDeal(
  program: Pick<Program, "offer_id">,
  brandOffers: Pick<Offer, "id">[],
): boolean {
  if (!program.offer_id) return true;
  return !brandOffers.some((offer) => offer.id === program.offer_id);
}

export function campaignsForBrand(
  brandId: string,
  programs: Program[],
  offers: Offer[],
): Program[] {
  return programs.filter((program) => brandIdForCampaign(program, offers) === brandId);
}

export type DealKind = "ftd" | "registration" | "revshare" | "ftd_revshare";

export function openDeal(deals: Deal[], event: "ftd" | "registration" | "revshare"): Deal | null {
  return deals.find((deal) => deal.event_type === event && deal.effective_to == null) ?? null;
}

/** Open FTD deal that also carries an RS % (hybrid). */
export function openHybridDeal(deals: Deal[]): Deal | null {
  const ftd = openDeal(deals, "ftd");
  return ftd && ftd.revshare_bps != null ? ftd : null;
}

export function hasOpenDeal(deals: Deal[]): boolean {
  return (
    openDeal(deals, "ftd") != null ||
    openDeal(deals, "registration") != null ||
    openDeal(deals, "revshare") != null
  );
}

/** Form kind for an open deal row. Hybrid FTD + RS % is stored as event_type ftd. */
export function dealKind(deal: Pick<Deal, "event_type" | "revshare_bps">): DealKind {
  if (deal.event_type === "revshare") return "revshare";
  if (deal.event_type === "registration") return "registration";
  if (deal.event_type === "ftd" && deal.revshare_bps != null) return "ftd_revshare";
  return "ftd";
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

/**
 * Percent typed in the deal form (e.g. "25" or "30.5") as basis points.
 * Null when blank or out of range. 10000 bps = 100%.
 */
export function parseRevsharePercent(raw: string): number | null {
  const trimmed = raw.trim().replace(/%$/, "");
  if (trimmed === "") return null;
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < 0 || value > 100) return null;
  const bps = Math.round(value * 100);
  if (!Number.isSafeInteger(bps) || bps < 0 || bps > 10000) return null;
  return bps;
}

export function centsToAmount(cents: number): string {
  return (cents / 100).toFixed(2);
}

/** Basis points to a short percent label without a trailing .0 when whole. */
export function formatRevshareBps(bps: number): string {
  const percent = bps / 100;
  const text = Number.isInteger(percent) ? String(percent) : percent.toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
  return `${text}%`;
}

export function bpsToPercentInput(bps: number): string {
  const percent = bps / 100;
  return Number.isInteger(percent) ? String(percent) : String(percent);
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

export function eventLabel(event: string, revshareBps?: number | null): string {
  if (event === "ftd" && revshareBps != null) return "FTD + RS %";
  if (event === "ftd") return "FTD";
  if (event === "registration") return "Registration";
  if (event === "revshare") return "Revenue Share (RS %)";
  return event;
}

/** Fixed amount and/or RS % for tables and summaries. */
export function formatDealPayout(
  deal: Pick<Deal, "event_type" | "amount_cents" | "currency" | "revshare_bps">,
  formatMoney: (cents: number, currency?: string) => string,
): string {
  const share = deal.revshare_bps != null ? `${formatRevshareBps(deal.revshare_bps)} RS` : null;
  if (deal.event_type === "revshare") {
    return share ?? "0% RS";
  }
  const money = `${formatMoney(deal.amount_cents, deal.currency)} ${deal.currency}`;
  if (share) return `${money} + ${share}`;
  return money;
}

/** First names, then a +N when the list is longer than `max`. */
export function summarizeNames(names: string[], max = 2): string {
  if (names.length === 0) return "";
  if (names.length <= max) return names.join(", ");
  return `${names.slice(0, max).join(", ")} +${names.length - max}`;
}
