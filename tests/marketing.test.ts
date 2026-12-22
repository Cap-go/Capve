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

  it("redirects trailing slashes and /index.html permanently with 301", async () => {
    const slash = await SELF.fetch("https://capve.app/pricing/?ref=test", { redirect: "manual" });
    expect(slash.status).toBe(301);
    expect(slash.headers.get("location")).toBe("https://capve.app/pricing?ref=test");

    const idx = await SELF.fetch("https://capve.app/index.html", { redirect: "manual" });
    expect(idx.status).toBe(301);
    expect(idx.headers.get("location")).toBe("https://capve.app/");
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

  it("enforces SEO title/description limits and complete JSON-LD graph", async () => {
    const { LISTED_PAGES, getPageMeta } = await import("../src/marketing/registry");
    const { ALL_INTEGRATIONS } = await import("../src/marketing/content/integrations");

    for (const page of LISTED_PAGES) {
      expect(page.title.length, `${page.path} title`).toBeLessThanOrEqual(65);
      expect(page.description.length, `${page.path} desc max`).toBeLessThanOrEqual(160);
      expect(page.description.length, `${page.path} desc min`).toBeGreaterThanOrEqual(65);
      expect(page.jsonLd && page.jsonLd.length > 0, `${page.path} jsonLd`).toBe(true);
      for (const entry of page.jsonLd ?? []) {
        expect((entry as { "@context"?: string })["@context"], `${page.path} @context`).toBe("https://schema.org");
      }
    }

    const home = getPageMeta("/");
    const homeTypes = (home?.jsonLd ?? []).map((item) => (item as { "@type": string })["@type"]);
    expect(homeTypes).toEqual(
      expect.arrayContaining(["Organization", "WebSite", "SoftwareApplication", "WebPage", "FAQPage"]),
    );
    const software = (home?.jsonLd ?? []).find(
      (item) => (item as { "@type": string })["@type"] === "SoftwareApplication",
    ) as { featureList?: string[]; offers?: Array<{ priceSpecification?: { "@type": string } }> };
    expect(software.featureList?.length).toBeGreaterThan(0);
    expect(software.offers?.[0]?.priceSpecification?.["@type"]).toBe("UnitPriceSpecification");

    const integrations = getPageMeta("/integrations");
    const collection = (integrations?.jsonLd ?? []).find(
      (item) => (item as { "@type": string })["@type"] === "CollectionPage",
    ) as { mainEntity?: { "@type": string; numberOfItems: number } };
    expect(collection.mainEntity?.["@type"]).toBe("ItemList");
    expect(collection.mainEntity?.numberOfItems).toBe(ALL_INTEGRATIONS.length);

    const migrateBinom = getPageMeta("/migrate/binom");
    const howTo = (migrateBinom?.jsonLd ?? []).find(
      (item) => (item as { "@type": string })["@type"] === "HowTo",
    ) as { step?: unknown[] };
    expect(howTo.step?.length).toBeGreaterThan(0);

    const docsMcp = getPageMeta("/docs/mcp");
    expect(docsMcp?.ogType).toBe("article");
    expect((docsMcp?.jsonLd ?? []).some((item) => (item as { "@type": string })["@type"] === "TechArticle")).toBe(true);

    const { AI_CLIENT_INTEGRATIONS } = await import("../src/marketing/content/integrations");
    const listedPaths = new Set(LISTED_PAGES.map((page) => page.path));
    for (const client of AI_CLIENT_INTEGRATIONS) {
      const expectedPath = `/docs/mcp/${client.id}`;
      expect(client.docHref, `${client.id} docHref`).toBe(expectedPath);
      expect(listedPaths.has(expectedPath), `${expectedPath} listed`).toBe(true);
      const docMeta = getPageMeta(expectedPath);
      expect(docMeta?.ogType, `${expectedPath} ogType`).toBe("article");
      expect((docMeta?.jsonLd ?? []).some((item) => (item as { "@type": string })["@type"] === "TechArticle"), `${expectedPath} TechArticle`).toBe(true);
    }
    expect(listedPaths.has("/docs/agent-alerts")).toBe(true);
    expect(getPageMeta("/docs/agent-alerts")?.ogType).toBe("article");
  });

  it("keeps marketing, docs and dashboard pages off custom tracking domains", async () => {
    for (const path of ["/", "/pricing", "/integrations", "/compare/binom", "/docs", "/app/campaigns"]) {
      const res = await SELF.fetch(`https://track.unknown-domain.test${path}`);
      expect(res.status, path).toBe(404);
    }
  });
});
