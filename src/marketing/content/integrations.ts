/**
 * Bundled integration metadata and logo registry for the public marketing site.
 *
 * Logos are served as static files from /public/logos/ so Bun prerendering
 * (scripts/prerender.tsx) emits root-relative URLs instead of local filesystem paths.
 *
 * Asset attribution:
 * - AI client icons (/logos/ai-clients/*): copied from src/assets/ai-clients/ (MIT
 *   @lobehub/icons-static-svg 1.104.0, CC0 simple-icons 16.38.0 zedindustries, and
 *   Visual Studio Code brand assets).
 * - Meta, Google Ads, TikTok (/logos/integrations/{meta,google-ads,tiktok}.svg):
 *   simple-icons (CC0) with brand fills.
 * - Ad network & affiliate platform marks (/logos/integrations/*): official vendor
 *   marks fetched from each vendor's public site. Adcash and CAKE white-on-dark
 *   wordmarks were recolored to #111111 (Adcash bars shifted to #a8c900) for light
 *   background legibility.
 *
 * Names and logos are trademarks of their respective owners and identify compatibility only.
 */
import { MCP_TOOL_COUNT } from "./features";

export type IntegrationCategory = "ad-networks" | "affiliate-platforms" | "ai-assistants" | "automation";

export type IntegrationTier = "direct" | "sync" | "preset" | "mcp" | "webhook";

export type IntegrationItem = {
  id: string;
  name: string;
  subtitle?: string;
  category: IntegrationCategory;
  logo: string;
  logoFormat: "wordmark" | "icon";
  /** Optical height (px) for wordmarks inside uniform tiles and cards. */
  logoHeight?: number;
  featured?: boolean;
  tier?: IntegrationTier;
  capabilities: string[];
  description: string;
  docHref: string;
};

export const INTEGRATION_TRADEMARK_NOTE =
  "Product names and logos are trademarks of their respective owners and are shown solely to identify compatibility, tracking templates, or API integrations. Templates and presets do not imply endorsement or partnership.";

export const AD_NETWORK_INTEGRATIONS: IntegrationItem[] = [
  {
    id: "propellerads",
    name: "PropellerAds",
    category: "ad-networks",
    logo: "/logos/integrations/propellerads.svg",
    logoFormat: "wordmark",
    logoHeight: 26,
    featured: true,
    tier: "direct",
    capabilities: ["Direct API control", "Hourly spend sync", "Status sync", "Tracking template"],
    description:
      "Pause or resume campaigns, adjust daily budgets, update zone bids, exclude zones, and sync spend and delivery status automatically.",
    docHref: "/docs/traffic-sources",
  },
  {
    id: "adcash",
    name: "Adcash",
    category: "ad-networks",
    logo: "/logos/integrations/adcash.svg",
    logoFormat: "wordmark",
    logoHeight: 19,
    featured: true,
    tier: "direct",
    capabilities: ["Direct API control", "Hourly spend sync", "Status sync", "AI bidding beta"],
    description:
      "Inspect campaigns, update budgets and zone bids, import hourly spend and daily status, and run opt-in AI zone bid analysis.",
    docHref: "/docs/traffic-sources",
  },
  {
    id: "richads",
    name: "RichAds",
    category: "ad-networks",
    logo: "/logos/integrations/richads.svg",
    logoFormat: "wordmark",
    logoHeight: 14,
    featured: true,
    tier: "direct",
    capabilities: ["Direct API control", "Bid & budget control", "Tracking template"],
    description:
      "Pause or resume campaigns, update campaign bids and daily budgets, and capture publisher, site, and creative tokens cleanly.",
    docHref: "/docs/traffic-sources",
  },
  {
    id: "trafficstars",
    name: "TrafficStars",
    category: "ad-networks",
    logo: "/logos/integrations/trafficstars.svg",
    logoFormat: "wordmark",
    logoHeight: 30,
    featured: true,
    tier: "direct",
    capabilities: ["Direct API control", "Spot bidding", "Tracking template"],
    description:
      "Pause or resume campaigns, manage direct bids, daily caps, and custom spot prices alongside S2S conversion postbacks.",
    docHref: "/docs/traffic-sources",
  },
  {
    id: "zeropark",
    name: "Zeropark",
    category: "ad-networks",
    logo: "/logos/integrations/zeropark.svg",
    logoFormat: "wordmark",
    logoHeight: 26,
    featured: true,
    tier: "preset",
    capabilities: ["Verified template", "S2S postback"],
    description:
      "Pre-mapped target, source, campaign, geo, visit cost, and click ID macros with outgoing S2S conversion postback.",
    docHref: "/docs/traffic-sources",
  },
  {
    id: "meta",
    name: "Meta",
    category: "ad-networks",
    logo: "/logos/integrations/meta.svg",
    logoFormat: "icon",
    tier: "preset",
    capabilities: ["Click token template"],
    description:
      "Captures fbclid, campaign, ad set, ad, placement, and site source parameters for attribution reporting inside Capve.",
    docHref: "/docs/traffic-sources",
  },
  {
    id: "google-ads",
    name: "Google Ads",
    category: "ad-networks",
    logo: "/logos/integrations/google-ads.svg",
    logoFormat: "icon",
    tier: "preset",
    capabilities: ["Click token template"],
    description:
      "Captures gclid, campaign, ad group, creative, keyword, placement, and device parameters for clean paid-search tracking.",
    docHref: "/docs/traffic-sources",
  },
  {
    id: "tiktok",
    name: "TikTok Ads",
    category: "ad-networks",
    logo: "/logos/integrations/tiktok.svg",
    logoFormat: "icon",
    tier: "preset",
    capabilities: ["Click token template"],
    description:
      "Captures ttclid, campaign, ad group, ad, and placement tokens into Capve sub IDs for campaign and creative breakdowns.",
    docHref: "/docs/traffic-sources",
  },
];

export const AFFILIATE_PLATFORM_INTEGRATIONS: IntegrationItem[] = [
  {
    id: "cellxpert",
    name: "Cellxpert",
    category: "affiliate-platforms",
    logo: "/logos/integrations/cellxpert.svg",
    logoFormat: "wordmark",
    logoHeight: 20,
    featured: true,
    tier: "preset",
    capabilities: ["Casino preset", "Reg & FTD events"],
    description:
      "Editable click-ID (subid) and commission postback presets for separate registration and first-time deposit events.",
    docHref: "/docs/networks",
  },
  {
    id: "affilka",
    name: "Affilka",
    subtitle: "SOFTSWISS",
    category: "affiliate-platforms",
    logo: "/logos/integrations/softswiss.svg",
    logoFormat: "wordmark",
    logoHeight: 19,
    featured: true,
    tier: "preset",
    capabilities: ["Casino preset", "Reg & FTD events"],
    description:
      "Editable var click-ID and payout postback presets built for SOFTSWISS casino affiliate programs.",
    docHref: "/docs/networks",
  },
  {
    id: "myaffiliates",
    name: "MyAffiliates",
    category: "affiliate-platforms",
    logo: "/logos/integrations/myaffiliates.png",
    logoFormat: "wordmark",
    logoHeight: 26,
    featured: true,
    tier: "preset",
    capabilities: ["Casino preset", "Auto-detect links"],
    description:
      "Editable payload and amount postback preset with automatic click-ID parameter detection on record.* tracking links.",
    docHref: "/docs/networks",
  },
  {
    id: "affise",
    name: "Affise",
    category: "affiliate-platforms",
    logo: "/logos/integrations/affise.svg",
    logoFormat: "wordmark",
    logoHeight: 18,
    featured: true,
    tier: "preset",
    capabilities: ["Verified S2S", "Status updates"],
    description:
      "Verified sub1, sum, and status postback preset for multi-offer partner marketing programs.",
    docHref: "/docs/networks",
  },
  {
    id: "everflow",
    name: "Everflow",
    category: "affiliate-platforms",
    logo: "/logos/integrations/everflow.svg",
    logoFormat: "wordmark",
    logoHeight: 20,
    featured: true,
    tier: "preset",
    capabilities: ["Verified S2S", "Offer templates"],
    description:
      "Verified sub1 and payout_amount postback preset ready to drop into Everflow partner programs.",
    docHref: "/docs/networks",
  },
  {
    id: "tune",
    name: "TUNE",
    subtitle: "HasOffers",
    category: "affiliate-platforms",
    logo: "/logos/integrations/tune.png",
    logoFormat: "wordmark",
    logoHeight: 20,
    tier: "preset",
    capabilities: ["Verified S2S", "Offer templates"],
    description:
      "Verified aff_sub and payout postback preset for TUNE and HasOffers affiliate networks.",
    docHref: "/docs/networks",
  },
  {
    id: "cake",
    name: "CAKE",
    category: "affiliate-platforms",
    logo: "/logos/integrations/cake.svg",
    logoFormat: "wordmark",
    logoHeight: 30,
    tier: "preset",
    capabilities: ["Verified S2S", "Offer templates"],
    description:
      "Verified #s2# and #price# postback preset for CAKE affiliate and lead distribution programs.",
    docHref: "/docs/networks",
  },
];

export const AI_CLIENT_INTEGRATIONS: IntegrationItem[] = [
  {
    id: "chatgpt",
    name: "ChatGPT",
    category: "ai-assistants",
    logo: "/logos/ai-clients/chatgpt.svg",
    logoFormat: "icon",
    featured: true,
    tier: "mcp",
    capabilities: ["Built-in Ask Capve", "MCP OAuth"],
    description:
      "Connect your own ChatGPT plan to the built-in Ask Capve copilot with explicit confirmation cards, or connect via MCP OAuth.",
    docHref: "/docs/mcp/chatgpt",
  },
  {
    id: "claude",
    name: "Claude",
    category: "ai-assistants",
    logo: "/logos/ai-clients/claude.svg",
    logoFormat: "icon",
    featured: true,
    tier: "mcp",
    capabilities: ["1-click OAuth", `${MCP_TOOL_COUNT} MCP tools`],
    description:
      "Add Capve as a custom connector in claude.ai, Claude Desktop, or mobile to inspect reports and update campaigns.",
    docHref: "/docs/mcp/claude",
  },
  {
    id: "claude-code",
    name: "Claude Code",
    category: "ai-assistants",
    logo: "/logos/ai-clients/claude-code.svg",
    logoFormat: "icon",
    tier: "mcp",
    capabilities: ["1-command CLI", `${MCP_TOOL_COUNT} MCP tools`],
    description:
      "Connect in a single terminal command over Streamable HTTP and authenticate with OAuth in your browser.",
    docHref: "/docs/mcp/claude-code",
  },
  {
    id: "cursor",
    name: "Cursor",
    category: "ai-assistants",
    logo: "/logos/ai-clients/cursor.svg",
    logoFormat: "icon",
    featured: true,
    tier: "mcp",
    capabilities: ["1-click install", `${MCP_TOOL_COUNT} MCP tools`],
    description:
      "Install Capve in Cursor with one click to automate offer setup, cost audits, and postback debugging.",
    docHref: "/docs/mcp/cursor",
  },
  {
    id: "vscode",
    name: "VS Code",
    subtitle: "GitHub Copilot",
    category: "ai-assistants",
    logo: "/logos/ai-clients/vscode.svg",
    logoFormat: "icon",
    tier: "mcp",
    capabilities: ["1-click install", `${MCP_TOOL_COUNT} MCP tools`],
    description:
      "Add Capve to VS Code or Insiders for GitHub Copilot agent mode with full OAuth authentication.",
    docHref: "/docs/mcp/vscode",
  },
  {
    id: "grok",
    name: "Grok",
    category: "ai-assistants",
    logo: "/logos/ai-clients/grok.svg",
    logoFormat: "icon",
    featured: true,
    tier: "webhook",
    capabilities: ["Grok Bot webhooks", "MCP connector"],
    description:
      "Receive automated ROI, spend, and zone-blacklist alerts directly in Grok Bot routines, or attach Capve as an MCP connector.",
    docHref: "/docs/mcp/grok",
  },
  {
    id: "codex",
    name: "Codex",
    category: "ai-assistants",
    logo: "/logos/ai-clients/codex.svg",
    logoFormat: "icon",
    tier: "mcp",
    capabilities: ["CLI & IDE MCP", `${MCP_TOOL_COUNT} MCP tools`],
    description:
      "Connect OpenAI Codex CLI or IDE extensions over OAuth to run structured queries and campaign operations.",
    docHref: "/docs/mcp/codex",
  },
  {
    id: "gemini-cli",
    name: "Gemini CLI",
    category: "ai-assistants",
    logo: "/logos/ai-clients/gemini-cli.svg",
    logoFormat: "icon",
    tier: "mcp",
    capabilities: ["Terminal MCP", `${MCP_TOOL_COUNT} MCP tools`],
    description:
      "Add Capve in one command from Gemini CLI and authenticate directly through OAuth.",
    docHref: "/docs/mcp/gemini-cli",
  },
  {
    id: "windsurf",
    name: "Windsurf",
    category: "ai-assistants",
    logo: "/logos/ai-clients/windsurf.svg",
    logoFormat: "icon",
    tier: "mcp",
    capabilities: ["Cascade MCP", `${MCP_TOOL_COUNT} MCP tools`],
    description:
      "Drop the Capve remote server entry into Cascade mcp_config.json and sign in with OAuth.",
    docHref: "/docs/mcp/windsurf",
  },
  {
    id: "zed",
    name: "Zed",
    category: "ai-assistants",
    logo: "/logos/ai-clients/zed.svg",
    logoFormat: "icon",
    tier: "mcp",
    capabilities: ["Context server", `${MCP_TOOL_COUNT} MCP tools`],
    description:
      "Register Capve as a remote context server in Zed settings to query campaign stats from the agent panel.",
    docHref: "/docs/mcp/zed",
  },
  {
    id: "lm-studio",
    name: "LM Studio",
    category: "ai-assistants",
    logo: "/logos/ai-clients/lm-studio.svg",
    logoFormat: "icon",
    tier: "mcp",
    capabilities: ["1-click local MCP", `${MCP_TOOL_COUNT} MCP tools`],
    description:
      "Install Capve into LM Studio with one click so local models can inspect reports and propose campaign changes.",
    docHref: "/docs/mcp/lm-studio",
  },
];

export const ALL_INTEGRATIONS: IntegrationItem[] = [
  ...AD_NETWORK_INTEGRATIONS,
  ...AFFILIATE_PLATFORM_INTEGRATIONS,
  ...AI_CLIENT_INTEGRATIONS,
];

const BY_ID = new Map(ALL_INTEGRATIONS.map((item) => [item.id, item]));

function pickIntegrations(ids: string[]): IntegrationItem[] {
  return ids.map((id) => BY_ID.get(id)).filter((item): item is IntegrationItem => item !== undefined);
}

/** Curated top-recognition marks displayed directly below the homepage hero. */
export const HERO_LOGOS: IntegrationItem[] = pickIntegrations([
  "propellerads",
  "adcash",
  "richads",
  "trafficstars",
  "zeropark",
  "cellxpert",
  "affilka",
  "myaffiliates",
  "chatgpt",
  "claude",
]);

export const DIRECT_AD_NETWORKS = AD_NETWORK_INTEGRATIONS.filter((item) => item.tier === "direct");
export const TEMPLATE_AD_NETWORKS = AD_NETWORK_INTEGRATIONS.filter((item) => item.tier !== "direct");
