import { Link } from "react-router-dom";
import { ENTRY_PRICE_SUMMARY } from "../../../shared/billing";
import { Pricing } from "../../components/Pricing";
import { claudeCodeCommand } from "../../lib/mcp";
import { PRODUCTION_APP_URL } from "../../lib/constants";
import {
  CardGrid,
  CodeSnippet,
  Container,
  CtaBand,
  FaqList,
  NETWORK_TEMPLATE_NAMES,
  SectionHeading,
  SOURCE_TEMPLATE_NAMES,
  TrialButtons,
} from "../blocks";
import { COMPETITORS } from "../content/competitors";
import { FEATURES, MCP_TOOL_COUNT } from "../content/features";
import { HOME_FAQS } from "../content/pages";
import { SOLUTIONS } from "../content/solutions";
import { MarketingLayout } from "../Layout";
import { ProductMock, ProfitPreview } from "../ProductMock";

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
  { value: "$29/mo", label: "for all features" },
  { value: "0", label: "overage fees" },
  { value: "4", label: "ad networks you can manage" },
  { value: String(MCP_TOOL_COUNT), label: "MCP tools for your AI assistant" },
];

export function HomePage() {
  return (
    <MarketingLayout>
      <section className="overflow-hidden bg-white">
        <Container className="grid items-center gap-12 py-12 sm:py-16 lg:grid-cols-2 lg:py-20">
          <div className="relative z-10 min-w-0 sm:max-lg:text-center">
            <h1 className="mk-h1 sm:max-lg:mx-auto sm:max-lg:max-w-[22ch]">
              <span className="mk-highlight">AI-powered</span> affiliate tracking.{" "}
              <span className="block">More profitable campaigns.</span>
            </h1>
            <p className="mk-lead mt-5 max-w-[46ch] sm:max-lg:mx-auto sm:max-lg:max-w-[56ch]">
              Track affiliate clicks, first deposits and commissions alongside ad spend. Ask Capve
              where you’re losing money and pause ads from the same dashboard.
            </p>
            <div className="mt-7 sm:max-lg:*:justify-center max-[385px]:*:*:w-full">
              <TrialButtons secondary={{ label: "View pricing", href: "/pricing" }} />
            </div>
            <p className="mk-muted mt-3 text-sm">No card required · Unlimited team seats</p>
          </div>
          <ProfitPreview />
        </Container>
      </section>

      <section className="border-y border-[var(--velo-border)] bg-white">
        <Container className="grid grid-cols-2 gap-y-7 py-8 md:grid-cols-4">
          {PROOF.map((item) => (
            <div key={item.label} className="pr-3 even:border-l even:pl-5 md:pl-6 md:not-first:border-l md:first:pl-0 border-[var(--velo-border)]">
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

      <section className="pb-16 sm:pb-24">
        <Container>
          <SectionHeading
            kicker="Product"
            title="Find the offers and traffic that earn their place."
            lead="Compare your affiliate programs by tracked conversions, reported commissions and traffic cost. Test landing pages, route visitors to the offers you choose and review which campaigns deserve more budget."
          />
          <div className="mt-10">
            <CardGrid
              cards={FEATURES.map((feature) => ({
                icon: feature.icon,
                title: feature.name,
                body: feature.summary,
                href: `/features/${feature.slug}`,
              }))}
            />
          </div>
          <div className="mt-10 flex flex-wrap items-center gap-2">
            <span className="mr-1 text-sm font-semibold">Affiliate platform templates</span>
            {NETWORK_TEMPLATE_NAMES.map((name) => (
              <span className="mk-chip" key={name}>
                {name}
              </span>
            ))}
            <span className="mk-muted text-sm">Editable postback presets for the programs you work with.</span>
          </div>
          <div className="mt-4 flex flex-wrap items-center gap-2">
            <span className="mr-1 text-sm font-semibold">Paid traffic templates</span>
            {SOURCE_TEMPLATE_NAMES.map((name) => <span className="mk-chip" key={name}>{name}</span>)}
            <span className="mk-muted text-sm">Track the sources you buy traffic from.</span>
          </div>
        </Container>
      </section>

      <section className="mk-dark py-16 sm:py-24">
        <Container className="grid items-center gap-12 lg:grid-cols-2">
          <div className="min-w-0">
            <p className="mk-kicker">Ask Capve &amp; MCP automation</p>
            <h2 className="mk-h2 mt-2">Ask about FTDs. Push live changes with one click.</h2>
            <p className="mk-lead mt-4">
              Use the built-in <strong>Ask Capve</strong> copilot with your own ChatGPT plan (zero extra API bill,
              with an explicit confirmation card before every write) or connect Claude, Cursor and VS Code via{" "}
              {MCP_TOOL_COUNT} MCP tools (where your MCP client controls write confirmations). Compare cost per FTD,
              test creatives with 95% z-tests, rotate offers and adjust PropellerAds, Adcash, RichAds or TrafficStars
              campaigns.
            </p>
            <ul className="mt-6 space-y-3">
              {CASINO_PROMPTS.map((prompt) => (
                <li className="border-l-2 border-[var(--color-brand)] pl-4 text-[15px] text-[#d6d6d3]" key={prompt}>
                  “{prompt}”
                </li>
              ))}
            </ul>
            <div className="mt-8 flex flex-wrap gap-3">
              <Link className="btn mk-btn-brand mk-btn-lg" to="/features/ai-mcp">
                How the MCP server works
              </Link>
              <Link className="btn btn-secondary mk-btn-lg" to="/docs/mcp">
                MCP docs
              </Link>
            </div>
          </div>
          <div className="min-w-0 space-y-4">
            <CodeSnippet label="Connect Claude Code" text={claudeCodeCommand(PRODUCTION_APP_URL)} />
            <div className="mk-card p-5 text-sm">
              <p className="mb-3 text-xs font-semibold uppercase tracking-wide text-[#8d8d8a]">Example</p>
              <p className="font-semibold text-white">You</p>
              <p className="mt-1 text-[#d6d6d3]">Which zones have spent without generating an FTD this week?</p>
              <p className="mt-4 font-semibold text-white">Assistant</p>
              <p className="mt-1 text-[#d6d6d3]">
                Called <code className="mk-inline-code">report_grouped</code> by <code className="mk-inline-code">sub1</code>{" "}
                for 3 casino campaigns. In this example, 14 zones spent $612 with no FTDs. Review their
                conversion delay before adding them to a blacklist for export.
              </p>
            </div>
          </div>
        </Container>
      </section>

      <section className="py-16 sm:py-24">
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
        <section className="border-y border-[var(--velo-border)] bg-white py-16 sm:py-24">
          <Container>
            <SectionHeading
              kicker="Compare"
              title="Clicks, not events. No server, no overage."
              lead="Compare the tracking infrastructure and pricing behind your casino affiliate campaigns. Prices are each vendor's own published monthly list price."
            />
            <div className="mt-10 overflow-x-auto rounded-2xl border border-[var(--velo-border)]">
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
                  <tr className="mk-col-capve">
                    <th scope="row" className="font-semibold">
                      Capve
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
        <Pricing />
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
