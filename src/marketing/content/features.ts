import type { Feature } from "./types";

/** Number of MCP tools in worker/mcp/tools.ts (tests/marketing.test.ts keeps it in sync). */
export const MCP_TOOL_COUNT = 124;

export const FEATURES: Feature[] = [
  {
    slug: "click-tracking",
    icon: "cursor",
    name: "Click tracking",
    summary: "Fast global redirects with geo, device, ISP, 10 sub IDs and cost",
    title: "Fast global click tracking for affiliates",
    description:
      "Track affiliate traffic with geo, device, source tokens, external click IDs and per-click cost. Tie every click to its lander, offer and conversions.",
    eyebrow: "Click tracking",
    h1: "Know which traffic reached each casino offer.",
    lead: "Keep the source, zone, creative and cost attached to each click. Capve redirects visitors through your landers and offers, then connects the affiliate program's registration and FTD postbacks to that traffic.",
    highlights: [
      {
        icon: "globe",
        title: "Fast global redirects",
        body: "Links resolve close to each visitor with managed global routing. There is no VPS to size, patch or scale before a traffic spike.",
      },
      {
        icon: "cursor",
        title: "Full click context",
        body: "Country, region, city and ISP detected automatically at redirect. Device, OS and browser from the user agent. Referrer and language too.",
      },
      {
        icon: "hash",
        title: "10 sub IDs and named tokens",
        body: "Map any traffic-source parameter to `sub1`–`sub10`, `external_id` or `cost`, and see your own labels in reports.",
      },
      {
        icon: "admin",
        title: "Unique and bot flags",
        body: "A first-party visitor id plus an IP and user-agent hash counts uniques. Blocklists and datacenter ASNs flag bots.",
      },
    ],
    sections: [
      {
        title: "Campaign links and affiliate links",
        body: "`/c/{key}` is the campaign link you paste into a traffic source. `/r/{code}` is a per-affiliate link for partner programs. Both add `click_id` to the destination, so the conversion can find its way back to the click.",
        code: {
          label: "Campaign link with traffic-source tokens",
          text: "https://capve.app/c/YOUR_KEY?zoneid={zoneid}&campaignid={campaignid}&cost={cost}&clickid={clickid}",
        },
      },
      {
        title: "URL macros on landers and offers",
        body: "Lander, offer and destination URLs are filled per click. Pass the click id to the network, forward a sub ID, or hand a lander its LP click link with `?next={lp_click_url}` and link the lander's call to action to that `next` value.",
        bullets: [
          "`{clickid}` / `{click_id}`, `{external_id}`",
          "`{campaign_id}`, `{offer_id}`, `{lander_id}`",
          "`{country}`, `{sub1}`–`{sub10}`, `{lp_click_url}`",
        ],
        code: { label: "Offer URL", text: "https://network.example/offer?aff_sub={clickid}&s2={sub1}&geo={country}" },
      },
      {
        title: "Cost on every click",
        body: "Send `cost` on the link for CPC and CPM sources, spread a daily total over matching clicks with the cost API, or let the hourly sync pull spend from Adcash with an encrypted API key.",
      },
      {
        title: "Your own tracking domain",
        body: "Serve `/r`, `/c`, `/lp` and `/click` from a hostname you own. Every other path on that host returns 404, so a tracking domain never exposes your dashboard.",
      },
    ],
    docs: [
      { label: "Tracking links", href: "/docs/tracking-links" },
      { label: "Click IDs and sub IDs", href: "/docs/click-ids" },
      { label: "Traffic sources and cost", href: "/docs/traffic-sources" },
    ],
    faqs: [
      {
        q: "Do I need a server like with Binom or Keitaro?",
        a: "No. On capve.app we run and scale the tracking infrastructure for you with global redirects and automatic HTTPS tracking domains — no VPS to install, patch, or monitor.",
      },
      {
        q: "How are unique clicks counted?",
        a: "Per campaign, with a random first-party visitor id (`_capve_vid`) and a hash of the IP address and user agent.",
      },
      {
        q: "Which parameters can I capture?",
        a: "Up to ten sub IDs, an external click id and a cost per click. Named tokens on the traffic source map any query parameter to those slots and label them in reports.",
      },
      {
        q: "What happens to traffic when my plan's reports are locked?",
        a: "Nothing. Redirects, postbacks and conversion recording keep running. Only reports, logs and exports pause until the allowance resets or you upgrade.",
      },
    ],
  },
  {
    slug: "postback-tracking",
    icon: "swap",
    name: "S2S postbacks",
    summary: "Binom-style postbacks, events, status updates, outgoing postbacks",
    title: "S2S postback tracking with registration and FTD events",
    description:
      "Binom-style S2S postbacks for registrations, FTDs and status updates, plus postback keys, outgoing postbacks and a JSON convert API.",
    eyebrow: "Postback tracking",
    h1: "Registrations, FTDs and deposits. Separate events.",
    lead: "Your casino affiliate program calls Capve with a click ID and event. Record registrations, first-time deposits and repeat deposits separately, with the payout and status the program reports. Forward selected events to your traffic source.",
    highlights: [
      {
        icon: "swap",
        title: "Binom-style URL",
        body: "`cnv_id`, `payout`, `cnv_status` and `tx_id`: the same parameter names Binom users already saved in their networks.",
      },
      {
        icon: "hash",
        title: "Conversion events",
        body: "`event=registration`, `event=ftd`, `event=deposit`. Each event is its own conversion, with its own column in every report.",
      },
      {
        icon: "route",
        title: "Status updates",
        body: "A repeat postback for the same click moves `lead` to `sale` or `rejected`. Rejected revenue drops out of your totals.",
      },
      {
        icon: "lock",
        title: "Postback key",
        body: "Without your account key, payouts are capped to the offer payout. Turn on enforcement and keyless postbacks get a 403.",
      },
    ],
    sections: [
      {
        title: "Incoming postback",
        body: "Paste one URL into your affiliate network and replace the placeholders with the network's own macros. One URL per event if the network reports registrations and deposits separately.",
        code: {
          label: "Postback URL",
          text: "https://capve.app/click?cnv_id={clickid}&payout={payout}&cnv_status={status}&key=YOUR_POSTBACK_KEY",
        },
      },
      {
        title: "Outgoing postbacks",
        body: "Send conversions on to the places that need them, as many as you like per campaign.",
        bullets: [
          "**Campaign postbacks** fire on every status change.",
          "**Traffic-source postbacks** fire once when a conversion is approved, optionally for a share of conversions (`postback_percent`).",
          "**Network postbacks** fire once on approval for the offer's network.",
          "Any postback can be limited to a single event, such as `ftd`.",
        ],
      },
      {
        title: "Conversion data from your own backend",
        body: "If your affiliate workflow receives conversion data in a backend, send it to `POST /api/v1/convert` with the campaign's `X-Program-Secret`. Calls are idempotent by order ID, and CORS is enabled. Keep the secret on your server.",
        code: {
          label: "JSON convert API",
          text: `curl -X POST "https://capve.app/api/v1/convert" \\
  -H "Content-Type: application/json" \\
  -H "X-Program-Secret: sk_your_program_secret" \\
  -d '{"order_id":"in_2026_000145","amount":99.00,"click_id":"clk_from_redirect_url"}'`,
        },
      },
      {
        title: "Delivery log",
        body: "Inspect outgoing postbacks and their HTTP responses for 30 days. Check what Capve sent when a traffic source's conversion count differs from your report.",
      },
    ],
    docs: [
      { label: "Postback URL", href: "/docs/postback" },
      { label: "Connect an affiliate network", href: "/docs/networks" },
      { label: "Server-side conversions", href: "/docs/server-conversions" },
    ],
    faqs: [
      {
        q: "What if a network sends the same postback twice?",
        a: "Without a transaction id, a repeat for the same click and event updates status and payout, and identical repeats are ignored. Distinct `tx_id` values create separate conversions, which suits rebills and repeat deposits.",
      },
      {
        q: "What if the postback has no payout?",
        a: "Capve uses the clicked offer's payout. Event postbacks such as registrations default to 0 unless you send a payout.",
      },
      {
        q: "Which networks have templates?",
        a: "Editable presets include Cellxpert, Affilka (SOFTSWISS), MyAffiliates, TUNE, Everflow, CAKE and Affise. Verify the macros your affiliate program actually provides before sending traffic; a template is a starting point, not a verified connection to an operator.",
      },
      {
        q: "Can my own backend report conversions?",
        a: "Yes. Your backend can call the postback URL or JSON convert API with the click ID and reported conversion data. Capve records what you send; it does not calculate the commission owed by an affiliate program.",
      },
    ],
  },
  {
    slug: "traffic-routing",
    icon: "route",
    name: "Routing and rotation",
    summary: "Rules, paths, weighted landers and offers, LP clicks",
    title: "Casino offer routing, lander tests and traffic rotation",
    description:
      "Route clicks by geo, device, OS, browser, ISP, time or sub ID. Weighted, sticky, pinned or sequential rotation with LP click tracking.",
    eyebrow: "Routing",
    h1: "Test casino offers with rules and weights.",
    lead: "Match traffic to the casino offers and landers you choose for each geo and device. Split traffic by weight, then compare registrations, FTDs and reported revenue for each variant.",
    highlights: [
      {
        icon: "route",
        title: "Ordered rules",
        body: "Match on geo, device, OS, browser, ISP or ASN, language, connection, bot flag, referrer, IP or CIDR, weekday, hour and sub IDs.",
      },
      {
        icon: "chevrons",
        title: "Four rotation modes",
        body: "Weighted, sticky (a returning visitor sees the same path), pinned, or top to bottom.",
      },
      {
        icon: "landers",
        title: "Weighted landers and offers",
        body: "One path holds several landers and offers with their own weights. The chosen pair is stored on the click.",
      },
      {
        icon: "cursor",
        title: "LP click tracking",
        body: "Add `?next={lp_click_url}` to the lander URL and link the lander's CTA to that `next` value. Capve marks the LP click and sends the visitor to the click's offer.",
      },
    ],
    sections: [
      {
        title: "Rules, then the default pool",
        body: "Each campaign has ordered rules. Conditions inside a rule are AND-ed, each an `in` or `not in` list. The first rule that matches uses its own paths, and everything else falls through to the default pool. Hour and weekday conditions use the rule's own timezone.",
        bullets: [
          "Mobile traffic from DE, AT and CH goes to the German lander.",
          "Bots and datacenter IPs go to a safe page.",
          "Weekend nights in the advertiser's timezone go to a different offer.",
        ],
      },
      {
        title: "Paths for every funnel",
        body: "A path is a direct URL, an offer, or a lander followed by an offer. Mix them in one campaign to compare a pre-lander against direct linking.",
      },
      {
        title: "Split tests you can read",
        body: "Because each click stores its path, lander and offer, the grouped report compares them directly: clicks, LP CTR, conversions, EPC and ROI per variant.",
      },
    ],
    docs: [
      { label: "Routing rules and anti-fraud", href: "/docs/routing" },
      { label: "Multi-provider campaigns", href: "/docs/campaigns" },
    ],
    faqs: [
      {
        q: "Is Capve a TDS?",
        a: "Yes, in the sense media buyers use the word: it distributes traffic by rules and weights before the visitor reaches a lander or offer. It only redirects to destinations you configured, never to an arbitrary URL.",
      },
      {
        q: "Can I change weights without touching the traffic source?",
        a: "Yes. The campaign link stays the same. Edit weights, rules or paths in the dashboard, over the API or from your AI assistant, and the next click uses them.",
      },
      {
        q: "Can I copy a campaign to a new geo?",
        a: "Yes. Clone a campaign with its paths and rules, then edit what differs.",
      },
    ],
  },
  {
    slug: "anti-fraud",
    icon: "admin",
    name: "Bot filtering",
    summary: "Blocklists, datacenter ASNs and safe pages",
    title: "Bot filtering and click fraud protection for paid traffic",
    description:
      "Flag bot clicks with IP, CIDR, ASN and UA blocklists, optional datacenter-ASN filtering and per-campaign safe pages.",
    eyebrow: "Anti-fraud",
    h1: "Keep bots out of your numbers.",
    lead: "Capve flags suspicious clicks before they reach an offer. Route them like everyone else, or send them to a safe page, and judge your sources on human traffic.",
    highlights: [
      {
        icon: "admin",
        title: "Account blocklist",
        body: "Block IP addresses, CIDR ranges, ASNs and user-agent substrings once, for every campaign.",
      },
      {
        icon: "globe",
        title: "Datacenter ASN flag",
        body: "Optionally treat clicks from hosting and cloud networks as bots.",
      },
      {
        icon: "page",
        title: "Safe page",
        body: "Per campaign, send flagged clicks to a safe page instead of your lander and offer.",
      },
      {
        icon: "reports",
        title: "Bot column in reports",
        body: "Bots are counted, not hidden. See which zones send them, then blacklist those zones.",
      },
    ],
    sections: [
      {
        title: "How a click gets flagged",
        body: "Each click is checked against your blocklist and, if enabled, the datacenter-ASN list. A match sets `is_bot` on the click. The campaign's bot action then decides what happens: keep routing, or redirect to the safe page.",
      },
      {
        title: "Rules can use the bot flag too",
        body: "Bot is one of the routing conditions, so you can build a separate path for flagged traffic and still measure it.",
      },
      {
        title: "Close the loop with zone blacklists",
        body: "Automation rules blacklist zones that send clicks but no conversions. Export the list as TXT or CSV and paste it into the traffic source.",
      },
    ],
    docs: [{ label: "Routing rules and anti-fraud", href: "/docs/routing" }],
    faqs: [
      {
        q: "Does Capve use a third-party bot database?",
        a: "No. Capve uses your own blocklist, an optional datacenter-ASN check and the signals in each request. There's no external lookup, so no added latency or per-check fee.",
      },
      {
        q: "Do bot clicks count against my plan?",
        a: "No. Flagged bot clicks are recorded so you can spot bad zones and block them, but they do not count against your monthly click allowance.",
      },
    ],
  },
  {
    slug: "reports",
    icon: "reports",
    name: "Reports and drilldown",
    summary: "ROI by any dimension, 4-level drilldown, CSV",
    title: "Affiliate reports: FTDs, ROI & drilldown",
    description:
      "Campaign reports with clicks, uniques, bots, FTDs, revenue, cost, profit, ROI and EPC, grouped by any dimension with 4-level drilldown and CSV export.",
    eyebrow: "Reports",
    h1: "Compare traffic cost with FTDs and reported revenue.",
    lead: "Drill from a casino campaign into its zones, geos, landers and offers. See registration and FTD counts beside spend, cost per event and ROI, using the payouts your affiliate programs report.",
    highlights: [
      {
        icon: "reports",
        title: "Every metric that matters",
        body: "Clicks, uniques, bots, LP clicks, conversions, revenue, cost, profit, ROI, EPC and CR.",
      },
      {
        icon: "hash",
        title: "Group by anything",
        body: "Country, device, OS, browser, ISP, offer, lander, path, traffic source, date and `sub1`–`sub10`.",
      },
      {
        icon: "chevrons",
        title: "Four-level drilldown",
        body: "Campaign → sub1 → country → offer, or any other order, in one nested table.",
      },
      {
        icon: "page",
        title: "CSV export",
        body: "Download any report or raw click log. Large exports stream, so they don't time out.",
      },
    ],
    sections: [
      {
        title: "Events get their own columns",
        body: "Registrations, FTDs and other events appear next to the total in campaign stats, grouped reports and CSV exports. You see cost per registration and cost per FTD without spreadsheets.",
      },
      {
        title: "Your timezone, your days",
        body: "Set the account timezone and every date bucket follows it. `YYYY-MM-DD` ranges are calendar days where you work, not UTC.",
      },
      {
        title: "Revenue follows the reported payout",
        body: "Rejected conversions are excluded from revenue. A later status or payout update can change a conversion's contribution to your totals. Send affiliate earnings as payout when you want ROI to reflect those earnings; a player's deposit amount is not automatically your commission.",
      },
      {
        title: "Ask instead of clicking",
        body: "Every report is also an MCP tool. Ask your assistant which placements lost money this week and it reads the same data.",
      },
    ],
    docs: [{ label: "Overview", href: "/docs" }, { label: "Glossary", href: "/docs/glossary" }],
    faqs: [
      {
        q: "How long is data kept?",
        a: "Click and conversion records stay for the life of the account on capve.app. Self-hosted installs can set a raw-click retention window. Converted clicks are always kept.",
      },
      {
        q: "Can I get reports over an API?",
        a: "Yes. Reports are available over the HTTP API with a personal token, and through the MCP server.",
      },
    ],
  },
  {
    slug: "ai-mcp",
    icon: "mcp",
    name: "AI and MCP server",
    summary: `${MCP_TOOL_COUNT} MCP tools for ChatGPT, Grok, Cursor & more`,
    title: "Casino affiliate workflows through MCP and AI assistants",
    description: `Connect ChatGPT, Grok, Cursor, Codex, Gemini CLI, Claude or any MCP client. ${MCP_TOOL_COUNT} tools for campaigns, FTD reports and traffic costs.`,
    eyebrow: "AI and MCP",
    h1: "Give your assistant the affiliate workflow.",
    lead: `Use ${MCP_TOOL_COUNT} MCP tools to compare cost per FTD, set up casino offers, change lander weights and inspect postbacks. Connect any AI platform through OAuth or a personal API token, then review the changes it proposes.`,
    highlights: [
      {
        icon: "mcp",
        title: `${MCP_TOOL_COUNT} tools`,
        body: "Campaigns, paths, rules, anti-fraud, offers, landers, postbacks, sources, costs, reports, drilldown, automation, domains and team.",
      },
      {
        icon: "lock",
        title: "Same permissions as you",
        body: "Tools use Capve's authenticated API. The same API checks apply when a tool reads a report or changes a campaign.",
      },
      {
        icon: "terminal",
        title: "One endpoint, every client",
        body: "Streamable HTTP at `/mcp`, with OAuth discovery and personal API tokens. Dedicated guides for ChatGPT, Grok & Grok Bot, Cursor, VS Code, Codex, Gemini CLI, Windsurf, Zed, LM Studio and Claude.",
      },
      {
        icon: "users",
        title: "Audited",
        body: "Changes made through a token are recorded in the account's activity log, like any other change.",
      },
    ],
    sections: [
      {
        title: "Connect any AI assistant",
        body: "Add our remote MCP server URL in your client and sign in with OAuth — or use the built-in **Ask Capve** copilot with your ChatGPT plan. Dedicated step-by-step guides cover [ChatGPT](/docs/mcp/chatgpt), [Grok & Grok Bot](/docs/mcp/grok), [Cursor](/docs/mcp/cursor), [VS Code](/docs/mcp/vscode), [Codex](/docs/mcp/codex), [Gemini CLI](/docs/mcp/gemini-cli), [Windsurf](/docs/mcp/windsurf), [Zed](/docs/mcp/zed), [LM Studio](/docs/mcp/lm-studio), [Claude](/docs/mcp/claude), and [Claude Code](/docs/mcp/claude-code).",
        code: {
          label: "Universal remote MCP server URL",
          text: "https://capve.app/mcp",
        },
      },
      {
        title: "Things people ask it",
        body: "Plain requests turn into a few tool calls each.",
        bullets: [
          "Compare cost per FTD and ROI across my casino campaigns last week.",
          "Set up this casino offer with a 50/50 split between my two landers.",
          "Which zones have registrations but no FTDs in the last 7 days?",
          "Compare these casino offers by country and reported payout.",
          "Check the delivery log for FTD postbacks to this traffic source.",
        ],
      },
      {
        title: "Built for agents, not bolted on",
        body: "Tools have typed inputs and read-only or destructive hints, so clients can ask before a change. Tokens can't mint new tokens, and token management needs a browser session.",
      },
    ],
    docs: [
      { label: "AI & MCP overview", href: "/docs/mcp" },
      { label: "ChatGPT setup", href: "/docs/mcp/chatgpt" },
      { label: "Grok & Grok Bot setup", href: "/docs/mcp/grok" },
      { label: "Agent alerts & webhooks", href: "/docs/agent-alerts" },
    ],
    faqs: [
      {
        q: "Which AI assistants work with Capve?",
        a: "Any client that speaks MCP over HTTP: ChatGPT (plus built-in Ask Capve), Grok & Grok Bot, Cursor, VS Code, Codex, Gemini CLI, Windsurf, Zed, LM Studio, Claude, Claude Code and custom API agents.",
      },
      {
        q: "Can the assistant break something?",
        a: "An assistant can make changes allowed by the credentials you connect. Review its proposed actions before approving them. Tools advertise read-only or destructive hints, but your MCP client controls how it presents confirmations.",
      },
      {
        q: "Does Capve send my data to an AI provider?",
        a: "Your MCP client (or your own ChatGPT account when you connect Ask Capve) receives the results of the tools you invoke, and Capve stores no chat transcripts or AI tokens on the server. Separately, the optional AI bidding beta is disabled by default and only sends aggregate zone metrics when you explicitly opt in and run an analysis.",
      },
    ],
  },
  {
    slug: "automation",
    icon: "bolt",
    name: "Automation and costs",
    summary: "Zone blacklists, ROI alerts, cost sync",
    title: "Zone blacklists, alerts & cost sync",
    description:
      "Review casino traffic with no FTDs, record zones for a source blocklist, set ROI and spend alerts, and keep recorded traffic costs current.",
    eyebrow: "Automation",
    h1: "Find casino traffic that needs a closer look.",
    lead: "Set rules for zones with clicks but no FTDs, and alerts for campaign spend or ROI. Capve evaluates rules every 15 minutes and records matching zones for review and export. Choose a window that allows for conversion delays.",
    highlights: [
      {
        icon: "admin",
        title: "Zone blacklist rules",
        body: "Blacklist a zone after N clicks with no conversions, or with no conversions of a chosen event, in the last H hours.",
      },
      {
        icon: "bolt",
        title: "ROI and spend alerts",
        body: "Email and webhook alerts when a campaign crosses the ROI or spend threshold you set.",
      },
      {
        icon: "page",
        title: "TXT and CSV export",
        body: "Copy the blacklist straight into the traffic source's placement blocklist.",
      },
      {
        icon: "swap",
        title: "Cost sync",
        body: "Hourly spend import from Adcash, cost updates by API, and cost per click on the link.",
      },
    ],
    sections: [
      {
        title: "Rules that run every 15 minutes",
        body: "Each rule is scoped to a campaign, evaluated on a schedule and can also be run on demand. Results land in the zone blacklist with the reason.",
      },
      {
        title: "Keep recorded costs current",
        body: "Use the cost API to spread a spend total over matching clicks for a date range, optionally filtered by a token such as the zone. Reports use the cost you provide, so check the total and date range against your source's report.",
      },
      {
        title: "Webhooks for everything else",
        body: "Triggers call your URL with conversion details, and alerts can post to a webhook, so Slack, Telegram or your own tooling hear about it first.",
      },
    ],
    docs: [{ label: "Traffic sources and cost", href: "/docs/traffic-sources" }],
    faqs: [
      {
        q: "Which traffic sources have automatic cost sync?",
        a: "Adcash today, using an API key encrypted at rest. For other sources, send cost on the link or post totals to the cost API.",
      },
      {
        q: "Do blacklist rules automatically stop spend?",
        a: "No. These rules record matching zones in Capve and can send alerts. Applying a blocklist or pausing a campaign at the traffic source is a separate action. Review the conversion window before changing a campaign.",
      },
    ],
  },
  {
    slug: "open-source",
    icon: "code",
    name: "Open source & no lock-in",
    summary: "Public source on GitHub, full export, no license server",
    title: "Open-source affiliate tracker with zero vendor lock-in",
    description:
      "Public AGPL-3.0 source on GitHub. Use hosted Capve from $29/mo or self-host your own copy with zero VPS ops, license servers or lock-in.",
    eyebrow: "Open source",
    h1: "A tracker you can read, verify and leave anytime.",
    lead: "Capve's source is public on GitHub. Use capve.app for managed global tracking from $29/month, or run your own instance anytime. Your data model, postback URLs and API stay the same either way.",
    highlights: [
      {
        icon: "code",
        title: "Public source",
        body: "Licensed under AGPL-3.0. Inspect how attribution, routing and postbacks work before you trust them with your ad spend.",
      },
      {
        icon: "globe",
        title: "Managed, zero-VPS hosting",
        body: "Global redirects, automatic HTTPS tracking domains, database backups and upgrades handled for you on capve.app.",
      },
      {
        icon: "lock",
        title: "No license server",
        body: "Nothing phones home to decide whether your tracker may run, and redirects never stop if billing lapses.",
      },
      {
        icon: "swap",
        title: "No lock-in",
        body: "Export CSVs, pull everything over the HTTP API or MCP, or move to your own self-hosted install without changing postback formats.",
      },
    ],
    sections: [
      {
        title: "Hosted or self-hosted",
        body: "**capve.app** is the managed service: we run the global infrastructure, database, upgrades, monitoring and email from $29/month. **Self-hosting** lets technical teams run the same public repository on their own infrastructure if they prefer.",
      },
      {
        title: "Why managed global redirects beat a single VPS",
        body: "Redirect speed is conversion rate. A single VPS answers every click from one region and leaves you patching OS updates and scaling before traffic spikes. Capve's managed service resolves clicks near each visitor without server maintenance.",
      },
      {
        title: "Built in the open",
        body: "Changes land as pull requests with automated tests for the tracking flow, redirect safety, auth and Binom parity. You can see what changed and why.",
      },
    ],
    docs: [{ label: "Overview", href: "/docs" }],
    faqs: [
      {
        q: "If it's open source, why pay for capve.app?",
        a: "Because running a tracker in production takes ongoing ops: secrets, email delivery, custom domain certificates, migrations, monitoring and support. Hosted plans start at $29/month so you can focus on profitable campaigns instead of infrastructure.",
      },
      {
        q: "What license is Capve under?",
        a: "The [GNU Affero General Public License v3.0](https://github.com/Cap-go/Capve/blob/main/LICENSE) (AGPL-3.0). You can run, study, change and self-host it. If you let other people use a modified version over a network, you must offer them its source under the same license.",
      },
      {
        q: "Can I move from capve.app to my own install later?",
        a: "Yes. It is the same code with the same postback format, so networks only need the new host. Reports, click logs and conversions export as CSV, and everything else is available over the API.",
      },
    ],
  },
];

export function findFeature(slug: string): Feature | undefined {
  return FEATURES.find((feature) => feature.slug === slug);
}
