import { describe, expect, it } from "vitest";
import {
  collectNetworkCampaignMeta,
  extractCampaignKeysFromText,
  guessProgramByName,
  textPointsAtCapveTracking,
} from "../worker/lib/campaign-key-match";
import {
  suggestProgramForExternalCampaign,
  suggestionNeedsAttention,
} from "../worker/lib/mapping-suggest";

const CANDIDATES = [
  { id: "prg_and", name: "PE_AND Capve", campaign_key: "pe_and" },
  { id: "prg_ios", name: "PE_iOS Capve", campaign_key: "pe_ios" },
  { id: "prg_dsk", name: "PE_DSK", campaign_key: "pe_dsk" },
];

/** Real Adcash creatives that go straight to merchant / affiliate links — not Capve. */
const EXTERNAL_ADCASH = [
  { id: "459725070", url: "https://rebet.onelink.me/abc/track?pid=adcash" },
  { id: "459725976", url: "https://rebet.onelink.me/xyz/campaign" },
  { id: "421008420", url: "https://hollywoodbetsaffs.click/click?o=1" },
  { id: "421009020", url: "https://hollywoodbetsaffs.click/go/offer" },
  { id: "421007220", url: "https://hollywoodbetsaffs.click/cpa" },
  { id: "459685536", url: "https://hollywoodbetsaffs.click/landing" },
  { id: "442137420", url: "https://record.inkabet.pe/C.ashx?btag=a_1" },
  { id: "442139220", url: "https://record.betsson.co/C.ashx?btag=a_2" },
] as const;

describe("mapping suggestions", () => {
  it("extracts Capve campaign keys from advertising platform landing URLs", () => {
    expect(extractCampaignKeysFromText("https://capve.app/c/pe_and?sub=1")).toEqual(["pe_and"]);
    expect(
      extractCampaignKeysFromText(
        JSON.stringify({ creatives: [{ url: "https://track.example/c/pe_ios/" }] }),
      ),
    ).toEqual(["pe_ios"]);
    expect(textPointsAtCapveTracking("https://record.inkabet.pe/C.ashx?btag=a_1")).toBe(false);
  });

  it("matches an exact landing URL to one Capve campaign", () => {
    const meta = collectNetworkCampaignMeta({
      id: 459729072,
      name: "PE_AND",
      creatives: [{ landing_url: "https://capve.app/c/pe_and?clickid={clickid}" }],
    });
    const result = suggestProgramForExternalCampaign(meta, CANDIDATES);
    expect(result).toMatchObject({
      suggestedProgramId: "prg_and",
      matchKind: "landing_url",
      externalName: "PE_AND",
    });
    expect(suggestionNeedsAttention(result.matchKind)).toBe(true);
  });

  it("falls back to a unique name guess when landing URLs are missing", () => {
    expect(guessProgramByName("PE_DSK live", [{ id: "a", name: "PE_DSK" }, { id: "b", name: "Other" }])).toEqual({
      id: "a",
      detail: expect.stringContaining("guess"),
    });
    const result = suggestProgramForExternalCampaign(
      { urls: [], name: "PE_DSK live" },
      CANDIDATES,
    );
    expect(result.matchKind).toBe("name_guess");
    expect(result.suggestedProgramId).toBe("prg_dsk");
    expect(suggestionNeedsAttention(result.matchKind)).toBe(true);
  });

  it("classifies Adcash merchant/affiliate landings as external with no warning", () => {
    for (const row of EXTERNAL_ADCASH) {
      const meta = collectNetworkCampaignMeta({
        id: Number(row.id),
        name: `Campaign ${row.id}`,
        creatives: [{ landing_url: row.url }],
      });
      const result = suggestProgramForExternalCampaign(meta, CANDIDATES);
      expect(result.matchKind, row.id).toBe("external");
      expect(result.suggestedProgramId, row.id).toBeNull();
      expect(suggestionNeedsAttention(result.matchKind), row.id).toBe(false);
    }
  });

  it("warns when landing URLs cannot be read", () => {
    const unread = suggestProgramForExternalCampaign(null, CANDIDATES);
    expect(unread.matchKind).toBe("unread");
    expect(suggestionNeedsAttention(unread.matchKind)).toBe(true);
    expect(unread.matchDetail).toMatch(/Couldn't read this campaign's landing URL/i);
    expect(unread.externalName).toBeNull();

    const empty = suggestProgramForExternalCampaign({ urls: [], name: null }, CANDIDATES);
    expect(empty.matchKind).toBe("unread");
    expect(suggestionNeedsAttention(empty.matchKind)).toBe(true);
  });

  it("keeps Capve-shaped landings that miss a local key as unmatched (warn)", () => {
    const result = suggestProgramForExternalCampaign(
      {
        urls: ["https://capve.app/c/unknown_key"],
        name: "Unknown",
      },
      CANDIDATES,
    );
    expect(result.matchKind).toBe("unmatched");
    expect(suggestionNeedsAttention(result.matchKind)).toBe(true);
  });
});
