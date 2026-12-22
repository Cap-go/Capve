import { useState } from "react";
import { Link } from "react-router-dom";
import { Icon, type IconName } from "../../components/Icon";
import { Container, CtaBand, PageHero, SectionHeading, TrialButtons } from "../blocks";
import { MCP_TOOL_COUNT } from "../content/features";
import {
  AD_NETWORK_INTEGRATIONS,
  AFFILIATE_PLATFORM_INTEGRATIONS,
  AI_CLIENT_INTEGRATIONS,
  ALL_INTEGRATIONS,
  INTEGRATION_TRADEMARK_NOTE,
  type IntegrationItem,
} from "../content/integrations";
import { IntegrationMark } from "../IntegrationLogos";
import { MarketingLayout } from "../Layout";

type FilterId = "all" | "ad-networks" | "affiliate-platforms" | "ai-assistants" | "webhooks-api";

const FILTERS: Array<{ id: FilterId; label: string; count?: number }> = [
  { id: "all", label: "All", count: ALL_INTEGRATIONS.length },
  { id: "ad-networks", label: "Ad networks", count: AD_NETWORK_INTEGRATIONS.length },
  { id: "affiliate-platforms", label: "Affiliate platforms", count: AFFILIATE_PLATFORM_INTEGRATIONS.length },
  { id: "ai-assistants", label: "AI & MCP", count: AI_CLIENT_INTEGRATIONS.length },
  { id: "webhooks-api", label: "Webhooks & API" },
];

const AUTOMATION_SURFACES: Array<{
  icon: IconName;
  title: string;
  badge: string;
  body: string;
  href: string;
  linkLabel: string;
  logo?: string;
}> = [
  {
    icon: "bolt",
    title: "Grok Bot routines",
    badge: "Encrypted key",
    body: "Push ROI, spend, and new zone-blacklist alerts directly to a Grok Bot webhook trigger with bearer auth and encrypted credentials.",
    href: "/docs/mcp/grok#grok-bot",
    linkLabel: "Setup guide",
    logo: "/logos/ai-clients/grok.svg",
  },
  {
    icon: "lock",
    title: "Signed agent webhooks",
    badge: "HMAC-SHA256",
    body: "Deliver campaign.alert and zones.blacklisted payloads signed with X-Capve-Signature to T3, Slack bridges, or custom HTTPS receivers.",
    href: "/docs/agent-alerts",
    linkLabel: "Webhook docs",
  },
  {
    icon: "swap",
    title: "S2S & outgoing postbacks",
    badge: "Binom-style",
    body: "Receive registration, FTD, and deposit events via /click and forward approved conversions to traffic sources or affiliate networks.",
    href: "/docs/postback",
    linkLabel: "Postback docs",
  },
  {
    icon: "code",
    title: "JSON Convert API",
    badge: "Idempotent",
    body: "Send server-side conversions to POST /api/v1/convert with X-Program-Secret. Deduplicated per order ID with CORS enabled.",
    href: "/docs/api/convert",
    linkLabel: "API reference",
  },
  {
    icon: "mcp",
    title: `HTTP API & ${MCP_TOOL_COUNT} MCP tools`,
    badge: "OAuth + tokens",
    body: "Automate every dashboard action programmatically through typed Streamable HTTP MCP tools or scoped personal API tokens.",
    href: "/docs/mcp",
    linkLabel: "MCP docs",
  },
];

function IntegrationCard({ item }: { item: IntegrationItem }) {
  const isAiIcon = item.category === "ai-assistants";
  return (
    <article className="mk-card flex flex-col p-6">
      <div className="flex min-h-10 items-center gap-3">
        {isAiIcon ? (
          <>
            <span className="mk-ai-badge-light">
              <img
                alt=""
                aria-hidden="true"
                className="h-5 w-5 object-contain"
                decoding="async"
                height={20}
                loading="lazy"
                src={item.logo}
                width={20}
              />
            </span>
            <div className="min-w-0">
              <h3 className="text-[16px] font-semibold tracking-tight">{item.name}</h3>
              {item.subtitle && <p className="text-xs text-[var(--velo-muted)]">{item.subtitle}</p>}
            </div>
          </>
        ) : (
          <IntegrationMark item={item} />
        )}
      </div>
      <div className="mt-4 flex flex-wrap gap-1.5">
        {item.capabilities.map((cap) => (
          <span
            key={cap}
            className={
              cap.includes("Direct") || cap.includes("Built-in") || cap.includes("1-click")
                ? "mk-cap-badge mk-cap-badge-accent"
                : "mk-cap-badge"
            }
          >
            {cap}
          </span>
        ))}
      </div>
      <p className="mk-muted mt-3 text-[14px] leading-relaxed">{item.description}</p>
      <Link
        className="mt-auto inline-flex items-center gap-1 pt-4 text-sm font-semibold text-[var(--velo-ink)] hover:underline underline-offset-4"
        to={item.docHref}
      >
        Setup docs
        <Icon name="arrow" size={14} />
      </Link>
    </article>
  );
}

export function IntegrationsPage() {
  const [filter, setFilter] = useState<FilterId>("all");
  const show = (section: Exclude<FilterId, "all">) => filter === "all" || filter === section;

  return (
    <MarketingLayout>
      <PageHero
        crumbs={[{ label: "Home", href: "/" }, { label: "Integrations" }]}
        eyebrow="Integrations"
        title="Connect your ad networks, affiliate programs and AI tools."
        lead={`Control campaigns on 4 ad networks directly, import pre-mapped tracking and postback presets for 11 more platforms, and connect 11 AI assistants through ${MCP_TOOL_COUNT} MCP tools and signed webhooks.`}
      >
        <TrialButtons secondary={{ label: "Read MCP docs", href: "/docs/mcp" }} />
      </PageHero>

      <section className="border-y border-[var(--velo-border)] bg-[color-mix(in_srgb,var(--velo-bg)_92%,transparent)] py-3 backdrop-blur-md sm:sticky sm:top-[60px] sm:z-30">
        <Container>
          <div className="flex flex-nowrap items-center gap-2 overflow-x-auto pb-0.5 sm:flex-wrap sm:overflow-visible sm:pb-0" role="group" aria-label="Filter integrations by category">
            {FILTERS.map((item) => {
              const active = filter === item.id;
              return (
                <button
                  key={item.id}
                  aria-pressed={active}
                  className={active ? "mk-filter-pill mk-filter-pill-active shrink-0" : "mk-filter-pill shrink-0"}
                  onClick={() => setFilter(item.id)}
                  type="button"
                >
                  {item.label}
                  {item.count !== undefined && (
                    <span className={active ? "text-[#b4f042]" : "text-[var(--velo-muted)]"}>{item.count}</span>
                  )}
                </button>
              );
            })}
          </div>
        </Container>
      </section>

      {show("ad-networks") && (
        <section className="scroll-mt-32 py-16 sm:py-20" id="ad-networks">
          <Container>
            <SectionHeading
              kicker="Traffic sources"
              title="Ad networks & spend sync"
              lead="Manage live campaigns, bids, daily budgets, and zone exclusions on PropellerAds, Adcash, RichAds, and TrafficStars — plus verified click-token templates for Zeropark, Meta, Google Ads, and TikTok."
            />
            <div className="mt-10 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
              {AD_NETWORK_INTEGRATIONS.map((item) => (
                <IntegrationCard item={item} key={item.id} />
              ))}
            </div>
          </Container>
        </section>
      )}

      {show("affiliate-platforms") && (
        <section className="scroll-mt-32 border-t border-[var(--velo-border)] bg-white py-16 sm:py-20" id="affiliate-platforms">
          <Container>
            <SectionHeading
              kicker="Affiliate networks"
              title="Affiliate platforms & postback presets"
              lead="Editable click-ID, registration, FTD, and commission presets for casino and performance affiliate platforms. Check your program's exact macros before sending live traffic."
            />
            <div className="mt-10 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
              {AFFILIATE_PLATFORM_INTEGRATIONS.map((item) => (
                <IntegrationCard item={item} key={item.id} />
              ))}
            </div>
          </Container>
        </section>
      )}

      {show("ai-assistants") && (
        <section className="scroll-mt-32 border-t border-[var(--velo-border)] py-16 sm:py-20" id="ai-assistants">
          <Container>
            <SectionHeading
              kicker="AI & MCP"
              title={`11 AI clients powered by ${MCP_TOOL_COUNT} MCP tools`}
              lead="Use the built-in Ask Capve copilot with your own ChatGPT plan or connect Grok, Cursor, VS Code, Codex, Gemini CLI, Claude, and local models via dedicated setup guides."
            />
            <div className="mt-10 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
              {AI_CLIENT_INTEGRATIONS.map((item) => (
                <IntegrationCard item={item} key={item.id} />
              ))}
            </div>
          </Container>
        </section>
      )}

      {show("webhooks-api") && (
        <section className="scroll-mt-32 border-t border-[var(--velo-border)] bg-white py-16 sm:py-20" id="webhooks-api">
          <Container>
            <SectionHeading
              kicker="Automation"
              title="Webhooks, postbacks & APIs"
              lead="Connect custom receivers, autonomous agent routines, and server-side conversion pipelines with verifiable HMAC signatures and Binom-compatible endpoints."
            />
            <div className="mt-10 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {AUTOMATION_SURFACES.map((surface) => (
                <article className="mk-card flex flex-col p-6" key={surface.title}>
                  <div className="flex items-center justify-between gap-3">
                    {surface.logo ? (
                      <span className="mk-ai-badge-light">
                        <img alt="" aria-hidden="true" className="h-5 w-5 object-contain" height={20} loading="lazy" src={surface.logo} width={20} />
                      </span>
                    ) : (
                      <span className="mk-icon">
                        <Icon name={surface.icon} />
                      </span>
                    )}
                    <span className="mk-cap-badge">{surface.badge}</span>
                  </div>
                  <h3 className="mt-4 text-[17px] font-semibold tracking-tight">{surface.title}</h3>
                  <p className="mk-muted mt-2 text-[14px] leading-relaxed">{surface.body}</p>
                  <Link
                    className="mt-auto inline-flex items-center gap-1 pt-4 text-sm font-semibold text-[var(--velo-ink)] hover:underline underline-offset-4"
                    to={surface.href}
                  >
                    {surface.linkLabel}
                    <Icon name="arrow" size={14} />
                  </Link>
                </article>
              ))}
            </div>
          </Container>
        </section>
      )}

      <section className="border-t border-[var(--velo-border)] py-10">
        <Container>
          <p className="mk-muted max-w-3xl text-xs leading-relaxed">{INTEGRATION_TRADEMARK_NOTE}</p>
        </Container>
      </section>

      <CtaBand
        title="Connect your stack in minutes."
        body="Start a 14-day free trial with all 26 integrations, Ask Capve AI, and unlimited team seats. No card required."
      />
    </MarketingLayout>
  );
}
