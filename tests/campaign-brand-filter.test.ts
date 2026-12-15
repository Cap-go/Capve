import { describe, expect, it } from "vitest";
import {
  campaignBrandFromStorage,
  campaignMatchesBrandFilter,
  NO_BRAND_FILTER,
} from "../src/lib/campaign-brand-filter";
import { COLUMN_PREFS_VERSION, visibleColumnsFromStorage } from "../src/lib/campaign-columns";

describe("campaign brand filter storage", () => {
  it("keeps brand ids and No brand, and treats bad JSON as All", () => {
    expect(campaignBrandFromStorage(null)).toEqual([]);
    expect(campaignBrandFromStorage("[]")).toEqual([]);
    expect(campaignBrandFromStorage(JSON.stringify(["brd_1", NO_BRAND_FILTER]))).toEqual([
      "brd_1",
      NO_BRAND_FILTER,
    ]);
    expect(campaignBrandFromStorage("{")).toEqual([]);
    expect(campaignBrandFromStorage(JSON.stringify({ brands: ["x"] }))).toEqual([]);
  });

  it("filters campaigns by selected brands including No brand", () => {
    expect(campaignMatchesBrandFilter({ brand_id: "brd_1" }, [])).toBe(true);
    expect(campaignMatchesBrandFilter({ brand_id: "brd_1" }, ["brd_1"])).toBe(true);
    expect(campaignMatchesBrandFilter({ brand_id: "brd_2" }, ["brd_1"])).toBe(false);
    expect(campaignMatchesBrandFilter({ brand_id: null }, [NO_BRAND_FILTER])).toBe(true);
    expect(campaignMatchesBrandFilter({ brand_id: "brd_1" }, [NO_BRAND_FILTER])).toBe(false);
  });
});

describe("campaign column prefs brand upgrade", () => {
  it("adds Brand for layouts saved before version 3", () => {
    const upgraded = visibleColumnsFromStorage(
      JSON.stringify({ v: 2, columns: ["status", "campaign", "source", "clicks"] }),
    );
    expect(upgraded).toContain("brand");
    const kept = visibleColumnsFromStorage(
      JSON.stringify({ v: COLUMN_PREFS_VERSION, columns: ["campaign", "clicks"] }),
    );
    expect(kept).not.toContain("brand");
    expect(kept).toEqual(["campaign", "clicks"]);
  });
});
