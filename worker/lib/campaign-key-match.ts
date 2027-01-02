/**
 * Pull Capve campaign keys from advertising-platform landing URLs.
 * Matches `/c/<key>` path segments (and optional trailing slash/query).
 */
export function extractCampaignKeysFromText(text: string): string[] {
  const keys = new Set<string>();
  const re = /\/c\/([A-Za-z0-9_-]{4,64})(?=[/?#]|$)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    keys.add(match[1]);
  }
  return [...keys];
}

/** True when landing text contains a Capve campaign link shape (`/c/<key>`). */
export function textPointsAtCapveTracking(text: string): boolean {
  return extractCampaignKeysFromText(text).length > 0;
}

/** Collect likely landing URLs and names from a network campaign JSON blob. */
export function collectNetworkCampaignMeta(body: unknown): {
  urls: string[];
  name: string | null;
} {
  const urls = new Set<string>();
  let name: string | null = null;

  const visit = (value: unknown, depth: number) => {
    if (depth > 6 || value == null) return;
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (/^https?:\/\//i.test(trimmed)) urls.add(trimmed);
      else if (trimmed.includes("/c/")) urls.add(trimmed);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    if (typeof value !== "object") return;
    const record = value as Record<string, unknown>;
    for (const [key, child] of Object.entries(record)) {
      const lower = key.toLowerCase();
      if (
        name == null &&
        (lower === "name" || lower === "title" || lower === "campaign_name") &&
        typeof child === "string" &&
        child.trim()
      ) {
        name = child.trim();
      }
      if (
        /(url|link|landing|target|destination|creative)/i.test(lower) ||
        typeof child === "object"
      ) {
        visit(child, depth + 1);
      }
    }
  };

  visit(body, 0);
  return { urls: [...urls], name };
}

/** Normalize campaign names for loose equality / containment checks. */
export function normalizeCampaignName(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

/**
 * Pick the best Capve campaign by name. Exact normalized match wins; otherwise
 * a unique containment match. Returns null when ambiguous or weak.
 */
export function guessProgramByName(
  externalName: string,
  candidates: Array<{ id: string; name: string }>,
): { id: string; detail: string } | null {
  const needle = normalizeCampaignName(externalName);
  if (!needle || candidates.length === 0) return null;

  const exact = candidates.filter((c) => normalizeCampaignName(c.name) === needle);
  if (exact.length === 1) {
    return { id: exact[0].id, detail: `Name matches "${exact[0].name}"` };
  }
  if (exact.length > 1) return null;

  const contained = candidates.filter((c) => {
    const hay = normalizeCampaignName(c.name);
    return hay.includes(needle) || needle.includes(hay);
  });
  if (contained.length === 1) {
    return { id: contained[0].id, detail: `Name similar to "${contained[0].name}" (guess)` };
  }
  return null;
}
