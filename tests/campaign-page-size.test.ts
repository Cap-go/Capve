import { describe, expect, it } from "vitest";
import {
  CAMPAIGN_PAGE_SIZES,
  DEFAULT_CAMPAIGN_PAGE_SIZE,
  campaignPageSizeFromStorage,
} from "../src/lib/campaign-page-size";

describe("campaign page size storage", () => {
  it("accepts configured page sizes", () => {
    for (const size of CAMPAIGN_PAGE_SIZES) {
      expect(campaignPageSizeFromStorage(String(size))).toBe(size);
    }
  });

  it("falls back to default for null or invalid values", () => {
    expect(campaignPageSizeFromStorage(null)).toBe(DEFAULT_CAMPAIGN_PAGE_SIZE);
    expect(campaignPageSizeFromStorage("")).toBe(DEFAULT_CAMPAIGN_PAGE_SIZE);
    expect(campaignPageSizeFromStorage("10")).toBe(DEFAULT_CAMPAIGN_PAGE_SIZE);
    expect(campaignPageSizeFromStorage("500")).toBe(DEFAULT_CAMPAIGN_PAGE_SIZE);
    expect(campaignPageSizeFromStorage("not-a-number")).toBe(DEFAULT_CAMPAIGN_PAGE_SIZE);
  });
});
