import { DocsAccounts } from "../pages/docs/DocsAccounts";
import { DocsAgentAlerts } from "../pages/docs/DocsAgentAlerts";
import { DocsOverview } from "../pages/docs/DocsOverview";
import { DocsClickIds } from "../pages/docs/DocsClickIds";
import { DocsCampaigns } from "../pages/docs/DocsCampaigns";
import { DocsCreatives } from "../pages/docs/DocsCreatives";
import { DocsStartCampaign } from "../pages/docs/DocsStartCampaign";
import { DocsNetworks } from "../pages/docs/DocsNetworks";
import { DocsMcp } from "../pages/docs/DocsMcp";
import {
  DocsMcpChatgpt,
  DocsMcpClaude,
  DocsMcpClaudeCode,
  DocsMcpCodex,
  DocsMcpCursor,
  DocsMcpGeminiCli,
  DocsMcpGrok,
  DocsMcpLmStudio,
  DocsMcpVscode,
  DocsMcpWindsurf,
  DocsMcpZed,
} from "../pages/docs/DocsMcpPlatform";
import { DocsPostback } from "../pages/docs/DocsPostback";
import { DocsTrafficSources } from "../pages/docs/DocsTrafficSources";
import { DocsTrackingLinks } from "../pages/docs/DocsTrackingLinks";
import { DocsRouting } from "../pages/docs/DocsRouting";
import { DocsBrowserAttribution } from "../pages/docs/DocsBrowserAttribution";
import { DocsServerConversions } from "../pages/docs/DocsServerConversions";
import { DocsConvertApi } from "../pages/docs/DocsConvertApi";
import { DocsGlossary } from "../pages/docs/DocsGlossary";

export const DOC_CONTENT = {
  "": DocsOverview,
  "click-ids": DocsClickIds,
  networks: DocsNetworks,
  "start-a-campaign": DocsStartCampaign,
  campaigns: DocsCampaigns,
  accounts: DocsAccounts,
  mcp: DocsMcp,
  "mcp/chatgpt": DocsMcpChatgpt,
  "mcp/grok": DocsMcpGrok,
  "mcp/cursor": DocsMcpCursor,
  "mcp/vscode": DocsMcpVscode,
  "mcp/codex": DocsMcpCodex,
  "mcp/gemini-cli": DocsMcpGeminiCli,
  "mcp/windsurf": DocsMcpWindsurf,
  "mcp/zed": DocsMcpZed,
  "mcp/lm-studio": DocsMcpLmStudio,
  "mcp/claude": DocsMcpClaude,
  "mcp/claude-code": DocsMcpClaudeCode,
  "agent-alerts": DocsAgentAlerts,
  postback: DocsPostback,
  "traffic-sources": DocsTrafficSources,
  "ab-test-creatives": DocsCreatives,
  "tracking-links": DocsTrackingLinks,
  routing: DocsRouting,
  "browser-attribution": DocsBrowserAttribution,
  "server-conversions": DocsServerConversions,
  "api/convert": DocsConvertApi,
  glossary: DocsGlossary,
};
