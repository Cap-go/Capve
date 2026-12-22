import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { TOOLS } from "../worker/mcp/tools";
import { MCP_TOOL_COUNT } from "../src/marketing/content/features";

describe("marketing site", () => {
  it("advertises the real number of MCP tools", () => {
    expect(MCP_TOOL_COUNT).toBe(TOOLS.length);
  });

  it("redirects /home to the canonical home page", async () => {
    const res = await SELF.fetch("https://capve.app/home", { redirect: "manual" });
    expect(res.status).toBe(301);
    expect(new URL(res.headers.get("location")!, "https://capve.app").pathname).toBe("/");
  });

  it("redirects www.capve.app to canonical capve.app with 301", async () => {
    const res = await SELF.fetch("https://www.capve.app/pricing?ref=test", { redirect: "manual" });
    expect(res.status).toBe(301);
    expect(res.headers.get("location")).toBe("https://capve.app/pricing?ref=test");
  });

  it("keeps Cloudflare mentions and fair-price slogans out of marketing copy", async () => {
    const { FEATURES } = await import("../src/marketing/content/features");
    const { COMPETITORS } = await import("../src/marketing/content/competitors");
    const { ALL_INTEGRATIONS, INTEGRATION_TRADEMARK_NOTE } = await import("../src/marketing/content/integrations");
    const { HOME_FAQS, PRICING_FAQS, PLAN_FEATURES } = await import("../src/marketing/content/pages");
    const { PAGES } = await import("../src/marketing/registry");
    const blob = JSON.stringify({
      FEATURES,
      COMPETITORS,
      ALL_INTEGRATIONS,
      INTEGRATION_TRADEMARK_NOTE,
      HOME_FAQS,
      PRICING_FAQS,
      PLAN_FEATURES,
      PAGES,
    }).toLowerCase();
    expect(blob).not.toContain("cloudflare");
    expect(blob).not.toMatch(/fair[- ]pric/);
  });

  it("keeps /featured noindex,follow and out of the sitemap and llms.txt", async () => {
    const { LISTED_PAGES, getPageMeta } = await import("../src/marketing/registry");
    const featured = getPageMeta("/featured");
    expect(featured?.robots).toBe("noindex,follow");
    expect(featured?.unlisted).toBe(true);
    expect(LISTED_PAGES.map((page) => page.path)).not.toContain("/featured");
    expect(LISTED_PAGES.map((page) => page.path)).toContain("/pricing");
    expect(LISTED_PAGES.map((page) => page.path)).toContain("/integrations");
  });

  it("keeps marketing, docs and dashboard pages off custom tracking domains", async () => {
    for (const path of ["/", "/pricing", "/integrations", "/compare/binom", "/docs", "/app/campaigns"]) {
      const res = await SELF.fetch(`https://track.unknown-domain.test${path}`);
      expect(res.status, path).toBe(404);
    }
  });
});
