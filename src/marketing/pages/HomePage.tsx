import { useRef, useState, type KeyboardEvent } from "react";
import { Link } from "react-router-dom";
import { ENTRY_PRICE_SUMMARY } from "../../../shared/billing";
import { Icon } from "../../components/Icon";
import { Pricing } from "../../components/Pricing";
import { PRODUCTION_APP_URL } from "../../lib/constants";
import { mcpUrl } from "../../lib/mcp";
import {
  CardGrid,
  CodeSnippet,
  Container,
  CtaBand,
  FaqList,
  SectionHeading,
  TrialButtons,
} from "../blocks";
import { COMPETITORS } from "../content/competitors";
import { FEATURES, MCP_TOOL_COUNT } from "../content/features";
import { DIRECT_AD_NETWORKS } from "../content/integrations";
import { HOME_FAQS } from "../content/pages";
import { SOLUTIONS } from "../content/solutions";
import { AiClientLogoGrid, HeroLogoStrip, IntegrationsShowcase } from "../IntegrationLogos";
import { MarketingLayout } from "../Layout";
import { ProductMock, ProfitPreview } from "../ProductMock";

type AiTab = "copilot" | "mcp" | "webhook";

const AI_TABS: Array<{ id: AiTab; label: string }> = [
  { id: "copilot", label: "Ask Capve" },
  { id: "mcp", label: "MCP Server" },
  { id: "webhook", label: "Grok Bot & Webhooks" },
];

const AGENT_WEBHOOK_PAYLOAD = `{
  "event_id": "evt_01JQF7W4K8P3M2X9",
  "event_type": "campaign.alert",
  "campaign_id": "cmp_casino_de_pop",
  "rule_id": "rul_spend_no_ftd",
  "window_start_ms": 1766016000000,
  "window_end_ms": 1766102400000,
  "metrics": { "clicks": 1840, "spend_usd": 148.20, "ftds": 0 }
}`;

const CASINO_PROMPTS = [
  "Compare the reported commissions and traffic costs for the casino affiliate programs I promote.",
  "Show zones with registrations but no FTDs in the last seven days.",
  "Set up a 50/50 split between these two casino offers and track registration and FTD events.",
];

const FLOW = [
  { title: "Connect your offers", body: "Group offers by affiliate program and set up postbacks for registrations, first deposits and commissions." },
  { title: "Send traffic", body: "Use a Capve link in your ads. Split clicks between landing pages or send visitors straight to an offer." },
  { title: "Compare profit", body: "See commissions, cost and ROI by offer or traffic source. Shift spend to the placements that pay off." },
];

const PROOF = [
  { value: "$29/mo", label: "all features · 250K real clicks" },
  { value: "0", label: "overage fees · traffic never stops" },
  { value: String(DIRECT_AD_NETWORKS.length), label: "ad networks with direct API control" },
  { value: String(MCP_TOOL_COUNT), label: "MCP tools + Ask Capve AI" },
];

const SPOTLIGHTS = [
  {
    kicker: "Ad-network control",
    title: "Manage live spend without tab switching",
    body: "Pause or resume campaigns, adjust zone bids, exclude bad placements, and import hourly spend with daily USD/EUR FX tracking across PropellerAds, Adcash, RichAds and TrafficStars.",
    tags: ["Direct API", "Hourly FX", "Status sync"],
    href: "/features/automation",
  },
  {
    kicker: "Revenue accuracy",
    title: "Registrations, FTDs & effective-dated brand deals",
    body: "Track CPA, RevShare and hybrid FTD deals per brand without mixing USD and EUR. Binom-compatible S2S postbacks update approvals, rejections and repeat deposits cleanly.",
    tags: ["CPA + RS %", "S2S postbacks", "USD / EUR"],
    href: "/features/postback-tracking",
  },
  {
    kicker: "Optimization",
    title: "95% creative z-tests, routing & bot filtering",
    body: "Split traffic across weighted landers and offers with geo, device and sub-ID rules. Blocklist datacenter ASNs, route bots to safe pages, and serve custom HTTPS tracking domains.",
    tags: ["95% z-test", "Safe pages", "Custom HTTPS"],
    href: "/features/traffic-routing",
  },
];

function AiWorkflowPanel() {
  const [tab, setTab] = useState<AiTab>("copilot");
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  function onTabKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") nextIndex = (index + 1) % AI_TABS.length;
    else if (event.key === "ArrowLeft") nextIndex = (index - 1 + AI_TABS.length) % AI_TABS.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = AI_TABS.length - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    setTab(AI_TABS[nextIndex].id);
    tabRefs.current[nextIndex]?.focus();
  }

  return (
    <div className="min-w-0 space-y-4">
      <div className="inline-flex flex-wrap gap-1 rounded-xl border border-[#26262a] bg-[#151517] p-1" role="tablist" aria-label="AI workflow examples">
        {AI_TABS.map((item, index) => {
          const selected = tab === item.id;
          return (
            <button
              key={item.id}
              ref={(el) => {
                tabRefs.current[index] = el;
              }}
              id={`mk-ai-tab-${item.id}`}
              aria-controls={`mk-ai-panel-${item.id}`}
              aria-selected={selected}
              className={selected ? "mk-dark-tab mk-dark-tab-active" : "mk-dark-tab"}
              onClick={() => setTab(item.id)}
              onKeyDown={(event) => onTabKeyDown(event, index)}
              role="tab"
              tabIndex={selected ? 0 : -1}
              type="button"
            >
              {item.label}
            </button>
          );
        })}
      </div>

      {tab === "mcp" && (
        <div className="space-y-4" id="mk-ai-panel-mcp" role="tabpanel" aria-labelledby="mk-ai-tab-mcp" tabIndex={0}>
          <CodeSnippet label="Universal remote MCP URL (OAuth or Bearer token)" text={mcpUrl(PRODUCTION_APP_URL)} />
          <div className="mk-card p-5 text-sm">
            <p className="mb-3 text-xs font-semibold uppercase tracking-wide text-[#8d8d8a]">MCP tool session</p>
            <p className="font-semibold text-white">You</p>
            <p className="mt-1 text-[#d6d6d3]">Which zones have spent without generating an FTD this week?</p>
            <p className="mt-4 font-semibold text-white">Assistant</p>
            <p className="mt-1 text-[#d6d6d3]">
              Called <code className="mk-inline-code">report_grouped</code> by <code className="mk-inline-code">sub1</code>{" "}
              for 3 casino campaigns. In this example, 14 zones spent $612 with no FTDs. Review their
              conversion delay before adding them to a blacklist for export.
            </p>
            <div className="mt-4 flex flex-wrap gap-2 border-t border-[#26262a] pt-3 text-xs">
              <Link className="text-[#b4f042] hover:underline" to="/docs/mcp/chatgpt">ChatGPT →</Link>
              <Link className="text-[#b4f042] hover:underline" to="/docs/mcp/grok">Grok →</Link>
              <Link className="text-[#b4f042] hover:underline" to="/docs/mcp/cursor">Cursor →</Link>
              <Link className="text-[#b4f042] hover:underline" to="/docs/mcp/codex">Codex →</Link>
              <Link className="text-[#b4f042] hover:underline" to="/docs/mcp/gemini-cli">Gemini CLI →</Link>
              <Link className="text-[#b4f042] hover:underline" to="/docs/mcp/claude">Claude →</Link>
            </div>
          </div>
        </div>
      )}

      {tab === "copilot" && (
        <div className="mk-card space-y-4 p-5 text-sm" id="mk-ai-panel-copilot" role="tabpanel" aria-labelledby="mk-ai-tab-copilot" tabIndex={0}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="inline-flex items-center gap-2 font-semibold text-white">
              <img alt="" aria-hidden="true" className="h-5 w-5" height={20} src="/logo.svg" width={20} />
              Ask Capve · BYO ChatGPT plan
            </span>
            <span className="rounded-full border border-[#3a4a1d] bg-[#1e2810] px-2.5 py-0.5 text-[11px] font-semibold text-[#b4f042]">
              Approval required
            </span>
          </div>
          <div className="rounded-xl border border-[#26262a] bg-[#0f0f11] p-3.5 text-[#d6d6d3]">
            <p className="text-[11px] font-semibold uppercase tracking-wide text-[#8d8d8a]">You</p>
            <p className="mt-1 text-white">Exclude zones on PropellerAds #88412 that spent over $120 with zero FTDs.</p>
          </div>
          <div className="rounded-xl border border-[#323d1b] bg-[#171d0e] p-3.5">
            <p className="text-[11px] font-semibold uppercase tracking-wide text-[#b4f042]">Proposed live action</p>
            <p className="mt-1.5 font-mono text-xs text-[#e6f9bf]">
              exclude_zones · PropellerAds #88412 · [44109, 51023, 60841, 77312]
            </p>
            <p className="mt-2 text-xs text-[#b7bdab]">
              Uses your own ChatGPT subscription. Zero extra API bill and zero server-side chat storage.
            </p>
          </div>
        </div>
      )}

      {tab === "webhook" && (
        <div className="space-y-4" id="mk-ai-panel-webhook" role="tabpanel" aria-labelledby="mk-ai-tab-webhook" tabIndex={0}>
          <CodeSnippet label="Signed alert payload · X-Capve-Signature: v1=…" text={AGENT_WEBHOOK_PAYLOAD} />
          <div className="mk-card p-5 text-sm">
            <div className="flex items-center gap-2 font-semibold text-white">
              <span className="mk-ai-badge-dark">
                <img alt="" aria-hidden="true" className="h-4 w-4" height={16} src="/logos/ai-clients/grok.svg" width={16} />
              </span>
              Grok Bot routines &amp; custom HMAC receivers
            </div>
            <p className="mt-2 text-[#d6d6d3]">
              Active campaigns are checked every 15 minutes. Alerts send numeric signals without free-form names
              to Grok Bot routines, or signed JSON to your own HTTPS relay.{" "}
              <Link className="text-[#b4f042] hover:underline" to="/docs/mcp/grok#grok-bot">Grok Bot guide →</Link>
              {" · "}
              <Link className="text-[#b4f042] hover:underline" to="/docs/agent-alerts">Webhook docs →</Link>
            </p>
          </div>
        </div>
      )}
    </div>
  );
}

export function HomePage() {
  return (
    <MarketingLayout>
      <section className="overflow-hidden bg-white">
        <Container className="pb-12 pt-10 sm:pb-16 sm:pt-14 lg:pt-16">
          <div className="grid items-center gap-12 lg:grid-cols-2">
            <div className="relative z-10 min-w-0 sm:max-lg:text-center">
              <Link className="mk-eyebrow mb-5 max-w-full sm:max-lg:mx-auto" to="/integrations">
                <b>Integrations</b>
                <span className="truncate">
                  <span className="hidden sm:inline">Direct ad-network control</span>
                  <span className="sm:hidden">4 ad networks</span>
                  {" "}&amp; {MCP_TOOL_COUNT} MCP tools
                </span>
                <Icon className="shrink-0" name="arrow" size={13} />
              </Link>
              <h1 className="mk-h1 sm:max-lg:mx-auto sm:max-lg:max-w-[22ch]">
                <span className="mk-highlight">AI-powered</span> affiliate tracking.{" "}
                <span className="block">More profitable campaigns.</span>
              </h1>
              <p className="mk-lead mt-5 max-w-[46ch] sm:max-lg:mx-auto sm:max-lg:max-w-[56ch]">
                Track affiliate clicks, first deposits and multi-currency profit alongside real ad spend.
                Control PropellerAds, Adcash, RichAds and TrafficStars right from Capve.
              </p>
              <div className="mt-7 sm:max-lg:*:justify-center max-[385px]:*:*:w-full">
                <TrialButtons secondary={{ label: "View pricing", href: "/pricing" }} />
              </div>
              <p className="mk-muted mt-3 text-sm">No card required · Bots excluded from limits · Unlimited seats</p>
            </div>
            <ProfitPreview />
          </div>
          <HeroLogoStrip />
        </Container>
      </section>

      <section className="border-y border-[var(--velo-border)] bg-[var(--velo-bg)]">
        <Container className="grid grid-cols-2 gap-y-7 py-8 md:grid-cols-4">
          {PROOF.map((item) => (
            <div key={item.label} className="border-[var(--velo-border)] pr-3 even:border-l even:pl-5 md:pl-6 md:first:pl-0 md:not-first:border-l">
              <p className="text-3xl font-semibold tracking-tight sm:text-4xl">{item.value}</p>
              <p className="mk-muted mt-1 text-sm">{item.label}</p>
            </div>
          ))}
        </Container>
      </section>

      <section className="py-16 sm:py-24">
        <Container>
          <SectionHeading
            center
            kicker="How it works"
            title="From tracking link to profit report."
            lead="Switch between Profit & FTDs, Ask Capve AI confirmations, and 95% creative z-tests inside the preview below."
          />
          <div className="mx-auto mt-10 max-w-4xl @container">
            <ProductMock />
          </div>
          <ol className="mt-10 grid gap-8 md:grid-cols-3">
            {FLOW.map((step, index) => (
              <li className="border-t border-[var(--velo-border)] pt-5" key={step.title}>
                <span className="font-mono text-sm text-[var(--color-brand-deep)]">0{index + 1}</span>
                <h3 className="mt-3 text-xl font-semibold">{step.title}</h3>
                <p className="mk-muted mt-2 leading-relaxed">{step.body}</p>
              </li>
            ))}
          </ol>
        </Container>
      </section>

      <IntegrationsShowcase />

      <section className="mk-dark py-16 sm:py-24">
        <Container className="grid items-start gap-12 lg:grid-cols-[1.05fr_0.95fr]">
          <div className="min-w-0">
            <p className="mk-kicker">Ask Capve, MCP &amp; agent webhooks</p>
            <h2 className="mk-h2 mt-2">Ask about FTDs. Push live changes with one click.</h2>
            <p className="mk-lead mt-4">
              Run the built-in <strong>Ask Capve</strong> copilot on your own ChatGPT plan (explicit confirmation
              card before every write), connect 11 AI clients through {MCP_TOOL_COUNT} MCP tools, or route 15-minute
              ROI and spend alerts straight to Grok Bot and signed agent webhooks.
            </p>
            <div className="mt-7">
              <p className="mb-3 text-xs font-semibold uppercase tracking-wider text-[#8d8d8a]">
                Works with 11 AI assistants &amp; MCP clients
              </p>
              <AiClientLogoGrid columns={3} variant="dark" />
            </div>
            <ul className="mt-7 space-y-3">
              {CASINO_PROMPTS.map((prompt) => (
                <li className="border-l-2 border-[var(--color-brand)] pl-4 text-[14.5px] text-[#d6d6d3]" key={prompt}>
                  “{prompt}”
                </li>
              ))}
            </ul>
            <div className="mt-8 flex flex-wrap gap-3">
              <Link className="btn mk-btn-brand mk-btn-lg" to="/features/ai-mcp">
                How the MCP server works
              </Link>
              <Link className="btn btn-secondary mk-btn-lg" to="/docs/mcp">
                MCP &amp; webhook docs
              </Link>
            </div>
          </div>
          <AiWorkflowPanel />
        </Container>
      </section>

      <section className="py-16 sm:py-24">
        <Container>
          <SectionHeading
            kicker="Product"
            title="Find the offers and traffic that earn their place."
            lead="Compare your affiliate programs by tracked conversions, reported commissions and traffic cost. Test landing pages, route visitors to the offers you choose and review which campaigns deserve more budget."
          />

          <div className="mt-10 grid gap-4 lg:grid-cols-3">
            {SPOTLIGHTS.map((item) => (
              <Link className="mk-card mk-spotlight-card p-6" key={item.title} to={item.href}>
                <p className="mk-kicker text-xs">{item.kicker}</p>
                <h3 className="mt-2 text-xl font-semibold tracking-tight">{item.title}</h3>
                <p className="mk-muted mt-2.5 text-[14.5px] leading-relaxed">{item.body}</p>
                <div className="mt-4 flex flex-wrap gap-1.5">
                  {item.tags.map((tag) => (
                    <span className="mk-cap-badge" key={tag}>
                      {tag}
                    </span>
                  ))}
                </div>
                <span className="mt-auto inline-flex items-center gap-1 pt-5 text-sm font-semibold">
                  Explore feature <Icon name="arrow" size={14} />
                </span>
              </Link>
            ))}
          </div>

          <div className="mt-6">
            <CardGrid
              cards={FEATURES.map((feature) => ({
                icon: feature.icon,
                title: feature.name,
                body: feature.summary,
                href: `/features/${feature.slug}`,
              }))}
            />
          </div>
        </Container>
      </section>

      <section className="border-t border-[var(--velo-border)] bg-white py-16 sm:py-24">
        <Container>
          <SectionHeading
            kicker="Solutions"
            title="Built for the affiliate behind the campaign."
            lead="Whether you promote one casino or work with several affiliate programs, keep your offers, tracked conversions and reported earnings together. Share that view with your team as you grow."
          />
          <div className="mt-10">
            <CardGrid
              columns={3}
              cards={[
                ...SOLUTIONS.map((solution) => ({
                  icon: solution.icon,
                  title: solution.name,
                  body: solution.summary,
                  href: `/solutions/${solution.slug}`,
                })),
                {
                  icon: "swap",
                  title: "Switching trackers",
                  body: "Move casino campaigns with term, macro and postback mappings, then compare registration and FTD counts.",
                  href: "/migrate",
                },
              ]}
            />
          </div>
        </Container>
      </section>

      {COMPETITORS.length > 0 && (
        <section className="border-y border-[var(--velo-border)] bg-[var(--velo-bg)] py-16 sm:py-24">
          <Container>
            <div className="flex flex-wrap items-end justify-between gap-6">
              <SectionHeading
                kicker="Compare"
                title="Clicks, not events. No server, no overage."
                lead="Compare the tracking infrastructure and pricing behind your casino affiliate campaigns. Prices are each vendor's own published monthly list price."
              />
              <Link className="btn btn-secondary shrink-0" to="/compare">
                Compare all trackers
                <Icon name="arrow" size={14} />
              </Link>
            </div>
            <div className="mt-10 overflow-x-auto rounded-2xl border border-[var(--velo-border)] bg-white">
              <table className="mk-table min-w-[720px]">
                <thead>
                  <tr>
                    <th scope="col">Tracker</th>
                    <th scope="col">Entry price</th>
                    <th scope="col">Hosting</th>
                    <th scope="col">Source code</th>
                    <th scope="col">AI assistant access</th>
                  </tr>
                </thead>
                <tbody>
                  <tr className="mk-col-capve mk-row-capve">
                    <th scope="row" className="font-semibold">
                      <span className="inline-flex items-center gap-2">
                        <img alt="" aria-hidden="true" className="h-5 w-5" height={20} src="/logo.svg" width={20} />
                        Capve
                      </span>
                    </th>
                    <td>{ENTRY_PRICE_SUMMARY}</td>
                    <td>Managed cloud (zero VPS)</td>
                    <td>Public on GitHub</td>
                    <td>Ask Capve + {MCP_TOOL_COUNT} MCP tools</td>
                  </tr>
                  {COMPETITORS.map((competitor) => (
                    <tr key={competitor.slug}>
                      <th scope="row">
                        <Link className="mk-link" to={`/compare/${competitor.slug}`}>
                          {competitor.name}
                        </Link>
                      </th>
                      <td>{competitor.facts.price}</td>
                      <td>{competitor.facts.hosting}</td>
                      <td>{competitor.facts.source}</td>
                      <td>{competitor.facts.ai}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="mk-muted mt-3 text-xs">
              Checked {COMPETITORS[0].checked}. See each comparison page for sources and details.
            </p>
          </Container>
        </section>
      )}

      <section className="py-16 sm:py-24">
        <Container className="grid items-center gap-10 lg:grid-cols-2">
          <div>
            <SectionHeading
              kicker="Switching"
              title="Move one casino campaign first."
              lead="Map your offers, source tokens and postbacks to Capve, then run a controlled slice of traffic. Compare registration, FTD and revenue totals before moving the rest."
            />
            <div className="mt-6 flex flex-wrap gap-2">
              {COMPETITORS.map((competitor) => (
                <Link className="mk-chip hover:border-[#c9c9c6]" key={competitor.slug} to={`/migrate/${competitor.slug}`}>
                  From {competitor.name}
                </Link>
              ))}
            </div>
            <div className="mt-8 flex flex-wrap gap-3">
              <Link className="btn btn-primary mk-btn-lg" to="/migrate">
                Migration guides
              </Link>
              <Link className="btn btn-secondary mk-btn-lg" to="/docs/postback">
                Postback reference
              </Link>
            </div>
          </div>
          <CodeSnippet
            label="FTD postback URL for your affiliate program"
            text={`${PRODUCTION_APP_URL}/click?cnv_id={clickid}&payout={payout}&cnv_status={status}&event=ftd&key=YOUR_POSTBACK_KEY`}
          />
        </Container>
      </section>

      <div className="border-t border-[var(--velo-border)] bg-white">
        <Pricing showFoundingOffer />
        <Container className="pb-12">
          <Link className="mk-link text-sm font-semibold" to="/pricing">
            Full pricing details and FAQ →
          </Link>
        </Container>
      </div>

      <section className="py-16 sm:py-24">
        <Container className="grid gap-10 lg:grid-cols-[0.8fr_1.2fr]">
          <SectionHeading kicker="FAQ" title="Questions casino affiliates ask first" />
          <FaqList faqs={HOME_FAQS} />
        </Container>
      </section>

      <CtaBand />
    </MarketingLayout>
  );
}
