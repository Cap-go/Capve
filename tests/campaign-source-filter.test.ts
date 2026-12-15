import { describe, expect, it } from "vitest";
import {
  CAMPAIGN_SOURCE_FILTER_KEY,
  campaignMatchesSourceFilter,
  campaignSourceFilterStorageKey,
  campaignSourceFromStorage,
  NO_SOURCE_FILTER,
  sanitizeCampaignSourceFilter,
} from "../src/lib/campaign-source-filter";
import {
  accountScopedStorageKey,
  idListFilterLabel,
  idListFromStorage,
  sanitizeIdListFilter,
} from "../src/lib/campaign-checkbox-filter";

describe("campaign source filter storage", () => {
  it("keeps source ids and No source, and treats bad JSON as All", () => {
    expect(campaignSourceFromStorage(null)).toEqual([]);
    expect(campaignSourceFromStorage("[]")).toEqual([]);
    expect(campaignSourceFromStorage(JSON.stringify(["src_1", NO_SOURCE_FILTER]))).toEqual([
      "src_1",
      NO_SOURCE_FILTER,
    ]);
    expect(campaignSourceFromStorage("{")).toEqual([]);
    expect(campaignSourceFromStorage(JSON.stringify({ sources: ["x"] }))).toEqual([]);
  });

  it("keys storage per account", () => {
    expect(campaignSourceFilterStorageKey("usr_a")).toBe(`${CAMPAIGN_SOURCE_FILTER_KEY}:usr_a`);
    expect(campaignSourceFilterStorageKey(null)).toBe(CAMPAIGN_SOURCE_FILTER_KEY);
    expect(campaignSourceFilterStorageKey("")).toBe(CAMPAIGN_SOURCE_FILTER_KEY);
  });

  it("drops deleted or other-account source ids but keeps No source", () => {
    expect(
      sanitizeCampaignSourceFilter(
        ["src_gone", NO_SOURCE_FILTER, "src_ok", "src_other"],
        ["src_ok"],
      ),
    ).toEqual([NO_SOURCE_FILTER, "src_ok"]);
    expect(sanitizeCampaignSourceFilter(["src_gone"], [])).toEqual([]);
    expect(sanitizeCampaignSourceFilter([NO_SOURCE_FILTER], [])).toEqual([NO_SOURCE_FILTER]);
  });

  it("filters campaigns by selected sources including No source", () => {
    expect(campaignMatchesSourceFilter({ traffic_source_id: "src_1" }, [])).toBe(true);
    expect(campaignMatchesSourceFilter({ traffic_source_id: "src_1" }, ["src_1"])).toBe(true);
    expect(campaignMatchesSourceFilter({ traffic_source_id: "src_2" }, ["src_1"])).toBe(false);
    expect(campaignMatchesSourceFilter({ traffic_source_id: null }, [NO_SOURCE_FILTER])).toBe(true);
    expect(campaignMatchesSourceFilter({ traffic_source_id: "src_1" }, [NO_SOURCE_FILTER])).toBe(false);
  });
});

describe("campaign checkbox filter helpers", () => {
  it("scopes keys and parses id lists", () => {
    expect(accountScopedStorageKey("capve_campaigns_source", "usr_a")).toBe("capve_campaigns_source:usr_a");
    expect(idListFromStorage(JSON.stringify(["a", "", 1, "b"]))).toEqual(["a", "b"]);
  });

  it("sanitizes and labels selections", () => {
    expect(sanitizeIdListFilter(["gone", "__none__", "ok"], ["ok"], "__none__")).toEqual(["__none__", "ok"]);
    expect(
      idListFilterLabel([], [{ id: "src_1", name: "Adcash" }], "__none__", {
        all: "All sources",
        none: "No source",
        plural: "sources",
      }),
    ).toBe("All sources");
    expect(
      idListFilterLabel(["src_1"], [{ id: "src_1", name: "Adcash" }], "__none__", {
        all: "All sources",
        none: "No source",
        plural: "sources",
      }),
    ).toBe("Adcash");
    expect(
      idListFilterLabel(["src_1", "__none__"], [{ id: "src_1", name: "Adcash" }], "__none__", {
        all: "All sources",
        none: "No source",
        plural: "sources",
      }),
    ).toBe("2 sources");
  });
});
