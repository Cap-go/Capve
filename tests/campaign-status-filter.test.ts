import { describe, expect, it } from "vitest";
import { campaignStatusFromStorage } from "../src/lib/campaign-status-filter";

describe("campaign status filter storage", () => {
  it("keeps active and paused and treats anything else as All", () => {
    expect(campaignStatusFromStorage(null)).toBe("");
    expect(campaignStatusFromStorage("")).toBe("");
    expect(campaignStatusFromStorage("active")).toBe("active");
    expect(campaignStatusFromStorage("paused")).toBe("paused");
    expect(campaignStatusFromStorage("archived")).toBe("");
    expect(campaignStatusFromStorage("Active")).toBe("");
    expect(campaignStatusFromStorage("all")).toBe("");
  });
});
