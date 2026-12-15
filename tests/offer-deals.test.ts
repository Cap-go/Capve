import { describe, expect, it } from "vitest";
import type { Offer, Program } from "../src/lib/api";
import {
  brandIdForCampaign,
  calendarDay,
  campaignsForBrand,
  dealKind,
  eventLabel,
  findBrandByName,
  formatDealPayout,
  formatRevshareBps,
  hasOpenDeal,
  openDeal,
  openHybridDeal,
  parseDealAmount,
  parseRevsharePercent,
  summarizeNames,
} from "../src/lib/offer-deals";
import type { Deal } from "../src/lib/api";

function offer(partial: Partial<Offer> & Pick<Offer, "id" | "url">): Offer {
  return {
    user_id: "usr",
    network_id: null,
    brand_id: null,
    brand_name: null,
    name: partial.id,
    payout_cents: 0,
    created_at: 0,
    ...partial,
  };
}

function program(partial: Partial<Program> & Pick<Program, "id">): Program {
  return {
    user_id: "usr",
    name: partial.id,
    slug: partial.id,
    api_key: "key",
    destination_url: null,
    offer_id: null,
    offer_locked: 0,
    brand_id: null,
    brand_locked: 0,
    brand_name: null,
    campaign_key: null,
    group_id: null,
    traffic_source_id: null,
    tags: null,
    status: "active",
    lenient_postbacks: 0,
    created_at: 0,
    ...partial,
  };
}

function deal(partial: Partial<Deal> & Pick<Deal, "id" | "event_type" | "effective_from" | "effective_to">): Deal {
  return {
    brand_id: "brd",
    amount_cents: 15000,
    currency: "USD",
    revshare_bps: null,
    note: null,
    created_at: 0,
    created_by: "usr",
    created_by_label: "Valeria",
    ...partial,
  };
}

const yes = offer({ id: "ofr_yes", brand_id: "brd_yes", url: "https://network.example/yesplay" });
const poker = offer({ id: "ofr_poker", brand_id: "brd_poker", url: "https://network.example/poker1" });
const plain = offer({ id: "ofr_plain", url: "https://network.example/plain1" });

describe("brand on a campaign", () => {
  it("prefers a stored brand_id over the offer or destination", () => {
    const campaign = program({
      id: "prg_stored",
      brand_id: "brd_poker",
      offer_id: yes.id,
      offer_locked: 1,
      destination_url: "https://network.example/yesplay",
    });
    expect(brandIdForCampaign(campaign, [yes, poker])).toBe("brd_poker");
  });

  it("keeps an explicit unlink (locked empty brand) off the offer brand", () => {
    const campaign = program({
      id: "prg_unlinked",
      brand_id: null,
      brand_locked: 1,
      offer_id: yes.id,
      offer_locked: 1,
    });
    expect(brandIdForCampaign(campaign, [yes, poker])).toBeNull();
  });

  it("uses the selected offer even when the destination token belongs to another brand", () => {
    const campaign = program({
      id: "prg_1",
      offer_id: yes.id,
      offer_locked: 1,
      destination_url: "https://network.example/poker1",
    });
    expect(brandIdForCampaign(campaign, [yes, poker])).toBe("brd_yes");
  });

  it("matches an unlocked destination when one brand owns that token", () => {
    const campaign = program({
      id: "prg_2",
      destination_url: "https://network.example/poker1?subid1={click_id}",
    });
    expect(brandIdForCampaign(campaign, [yes, poker, plain])).toBe("brd_poker");
    expect(campaignsForBrand("brd_poker", [campaign], [yes, poker])).toEqual([campaign]);
  });

  it("does not price a locked campaign with no offer from the destination URL", () => {
    const campaign = program({
      id: "prg_3",
      offer_locked: 1,
      destination_url: "https://network.example/poker1",
    });
    expect(brandIdForCampaign(campaign, [poker])).toBeNull();
  });

  it("leaves a shared token unset when two brands use it", () => {
    const sharedA = offer({ id: "ofr_a", brand_id: "brd_a", url: "https://network.example/shared" });
    const sharedB = offer({ id: "ofr_b", brand_id: "brd_b", url: "https://network.example/shared" });
    const campaign = program({ id: "prg_4", destination_url: "https://network.example/shared" });
    expect(brandIdForCampaign(campaign, [sharedA, sharedB])).toBeNull();
  });

  it("matches when two offers of one brand share the token", () => {
    const first = offer({ id: "ofr_1", brand_id: "brd_yes", url: "https://network.example/yesplay" });
    const second = offer({ id: "ofr_2", brand_id: "brd_yes", url: "https://network.example/yesplay/" });
    const campaign = program({ id: "prg_5", destination_url: "https://network.example/yesplay" });
    expect(brandIdForCampaign(campaign, [first, second])).toBe("brd_yes");
  });

  it("falls through to the destination when the selected offer has no brand and the campaign is unlocked", () => {
    const campaign = program({
      id: "prg_6",
      offer_id: plain.id,
      offer_locked: 0,
      destination_url: "https://network.example/yesplay",
    });
    expect(brandIdForCampaign(campaign, [plain, yes])).toBe("brd_yes");
  });
});

describe("deal form helpers", () => {
  it("finds a brand by trimmed case-insensitive name", () => {
    const brands = [{ id: "brd_yes", name: "YesPlay" }];
    expect(findBrandByName(brands, "  yesplay ")?.id).toBe("brd_yes");
    expect(findBrandByName(brands, "Poker")).toBeNull();
  });

  it("parses a payout into cents and rejects a blank or negative amount", () => {
    expect(parseDealAmount("150")).toBe(15000);
    expect(parseDealAmount("0")).toBe(0);
    expect(parseDealAmount("1.005")).toBe(100);
    expect(parseDealAmount("")).toBeNull();
    expect(parseDealAmount("-1")).toBeNull();
    expect(parseDealAmount("nope")).toBeNull();
  });

  it("parses RS % into basis points", () => {
    expect(parseRevsharePercent("25")).toBe(2500);
    expect(parseRevsharePercent("30.5%")).toBe(3050);
    expect(parseRevsharePercent("0")).toBe(0);
    expect(parseRevsharePercent("100")).toBe(10000);
    expect(parseRevsharePercent("")).toBeNull();
    expect(parseRevsharePercent("101")).toBeNull();
    expect(formatRevshareBps(2500)).toBe("25%");
    expect(formatRevshareBps(3050)).toBe("30.5%");
  });

  it("keeps the open deal and ignores a closed version of the same event", () => {
    const deals = [
      deal({ id: "old", event_type: "ftd", effective_from: "2026-01-01", effective_to: "2026-03-31", amount_cents: 10000 }),
      deal({ id: "now", event_type: "ftd", effective_from: "2026-04-01", effective_to: null, amount_cents: 15000 }),
    ];
    expect(openDeal(deals, "ftd")?.id).toBe("now");
    expect(openDeal(deals, "registration")).toBeNull();
    expect(hasOpenDeal(deals)).toBe(true);
  });

  it("labels hybrid FTD + RS % and formats the payout line", () => {
    const hybrid = deal({
      id: "hyb",
      event_type: "ftd",
      effective_from: "2026-04-01",
      effective_to: null,
      amount_cents: 15000,
      revshare_bps: 2500,
    });
    const rs = deal({
      id: "rs",
      event_type: "revshare",
      effective_from: "2026-04-01",
      effective_to: null,
      amount_cents: 0,
      revshare_bps: 3000,
    });
    expect(dealKind(hybrid)).toBe("ftd_revshare");
    expect(dealKind(rs)).toBe("revshare");
    expect(eventLabel("ftd", 2500)).toBe("FTD + RS %");
    expect(openHybridDeal([hybrid])?.id).toBe("hyb");
    expect(formatDealPayout(hybrid, (cents) => (cents / 100).toFixed(2))).toBe("150.00 USD + 25% RS");
    expect(formatDealPayout(rs, (cents) => (cents / 100).toFixed(2))).toBe("30% RS");
  });

  it("formats a calendar day in the account timezone", () => {
    const instant = new Date("2026-01-01T00:30:00Z");
    expect(calendarDay("UTC", instant)).toBe("2026-01-01");
    expect(calendarDay("America/New_York", instant)).toBe("2025-12-31");
    expect(calendarDay("Not/AZone", instant)).toBe("2026-01-01");
  });

  it("shortens a long name list", () => {
    expect(summarizeNames(["Casino DE", "Poker FR"])).toBe("Casino DE, Poker FR");
    expect(summarizeNames(["Casino DE", "Poker FR", "Bingo"], 2)).toBe("Casino DE, Poker FR +1");
  });
});
