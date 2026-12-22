import { PLANS } from "../../shared/billing";
import { DOC_PAGES, docHref, type DocPage } from "../lib/docs-nav";
import { PRODUCTION_APP_URL, SUPPORT_EMAIL } from "../lib/constants";
import { COMPETITORS, type Competitor } from "./content/competitors";
import { FEATURES } from "./content/features";
import { ALL_INTEGRATIONS } from "./content/integrations";
import { HOME_FAQS, PLAN_FEATURES, PRICING_FAQS } from "./content/pages";
import { SOLUTIONS } from "./content/solutions";
import type { Faq } from "./content/types";
import { plainText } from "./inline";

/** Head tags for one public page. Drives prerendered HTML, client navigation, sitemap.xml and llms.txt. */
export type PageMeta = {
  path: string;
  title: string;
  description: string;
  section: "Home" | "Product" | "Solutions" | "Compare" | "Migrate" | "Company" | "Legal" | "Docs";
  ogType?: "website" | "article";
  jsonLd?: object[];
  /** Value for <meta name="robots">, e.g. "noindex,follow". Omitted means indexable. */
  robots?: string;
  /** Unlisted pages are prerendered but left out of sitemap.xml and llms.txt. Never link them from nav or footer. */
  unlisted?: boolean;
};

export const DEFAULT_TITLE = "Capve — Affiliate tracking with built-in AI & ad-network control";
export const DEFAULT_DESCRIPTION =
  "Track clicks, FTDs and multi-currency profit in one dashboard with Ask Capve AI, direct ad-network controls and unlimited seats from $29/mo.";

const BRAND_SUFFIX = " | Capve";

export function absoluteUrl(path: string): string {
  return path === "/" ? `${PRODUCTION_APP_URL}/` : `${PRODUCTION_APP_URL}${path}`;
}

const ORG_ID = absoluteUrl("/#organization");
const WEBSITE_ID = absoluteUrl("/#website");
const SOFTWARE_ID = absoluteUrl("/#software");

function faqLd(faqs: Faq[]): object {
  return {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    mainEntity: faqs.map((faq) => ({
      "@type": "Question",
      name: plainText(faq.q),
      acceptedAnswer: { "@type": "Answer", text: plainText(faq.a) },
    })),
  };
}

function breadcrumbLd(items: Array<[name: string, path: string]>): object {
  return {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: items.map(([name, path], index) => ({
      "@type": "ListItem",
      position: index + 1,
      name,
      item: absoluteUrl(path),
    })),
  };
}

function webPageLd(path: string, name: string, description: string, aboutSoftware = true): object {
  const url = absoluteUrl(path);
  return {
    "@context": "https://schema.org",
    "@type": "WebPage",
    "@id": `${url}#webpage`,
    url,
    name,
    description,
    inLanguage: "en",
    isPartOf: { "@id": WEBSITE_ID },
    publisher: { "@id": ORG_ID },
    ...(aboutSoftware ? { about: { "@id": SOFTWARE_ID } } : {}),
  };
}

function collectionPageLd(
  path: string,
  name: string,
  description: string,
  items: Array<{ name: string; description: string; url: string }>,
): object {
  const url = absoluteUrl(path);
  return {
    "@context": "https://schema.org",
    "@type": "CollectionPage",
    "@id": `${url}#webpage`,
    url,
    name,
    description,
    inLanguage: "en",
    isPartOf: { "@id": WEBSITE_ID },
    publisher: { "@id": ORG_ID },
    about: { "@id": SOFTWARE_ID },
    mainEntity: {
      "@type": "ItemList",
      numberOfItems: items.length,
      itemListElement: items.map((item, index) => ({
        "@type": "ListItem",
        position: index + 1,
        name: item.name,
        description: item.description,
        url: item.url,
      })),
    },
  };
}

function howToLd(competitor: Competitor): object {
  const url = absoluteUrl(`/migrate/${competitor.slug}`);
  return {
    "@context": "https://schema.org",
    "@type": "HowTo",
    "@id": `${url}#howto`,
    name: plainText(competitor.migrate.h1),
    description: competitor.migrate.description,
    inLanguage: "en",
    url,
    isPartOf: { "@id": WEBSITE_ID },
    publisher: { "@id": ORG_ID },
    step: competitor.migrate.steps.map((step, index) => ({
      "@type": "HowToStep",
      position: index + 1,
      name: plainText(step.title),
      text: plainText(step.body),
      url: `${url}#step-${index + 1}`,
    })),
  };
}

function techArticleLd(doc: DocPage, title: string, description: string): object {
  const url = absoluteUrl(docHref(doc.slug));
  return {
    "@context": "https://schema.org",
    "@type": "TechArticle",
    "@id": `${url}#article`,
    headline: title,
    description,
    url,
    inLanguage: "en",
    author: { "@id": ORG_ID },
    publisher: { "@id": ORG_ID },
    isPartOf: { "@id": WEBSITE_ID },
    mainEntityOfPage: { "@type": "WebPage", "@id": url },
  };
}

const ORGANIZATION_LD = {
  "@context": "https://schema.org",
  "@type": "Organization",
  "@id": ORG_ID,
  name: "Capve",
  legalName: "CodepushGo, LLC",
  url: absoluteUrl("/"),
  logo: {
    "@type": "ImageObject",
    url: absoluteUrl("/apple-touch-icon.png"),
    width: 180,
    height: 180,
  },
  email: SUPPORT_EMAIL,
  contactPoint: [
    {
      "@type": "ContactPoint",
      contactType: "customer support",
      email: SUPPORT_EMAIL,
      url: absoluteUrl("/docs"),
    },
  ],
  sameAs: ["https://github.com/Cap-go/Capve"],
};

const WEBSITE_LD = {
  "@context": "https://schema.org",
  "@type": "WebSite",
  "@id": WEBSITE_ID,
  name: "Capve",
  alternateName: "Capve Affiliate Tracker",
  url: absoluteUrl("/"),
  inLanguage: "en",
  publisher: { "@id": ORG_ID },
};

const SOFTWARE_LD = {
  "@context": "https://schema.org",
  "@type": "SoftwareApplication",
  "@id": SOFTWARE_ID,
  name: "Capve",
  url: absoluteUrl("/"),
  inLanguage: "en",
  applicationCategory: "BusinessApplication",
  applicationSubCategory: "Casino affiliate campaign tracking",
  operatingSystem: "Web",
  license: "https://www.gnu.org/licenses/agpl-3.0.html",
  description: DEFAULT_DESCRIPTION,
  image: absoluteUrl("/og-image.png"),
  screenshot: absoluteUrl("/og-image.png"),
  softwareHelp: {
    "@type": "WebPage",
    url: absoluteUrl("/docs"),
  },
  publisher: { "@id": ORG_ID },
  featureList: PLAN_FEATURES,
  offers: PLANS.map((plan) => {
    const price = (plan.monthlyCents / 100).toFixed(2);
    return {
      "@type": "Offer",
      name: plan.name,
      description: `${plan.clicks.toLocaleString("en-US")} real clicks per calendar month, all features and unlimited team seats.`,
      price,
      priceCurrency: "USD",
      availability: "https://schema.org/InStock",
      url: absoluteUrl("/pricing"),
      priceSpecification: {
        "@type": "UnitPriceSpecification",
        price,
        priceCurrency: "USD",
        unitText: "MONTH",
        referenceQuantity: {
          "@type": "QuantitativeValue",
          value: 1,
          unitCode: "MON",
        },
      },
    };
  }),
};

function page(meta: PageMeta): PageMeta {
  return { ...meta, title: meta.path === "/" ? meta.title : `${meta.title}${BRAND_SUFFIX}` };
}

export const PAGES: PageMeta[] = [
  page({
    path: "/",
    section: "Home",
    title: DEFAULT_TITLE,
    description: DEFAULT_DESCRIPTION,
    jsonLd: [
      ORGANIZATION_LD,
      WEBSITE_LD,
      SOFTWARE_LD,
      webPageLd("/", DEFAULT_TITLE, DEFAULT_DESCRIPTION),
      faqLd(HOME_FAQS),
    ],
  }),
  page({
    path: "/pricing",
    section: "Home",
    title: "Pricing: from $29/month for 250K clicks",
    description:
      "Test $29/mo (250K clicks), Starter $79/mo (3M), Pro $149.50/mo (15M). Every feature, unlimited seats, zero overage fees and a 14-day free trial.",
    jsonLd: [
      SOFTWARE_LD,
      webPageLd(
        "/pricing",
        "Pricing: from $29/month for 250K clicks | Capve",
        "Test $29/mo (250K clicks), Starter $79/mo (3M), Pro $149.50/mo (15M). Every feature, unlimited seats, zero overage fees and a 14-day free trial.",
      ),
      faqLd(PRICING_FAQS),
      breadcrumbLd([["Home", "/"], ["Pricing", "/pricing"]]),
    ],
  }),
  page({
    path: "/features",
    section: "Product",
    title: "Affiliate tracking features & MCP",
    description:
      "Track casino offers with registration and FTD postbacks, lander rotation, bot filtering, cost and revenue reports, zone blacklist rules and an MCP server.",
    jsonLd: [
      collectionPageLd(
        "/features",
        "Affiliate tracking features & MCP | Capve",
        "Track casino offers with registration and FTD postbacks, lander rotation, bot filtering, cost and revenue reports, zone blacklist rules and an MCP server.",
        FEATURES.map((feature) => ({
          name: feature.name,
          description: feature.summary,
          url: absoluteUrl(`/features/${feature.slug}`),
        })),
      ),
      breadcrumbLd([["Home", "/"], ["Product", "/features"]]),
    ],
  }),
  page({
    path: "/integrations",
    section: "Product",
    title: "Integrations: Ad networks, platforms & AI",
    description:
      "Direct API control for PropellerAds, Adcash, RichAds and TrafficStars, presets for 7 affiliate platforms, and 11 AI assistants via MCP.",
    jsonLd: [
      collectionPageLd(
        "/integrations",
        "Integrations: Ad networks, platforms & AI | Capve",
        "Direct API control for PropellerAds, Adcash, RichAds and TrafficStars, presets for 7 affiliate platforms, and 11 AI assistants via MCP.",
        ALL_INTEGRATIONS.map((item) => ({
          name: item.subtitle ? `${item.name} (${item.subtitle})` : item.name,
          description: item.description,
          url: absoluteUrl(`/integrations#${item.category}`),
        })),
      ),
      breadcrumbLd([["Home", "/"], ["Integrations", "/integrations"]]),
    ],
  }),
  ...FEATURES.map((feature) =>
    page({
      path: `/features/${feature.slug}`,
      section: "Product",
      title: feature.title,
      description: feature.description,
      jsonLd: [
        webPageLd(`/features/${feature.slug}`, `${feature.title}${BRAND_SUFFIX}`, feature.description),
        faqLd(feature.faqs),
        breadcrumbLd([["Home", "/"], ["Product", "/features"], [feature.name, `/features/${feature.slug}`]]),
      ],
    }),
  ),
  page({
    path: "/solutions",
    section: "Solutions",
    title: "Affiliate tracking workflows & solutions",
    description:
      "How casino affiliates use Capve for paid traffic, registration and FTD attribution, offer testing, shared reporting and API automation.",
    jsonLd: [
      collectionPageLd(
        "/solutions",
        "Affiliate tracking workflows & solutions | Capve",
        "How casino affiliates use Capve for paid traffic, registration and FTD attribution, offer testing, shared reporting and API automation.",
        SOLUTIONS.map((solution) => ({
          name: solution.name,
          description: solution.summary,
          url: absoluteUrl(`/solutions/${solution.slug}`),
        })),
      ),
      breadcrumbLd([["Home", "/"], ["Solutions", "/solutions"]]),
    ],
  }),
  ...SOLUTIONS.map((solution) =>
    page({
      path: `/solutions/${solution.slug}`,
      section: "Solutions",
      title: solution.title,
      description: solution.description,
      jsonLd: [
        webPageLd(`/solutions/${solution.slug}`, `${solution.title}${BRAND_SUFFIX}`, solution.description),
        faqLd(solution.faqs),
        breadcrumbLd([["Home", "/"], ["Solutions", "/solutions"], [solution.name, `/solutions/${solution.slug}`]]),
      ],
    }),
  ),
  page({
    path: "/compare",
    section: "Compare",
    title: "Compare Capve vs Binom, Voluum & more",
    description:
      "Compare trackers for your casino affiliate workflow on price, hosting, source code, AI access and trial terms, using published vendor information.",
    jsonLd: [
      collectionPageLd(
        "/compare",
        "Compare Capve vs Binom, Voluum & more | Capve",
        "Compare trackers for your casino affiliate workflow on price, hosting, source code, AI access and trial terms, using published vendor information.",
        COMPETITORS.map((competitor) => ({
          name: `Capve vs ${competitor.name}`,
          description: competitor.description,
          url: absoluteUrl(`/compare/${competitor.slug}`),
        })),
      ),
      breadcrumbLd([["Home", "/"], ["Compare", "/compare"]]),
    ],
  }),
  ...COMPETITORS.map((competitor) =>
    page({
      path: `/compare/${competitor.slug}`,
      section: "Compare",
      title: competitor.title,
      description: competitor.description,
      jsonLd: [
        webPageLd(`/compare/${competitor.slug}`, `${competitor.title}${BRAND_SUFFIX}`, competitor.description),
        faqLd(competitor.faqs),
        breadcrumbLd([["Home", "/"], ["Compare", "/compare"], [`Capve vs ${competitor.name}`, `/compare/${competitor.slug}`]]),
      ],
    }),
  ),
  page({
    path: "/migrate",
    section: "Migrate",
    title: "Move your casino affiliate tracking to Capve",
    description:
      "Move casino campaigns from Binom, Voluum, RedTrack, Keitaro and other trackers to Capve. Map source tokens and event postbacks, then compare a parallel run.",
    jsonLd: [
      collectionPageLd(
        "/migrate",
        "Move your casino affiliate tracking to Capve | Capve",
        "Move casino campaigns from Binom, Voluum, RedTrack, Keitaro and other trackers to Capve. Map source tokens and event postbacks, then compare a parallel run.",
        COMPETITORS.map((competitor) => ({
          name: `Migrate from ${competitor.name}`,
          description: competitor.migrate.description,
          url: absoluteUrl(`/migrate/${competitor.slug}`),
        })),
      ),
      breadcrumbLd([["Home", "/"], ["Migration guides", "/migrate"]]),
    ],
  }),
  ...COMPETITORS.map((competitor) =>
    page({
      path: `/migrate/${competitor.slug}`,
      section: "Migrate",
      ogType: "article",
      title: competitor.migrate.title,
      description: competitor.migrate.description,
      jsonLd: [
        howToLd(competitor),
        faqLd(competitor.migrate.faqs),
        breadcrumbLd([["Home", "/"], ["Migration guides", "/migrate"], [competitor.name, `/migrate/${competitor.slug}`]]),
      ],
    }),
  ),
  page({
    path: "/security",
    section: "Company",
    title: "Security",
    description:
      "How Capve protects tracking data: hashed passwords and tokens, per-request role checks, signed sessions, no open redirects, postback keys and audit logs.",
    jsonLd: [
      webPageLd(
        "/security",
        "Security | Capve",
        "How Capve protects tracking data: hashed passwords and tokens, per-request role checks, signed sessions, no open redirects, postback keys and audit logs.",
        false,
      ),
      breadcrumbLd([["Home", "/"], ["Security", "/security"]]),
    ],
  }),
  page({
    path: "/terms",
    section: "Legal",
    title: "Terms of Service",
    description: "Terms of Service for the hosted Capve campaign and affiliate tracking service at capve.app.",
    jsonLd: [
      webPageLd(
        "/terms",
        "Terms of Service | Capve",
        "Terms of Service for the hosted Capve campaign and affiliate tracking service at capve.app.",
        false,
      ),
      breadcrumbLd([["Home", "/"], ["Terms of Service", "/terms"]]),
    ],
  }),
  page({
    path: "/privacy",
    section: "Legal",
    title: "Privacy Policy",
    description: "How Capve handles account data and the tracking data it processes for customers.",
    jsonLd: [
      webPageLd(
        "/privacy",
        "Privacy Policy | Capve",
        "How Capve handles account data and the tracking data it processes for customers.",
        false,
      ),
      breadcrumbLd([["Home", "/"], ["Privacy Policy", "/privacy"]]),
    ],
  }),
  page({
    path: "/imprint",
    section: "Legal",
    title: "Imprint",
    description: "Operator and contact details for the hosted Capve service at capve.app.",
    jsonLd: [
      webPageLd(
        "/imprint",
        "Imprint | Capve",
        "Operator and contact details for the hosted Capve service at capve.app.",
        false,
      ),
      breadcrumbLd([["Home", "/"], ["Imprint", "/imprint"]]),
    ],
  }),
  page({
    path: "/featured",
    section: "Company",
    title: "Capve on the web",
    description: "Directories and launch sites that list Capve, the affiliate tracker with built-in AI and ad-network control.",
    robots: "noindex,follow",
    unlisted: true,
  }),
  ...DOC_PAGES.map((doc) => {
    const title = `${doc.title} · Capve Docs`;
    const description = `${doc.description}. Capve documentation for casino affiliate campaign tracking.`;
    return {
      path: docHref(doc.slug),
      section: "Docs" as const,
      ogType: "article" as const,
      title,
      description,
      jsonLd: [
        techArticleLd(doc, title, description),
        breadcrumbLd(
          doc.slug.startsWith("mcp/")
            ? [["Home", "/"], ["Docs", "/docs"], ["AI & MCP", "/docs/mcp"], [doc.title, docHref(doc.slug)]]
            : doc.slug
              ? [["Home", "/"], ["Docs", "/docs"], [doc.title, docHref(doc.slug)]]
              : [["Home", "/"], ["Docs", "/docs"]],
        ),
      ],
    };
  }),
];

/** Pages that belong in sitemap.xml and llms.txt. */
export const LISTED_PAGES: PageMeta[] = PAGES.filter((meta) => !meta.unlisted);

const BY_PATH = new Map(PAGES.map((meta) => [meta.path, meta]));

export function getPageMeta(pathname: string): PageMeta | undefined {
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  return BY_PATH.get(path);
}
