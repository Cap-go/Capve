import { Link } from "react-router-dom";
import { CodeBlock } from "../../components/CodeBlock";
import { appBaseUrl } from "../../lib/constants";
import { MCP_EXAMPLE_PROMPTS, mcpJsonConfig, mcpUrl } from "../../lib/mcp";
import { MCP_TOOL_COUNT } from "../../marketing/content/features";
import { AI_GUIDE_PLATFORMS } from "./DocsMcpPlatform";

const TOOL_GROUPS: Array<[string, string[]]> = [
  ["Getting started", ["get_onboarding", "update_onboarding"]],
  ["Billing", ["get_billing_status"]],
  ["Platform admin (admin accounts only)", ["get_stripe_setup_status"]],
  [
    "Campaigns",
    [
      "list_campaigns",
      "get_campaign",
      "create_campaign",
      "update_campaign",
      "delete_campaign",
      "bulk_update_campaigns",
      "clone_campaign",
      "list_campaign_creatives",
      "create_campaign_creative",
      "update_campaign_creative",
      "delete_campaign_creative",
      "get_campaign_tracking",
      "get_campaign_stats",
      "list_clicks",
      "list_conversions",
      "send_test_conversion",
    ],
  ],
  ["Affiliates", ["list_affiliates", "create_affiliate"]],
  [
    "Routing",
    [
      "get_rotation",
      "set_rotation",
      "create_path",
      "update_path",
      "delete_path",
      "list_rules",
      "create_rule",
      "update_rule",
      "delete_rule",
    ],
  ],
  [
    "Anti-fraud",
    [
      "get_traffic_filter",
      "set_traffic_filter",
      "list_blocklist",
      "add_to_blocklist",
      "remove_from_blocklist",
    ],
  ],
  [
    "Entities",
    [
      "list_groups",
      "create_group",
      "delete_group",
      "list_traffic_sources",
      "create_traffic_source",
      "update_traffic_source",
      "delete_traffic_source",
      "list_networks",
      "create_network",
      "update_network",
      "delete_network",
      "list_landers",
      "create_lander",
      "update_lander",
      "delete_lander",
      "list_offers",
      "create_offer",
      "update_offer",
      "delete_offer",
      "list_brands",
      "create_brand",
      "update_brand",
      "list_deals",
      "change_deal",
    ],
  ],
  [
    "Postbacks",
    [
      "list_postbacks",
      "create_postback",
      "update_postback",
      "delete_postback",
      "get_postback_key",
      "set_postback_key_required",
      "rotate_postback_key",
      "list_postback_deliveries",
    ],
  ],
  [
    "Sources & cost",
    [
      "list_source_templates",
      "create_traffic_source_from_template",
      "create_network_from_template",
      "list_api_connections",
      "get_traffic_source_settings",
      "update_traffic_source_settings",
      "sync_traffic_source_cost",
      "list_traffic_source_campaigns",
      "list_campaign_mappings",
      "list_campaign_mapping_suggestions",
      "create_campaign_mapping",
      "delete_campaign_mapping",
      "get_campaign_source_link",
      "list_cost_updates",
      "update_campaign_cost",
    ],
  ],
  ["Platform management (beta)", ["list_platform_integrations", "get_platform_connection", "configure_platform_connection", "read_platform_data", "execute_platform_action", "list_platform_operations"]],
  ["AI bidding (beta)", ["get_bidding_settings", "set_bidding_settings", "analyze_bidding", "get_bid_recommendations"]],
  ["Reports", ["report_campaigns", "report_grouped", "report_creatives", "report_drilldown", "report_trends"]],
  ["Automation", ["list_triggers", "create_trigger", "delete_trigger", "list_notes", "add_note"]],
  [
    "Zone rules & alerts",
    [
      "list_automation_rules",
      "create_automation_rule",
      "set_automation_rule_enabled",
      "run_automation_rule",
      "delete_automation_rule",
      "list_zone_blacklist",
      "add_zones_to_blacklist",
      "remove_blacklisted_zone",
    ],
  ],
  [
    "Settings & domains",
    [
      "get_settings",
      "update_settings",
      "list_tracking_domains",
      "add_tracking_domain",
      "delete_tracking_domain",
      "set_campaign_tracking_domain",
    ],
  ],
  ["Team", ["whoami", "list_team", "invite_team_member", "resend_team_invite", "remove_team_member", "list_notifications", "list_activity"]],
];

export function DocsMcp() {
  const base = appBaseUrl();
  return (
    <>
      <h1>AI &amp; MCP overview</h1>
      <p className="docs-lead">
        Connect ChatGPT, Grok &amp; Grok Bot, Cursor, VS Code, Codex, Gemini CLI, Windsurf, Zed, LM Studio,
        Claude, or any{" "}
        <a href="https://modelcontextprotocol.io" target="_blank" rel="noreferrer">
          Model Context Protocol
        </a>{" "}
        client to all {MCP_TOOL_COUNT} Capve tools.
      </p>
      <p>
        Inside the dashboard you can also open <strong>Ask Capve</strong> to use your own ChatGPT plan with
        explicit confirmation cards before every write. For automated background alerts, connect{" "}
        <Link to="/docs/agent-alerts">Grok Bot routines, T3 CLI, or signed HTTPS webhooks</Link>.
      </p>
      <CodeBlock label="Universal remote MCP server URL">{mcpUrl(base)}</CodeBlock>

      <h2>Choose your AI platform</h2>
      <p>Pick your client below for step-by-step OAuth, API token, and one-click setup instructions:</p>
      <div className="docs-platform-grid">
        {AI_GUIDE_PLATFORMS.map((platform) => (
          <Link className="docs-platform-card" key={platform.id} to={platform.href}>
            <span className="docs-platform-logo-sm">
              <img alt="" aria-hidden="true" height={22} src={`/logos/ai-clients/${platform.id}.svg`} width={22} />
            </span>
            <span className="min-w-0">
              <strong>{platform.name}</strong>
              <small>{platform.tagline}</small>
            </span>
          </Link>
        ))}
        <Link className="docs-platform-card" to="/docs/agent-alerts">
          <span className="docs-platform-logo-sm">
            <img alt="" aria-hidden="true" height={22} src="/logos/ai-clients/grok.svg" width={22} />
          </span>
          <span className="min-w-0">
            <strong>Agent alerts &amp; webhooks</strong>
            <small>Grok Bot routines, T3 relay &amp; HMAC</small>
          </span>
        </Link>
      </div>

      <h2>Connect with OAuth</h2>
      <p>
        Add the server URL above to any MCP client and select OAuth. Capve supports OAuth authorization code
        flow with PKCE (S256), automatic discovery, and dynamic client registration. Sign in with your Capve
        account and review the permissions before approving.
      </p>
      <p>
        OAuth grants access to your personal account for up to 30 days (team accounts and platform admin are
        excluded). Revoke connected apps anytime from <Link to="/app/mcp">API &amp; MCP</Link>; signing out
        everywhere or resetting your password revokes them immediately.
      </p>

      <h2>Connect with an API token</h2>
      <p>
        For headless scripts, CI runners, or team accounts, create a personal token under{" "}
        <Link to="/app/mcp">API &amp; MCP</Link>. Tokens start with <code>capve_</code>, follow your account
        role, and are shown once. Most HTTP MCP clients accept this standard configuration:
      </p>
      <CodeBlock label="Standard mcp.json (HTTP + Bearer token)">{mcpJsonConfig(base)}</CodeBlock>
      <p>
        See each platform guide above for exact config paths, CLI commands, and native options (including{" "}
        <Link to="/docs/mcp/chatgpt">OpenAI Responses API</Link> and{" "}
        <Link to="/docs/mcp/grok#grok-bot">Grok Bot routines</Link>).
      </p>

      <h2>Ask</h2>
      <ul>
        {MCP_EXAMPLE_PROMPTS.map((prompt) => (
          <li key={prompt}>{prompt}</li>
        ))}
      </ul>

      <h2>Tools</h2>
      <p>
        Every tool calls the same authenticated API as the dashboard, with identical validation and role
        checks. Money is in cents. Report dates accept ISO dates or Unix milliseconds in your account timezone.
        Start with <code>whoami</code> to verify the connected account before making edits.
      </p>
      <table className="table">
        <thead>
          <tr>
            <th>Area</th>
            <th>Tools</th>
          </tr>
        </thead>
        <tbody>
          {TOOL_GROUPS.map(([area, tools]) => (
            <tr key={area}>
              <td>{area}</td>
              <td className="mono">{tools.join(", ")}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <h2>Protocol</h2>
      <p>
        Streamable HTTP transport, JSON responses, stateless. Send{" "}
        <code>Authorization: Bearer &lt;access_token&gt;</code> on every request. Requests without a valid token
        return <code>401</code> with OAuth discovery in <code>WWW-Authenticate</code>. The same token works on
        the REST API (<code>/api/*</code>), except for token management.
      </p>
      <CodeBlock label="List tools over HTTP">{`curl ${mcpUrl(base)} \\
  -H "Authorization: Bearer capve_YOUR_TOKEN" \\
  -H "Accept: application/json, text/event-stream" \\
  -H "MCP-Protocol-Version: 2025-11-25" \\
  -H "Content-Type: application/json" \\
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'`}</CodeBlock>

      <h2><span id="agent-alerts" className="scroll-mt-24">Push alerts to your agent</span></h2>
      <p>
        Under <strong>Campaigns → Optimization → Automation</strong>, Capve checks active campaigns every 15
        minutes and pushes ROI/spend alerts or new zone-blacklist entries directly to{" "}
        <Link to="/docs/mcp/grok#grok-bot">Grok Bot routines</Link>,{" "}
        <Link to="/docs/agent-alerts#t3-relay">T3 CLI threads</Link>, or{" "}
        <Link to="/docs/agent-alerts#custom-receivers">custom HMAC-SHA256 webhooks</Link>. Read the full{" "}
        <Link to="/docs/agent-alerts">Agent alerts &amp; webhooks guide</Link> for setup steps and signature
        verification.
      </p>
    </>
  );
}
