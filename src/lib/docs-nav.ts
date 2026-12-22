export type DocPage = {
  slug: keyof typeof import("./docs-content").DOC_CONTENT;
  group: "Get started" | "Tracking & attribution" | "AI & MCP guides" | "Reference";
  title: string;
  description: string;
};

export const DOC_PAGES: DocPage[] = [
  {
    group: "Get started",
    slug: "",
    title: "Overview",
    description: "How Capve tracks clicks and records conversions",
  },
  {
    group: "Get started",
    slug: "click-ids",
    title: "Click IDs & SubIDs",
    description:
      "Internal vs external click IDs, SubID taxonomy, events and troubleshooting",
  },
  {
    group: "Get started",
    slug: "networks",
    title: "Connect an affiliate network",
    description:
      "Offer URL + postback with real values, a cheat sheet per network, and how to test",
  },
  {
    group: "Get started",
    slug: "start-a-campaign",
    title: "Start a campaign",
    description:
      "The minimum setup: one brand URL, one traffic source, and both postbacks",
  },
  {
    group: "Get started",
    slug: "campaigns",
    title: "Multi-provider campaigns",
    description:
      "One traffic source, several networks and offers, and the right postbacks",
  },
  {
    group: "Tracking & attribution",
    slug: "postback",
    title: "Postback URL",
    description: "Binom-style S2S postback from affiliate networks",
  },
  {
    group: "Tracking & attribution",
    slug: "traffic-sources",
    title: "Traffic sources & cost",
    description:
      "Source templates, named tokens, cost updates and cost API sync",
  },
  {
    group: "Tracking & attribution",
    slug: "ab-test-creatives",
    title: "A/B test creatives",
    description:
      "One landing URL per creative, its own cr= link, and when the z-test picks a leader",
  },
  {
    group: "Tracking & attribution",
    slug: "tracking-links",
    title: "Tracking links",
    description: "Affiliate links, redirects, and click counting",
  },
  {
    group: "Tracking & attribution",
    slug: "routing",
    title: "Routing rules & anti-fraud",
    description:
      "Rules by geo, device, time and more; weighted landers/offers; bots and safe page",
  },
  {
    group: "Tracking & attribution",
    slug: "browser-attribution",
    title: "Browser attribution",
    description: "Snippet, velo_ref parameter, and passing data to checkout",
  },
  {
    group: "Tracking & attribution",
    slug: "server-conversions",
    title: "Server-side conversions",
    description: "Post conversions from your backend or payment webhooks",
  },
  {
    group: "AI & MCP guides",
    slug: "mcp",
    title: "AI & MCP overview",
    description: "Connect ChatGPT, Grok, Cursor, Codex, Claude or any MCP client",
  },
  {
    group: "AI & MCP guides",
    slug: "mcp/chatgpt",
    title: "ChatGPT setup",
    description: "Use Ask Capve, ChatGPT custom apps OAuth, or the OpenAI Responses API",
  },
  {
    group: "AI & MCP guides",
    slug: "mcp/grok",
    title: "Grok & Grok Bot setup",
    description: "Connect Grok MCP connectors or Grok Bot automated webhook routines",
  },
  {
    group: "AI & MCP guides",
    slug: "mcp/cursor",
    title: "Cursor setup",
    description: "One-click OAuth install or mcp.json setup for Capve in Cursor",
  },
  {
    group: "AI & MCP guides",
    slug: "mcp/vscode",
    title: "VS Code & Copilot setup",
    description: "One-click install and mcp.json setup for GitHub Copilot agent mode",
  },
  {
    group: "AI & MCP guides",
    slug: "mcp/codex",
    title: "Codex setup",
    description: "Connect OpenAI Codex CLI or IDE extensions over OAuth or API token",
  },
  {
    group: "AI & MCP guides",
    slug: "mcp/gemini-cli",
    title: "Gemini CLI setup",
    description: "Connect Google Gemini CLI to Capve over Streamable HTTP MCP",
  },
  {
    group: "AI & MCP guides",
    slug: "mcp/windsurf",
    title: "Windsurf setup",
    description: "Add Capve as a remote MCP server in Windsurf Cascade",
  },
  {
    group: "AI & MCP guides",
    slug: "mcp/zed",
    title: "Zed setup",
    description: "Register Capve as a remote context server in Zed settings",
  },
  {
    group: "AI & MCP guides",
    slug: "mcp/lm-studio",
    title: "LM Studio setup",
    description: "Connect local models in LM Studio 0.4.10+ to Capve via MCP",
  },
  {
    group: "AI & MCP guides",
    slug: "mcp/claude",
    title: "Claude setup",
    description: "Add Capve in claude.ai, Desktop or mobile via OAuth or mcp-remote",
  },
  {
    group: "AI & MCP guides",
    slug: "mcp/claude-code",
    title: "Claude Code setup",
    description: "Connect Anthropic Claude Code over Streamable HTTP with OAuth or token",
  },
  {
    group: "AI & MCP guides",
    slug: "agent-alerts",
    title: "Agent alerts & webhooks",
    description: "Push ROI, spend and zone alerts to Grok Bot, T3 or HTTPS webhooks",
  },
  {
    group: "Reference",
    slug: "accounts",
    title: "Accounts & impersonation",
    description: "Switch teams and use platform admin support access",
  },
  {
    group: "Reference",
    slug: "api/convert",
    title: "POST /api/v1/convert",
    description: "Request fields, responses, and idempotency",
  },
  {
    group: "Reference",
    slug: "glossary",
    title: "Glossary",
    description: "Click ID, SubID, postback, EPC, ROI and other tracking terms",
  },
];

export function docHref(slug: string): string {
  return slug ? `/docs/${slug}` : "/docs";
}

export const DOC_GROUPS = [
  "Get started",
  "Tracking & attribution",
  "AI & MCP guides",
  "Reference",
] as const;

export function docHeadingId(text: string, index: number): string {
  return `${text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")}-${index}`;
}
