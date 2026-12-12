/**
 * Third-party directory badges shown on /featured (hidden page: noindex,follow, not in nav, footer or sitemap).
 *
 * To add a badge, paste the directory's snippet values as one entry. Keep `href` exactly as the directory
 * gives it: the page renders a plain followable link so the directory can verify the backlink.
 */
export type DirectoryBadge = {
  /** Directory name, used as the visible label under the badge. */
  name: string;
  /** Listing URL the badge links to. */
  href: string;
  /** Badge image URL from the directory snippet. */
  imgSrc: string;
  /** Alt text from the directory snippet, or "Capve on <name>". */
  alt: string;
  /** Optional intrinsic size from the snippet, to avoid layout shift. */
  width?: number;
  height?: number;
};

export const DIRECTORY_BADGES: DirectoryBadge[] = [
  {
    name: "Toolpilot",
    href: "https://www.toolpilot.ai",
    imgSrc: "https://www.toolpilot.ai/cdn/shop/files/f-w_690x151_crop_center.png",
    alt: "Featured on Toolpilot",
    width: 230,
    height: 50,
  },
  {
    name: "LLM Relevance",
    href: "https://www.llmrelevance.com",
    imgSrc: "https://www.llmrelevance.com/badges/llm-relevance-horizontal-light.svg",
    alt: "LLM Relevance",
    width: 154,
    height: 44,
  },
];
