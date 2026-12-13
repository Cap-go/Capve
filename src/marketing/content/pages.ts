import { SUPPORT_EMAIL } from "../../lib/constants";
import { MCP_TOOL_COUNT } from "./features";
import type { Faq } from "./types";

export { SUPPORT_EMAIL };

export const HOME_FAQS: Faq[] = [
  {
    q: "What is Capve?",
    a: "A tracking and optimization dashboard for people who promote casino offers as affiliates. Organize the programs you work with, track the visitors you send, and compare the conversions and commissions those programs report alongside your traffic costs.",
  },
  {
    q: "Who is Capve built for?",
    a: "Independent casino affiliates and affiliate teams who want better tracking across the programs they have joined. Use it to compare offers, test landing pages and decide where to send traffic. Your affiliate programs continue to manage their player accounts and pay your commissions.",
  },
  {
    q: "Can I bring results from different affiliate platforms together?",
    a: "Yes. Add the offers from each program or network you work with, then configure its postbacks to send conversion events and payouts to Capve. Compare that tracked performance in one dashboard. Presets for Cellxpert, Affilka and MyAffiliates help with setup; each program must support the tracking parameters and postbacks you configure. Capve does not automatically import every balance or historical report from your affiliate accounts.",
  },
  {
    q: "How is Capve different from Binom?",
    a: `Same postback model, no VPS to rent or maintain. Capve starts at $29/month for 250K clicks (Starter $79/month for 3M, Pro $149.50/month for 15M), includes unlimited team seats, and ships with an in-console AI copilot (Ask Capve), direct ad-network controls, and a ${MCP_TOOL_COUNT}-tool MCP server. See [Capve vs Binom](/compare/binom).`,
  },
  {
    q: "Is there a free trial?",
    a: "Yes. 14 days with every feature and no card. Pick Test, Starter or Pro at signup, and the trial includes that plan's click allowance.",
  },
  {
    q: "What happens if I go over my clicks?",
    a: "There's no overage fee and no traffic is dropped. Redirects, postbacks and conversions keep working. Reports, logs and exports pause until the monthly allowance resets or you upgrade.",
  },
  {
    q: "Which traffic sources and casino affiliate platforms work?",
    a: "Tracking templates include Adcash, PropellerAds, RichAds, Zeropark and TrafficStars, plus affiliate platform presets for Cellxpert, Affilka and MyAffiliates. You can edit the macros to match your program. URL tracking and postback presets do not, by themselves, grant access to a provider’s management API.",
  },
  {
    q: "Can I compare registrations, FTDs and affiliate revenue?",
    a: "Yes, when your affiliate program sends those events and payouts to Capve. Report registrations and FTDs separately, compare cost per event, and review reported revenue by offer, source or zone. Deposit amounts are not automatically affiliate earnings: report the payout you want counted as revenue.",
  },
  {
    q: "Can I self-host Capve?",
    a: "Yes. The full source code is public on GitHub under AGPL-3.0 so you can inspect it or run your own instance anytime. The hosted service at capve.app is for teams who'd rather skip upgrades, email setup, monitoring and maintenance.",
  },
  {
    q: "Do you use my tracking data?",
    a: "Only to run the service for you. We don't sell it, advertise with it, or combine it across customers. See the [Privacy Policy](/privacy).",
  },
];

export const PLAN_FEATURES = [
  "Unlimited campaigns, traffic sources, offers, landers and team seats",
  "Routing rules, weighted landers and offers, LP clicks",
  "Registration, FTD and deposit postbacks, outgoing postbacks, convert API",
  "Effective-dated brand CPA deals (USD/EUR) & daily FX profit tracking",
  "Creative split testing with automated 95% statistical significance",
  "Ask Capve in-console AI copilot (uses your own ChatGPT plan)",
  "Direct ad-network controls (PropellerAds, Adcash, RichAds, TrafficStars)",
  `HTTP API and MCP server (${MCP_TOOL_COUNT} tools, OAuth + API tokens)`,
  "Custom HTTPS tracking domains, bot filtering, blocklists and safe pages",
];

export const PRICING_FAQS: Faq[] = [
  {
    q: "What counts as a click?",
    a: "Each real (non-bot) visit to a campaign or affiliate link across your account. Flagged bot clicks, LP clicks, postbacks and conversions do not count against your monthly allowance.",
  },
  {
    q: "What happens when I reach my plan's clicks?",
    a: "Nothing breaks and nothing is billed. Redirects, LP clicks, postbacks and the convert API keep running. Reports, raw logs and CSV exports pause until the allowance resets on the 1st (UTC) or you upgrade.",
  },
  {
    q: "Do I need a card for the trial?",
    a: "No. The trial lasts 14 days and includes the click allowance of the plan you picked at signup.",
  },
  {
    q: "Can I cancel anytime?",
    a: "Yes, from the billing portal. Cancellation takes effect at the end of the month you already paid for, and you keep access until then.",
  },
  {
    q: "Do you offer refunds?",
    a: "Founding 25 subscriptions include a 30-day money-back guarantee from the first payment. Otherwise, fees are charged in advance and aren't refundable except where the law requires it or in the cases listed in the [Terms of Service](/terms#payment). The 14-day free trial is there so you can decide first.",
  },
  {
    q: "Are taxes included?",
    a: "Prices are in USD and exclude taxes. Where tax applies, it's added at checkout.",
  },
  {
    q: "How many team members can I add?",
    a: "As many as you need. Team members use the owner's plan and click allowance, with no per-seat price.",
  },
  {
    q: "I need more than 15 million clicks a month.",
    a: `Email [${SUPPORT_EMAIL}](mailto:${SUPPORT_EMAIL}) with your volume and we'll work it out.`,
  },
  {
    q: "How does the Founding 25 offer work?",
    a: "Our first 25 paying teams get 50% off for life with code FOUNDING50 at checkout (Test $14.50/month, Starter $39.50/month, or Pro $74.75/month), plus free 1-on-1 campaign migration and a 30-day money-back guarantee.",
  },
  {
    q: "Is self-hosting free?",
    a: "The source code is public on GitHub under AGPL-3.0. If you self-host, you run upgrades, email delivery, hosting and support yourself; hosted plans start at $29/month so you don't have to manage infrastructure.",
  },
];
