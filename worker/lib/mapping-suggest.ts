import {
  collectNetworkCampaignMeta,
  extractCampaignKeysFromText,
  guessProgramByName,
  textPointsAtCapveTracking,
} from "./campaign-key-match";
import type { MappingMatchKind } from "../db/mapping-suggestions";
import { ADCASH_CLIENT_API, ADCASH_CLIENT_TOKEN_URL } from "../cron/status-sync";
import type { FetchFn } from "../cron/cost-providers";

export type SuggestCandidate = {
  id: string;
  name: string;
  campaign_key: string | null;
};

export type SuggestResult = {
  suggestedProgramId: string | null;
  matchKind: MappingMatchKind;
  matchDetail: string | null;
  externalName: string | null;
};

/** True when this suggestion should raise a sync / dashboard warning. */
export function suggestionNeedsAttention(kind: MappingMatchKind): boolean {
  return kind !== "external";
}

/**
 * Match an external campaign to a Capve campaign.
 * - Readable landing URLs with `/c/<key>` → Capve-bound (landing_url / unmatched).
 * - Readable landing URLs without `/c/` → external (no warning).
 * - Unreadable / missing landing URLs → unread, with optional name_guess.
 */
export function suggestProgramForExternalCampaign(
  meta: { urls: string[]; name: string | null } | null,
  candidates: SuggestCandidate[],
): SuggestResult {
  if (!meta) {
    return {
      suggestedProgramId: null,
      matchKind: "unread",
      matchDetail:
        "Couldn't read this campaign's landing URL from the advertising platform, so Capve can't tell which campaign it belongs to. Link it manually below if it's yours.",
      externalName: null,
    };
  }

  const byKey = new Map<string, SuggestCandidate>();
  for (const candidate of candidates) {
    if (candidate.campaign_key) byKey.set(candidate.campaign_key, candidate);
  }

  const pointsAtCapve =
    meta.urls.some((url) => textPointsAtCapveTracking(url)) ||
    (meta.name ? textPointsAtCapveTracking(meta.name) : false);

  if (meta.urls.length > 0 && !pointsAtCapve) {
    return {
      suggestedProgramId: null,
      matchKind: "external",
      matchDetail: "Creatives do not point at Capve tracking links",
      externalName: meta.name,
    };
  }

  if (meta.urls.length === 0 && !pointsAtCapve) {
    if (meta.name) {
      const guess = guessProgramByName(
        meta.name,
        candidates.map((c) => ({ id: c.id, name: c.name })),
      );
      if (guess) {
        return {
          suggestedProgramId: guess.id,
          matchKind: "name_guess",
          matchDetail: `${guess.detail}. Landing URLs were not returned.`,
          externalName: meta.name,
        };
      }
    }
    return {
      suggestedProgramId: null,
      matchKind: "unread",
      matchDetail:
        "Couldn't read this campaign's landing URL from the advertising platform, so Capve can't tell which campaign it belongs to. Link it manually below if it's yours.",
      // Keep a real network name when present; never invent a placeholder.
      externalName: meta.name,
    };
  }

  const matchedKeys = new Set<string>();
  for (const url of meta.urls) {
    for (const key of extractCampaignKeysFromText(url)) {
      if (byKey.has(key)) matchedKeys.add(key);
    }
  }
  if (meta.name) {
    for (const key of extractCampaignKeysFromText(meta.name)) {
      if (byKey.has(key)) matchedKeys.add(key);
    }
  }

  if (matchedKeys.size === 1) {
    const key = [...matchedKeys][0];
    const program = byKey.get(key)!;
    return {
      suggestedProgramId: program.id,
      matchKind: "landing_url",
      matchDetail: `Landing URL contains /c/${key}`,
      externalName: meta.name,
    };
  }
  if (matchedKeys.size > 1) {
    return {
      suggestedProgramId: null,
      matchKind: "unmatched",
      matchDetail: `Landing URLs matched multiple Capve campaigns (${[...matchedKeys].join(", ")})`,
      externalName: meta.name,
    };
  }

  const foundKeys = [
    ...new Set([
      ...meta.urls.flatMap((url) => extractCampaignKeysFromText(url)),
      ...(meta.name ? extractCampaignKeysFromText(meta.name) : []),
    ]),
  ];
  return {
    suggestedProgramId: null,
    matchKind: "unmatched",
    matchDetail: foundKeys.length
      ? `Landing URL contains /c/${foundKeys[0]} but no Capve campaign uses that key`
      : "Landing URLs point at Capve but could not be matched",
    externalName: meta.name,
  };
}

type JsonResult = { ok: true; body: unknown } | { ok: false };

async function readJson(fetchFn: FetchFn, url: string, init: RequestInit): Promise<JsonResult> {
  let response: Response;
  try {
    response = await fetchFn(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(15_000) });
  } catch {
    return { ok: false };
  }
  if (!response.ok || (response.status >= 300 && response.status < 400)) {
    await response.body?.cancel().catch(() => {});
    return { ok: false };
  }
  try {
    return { ok: true, body: await response.json() };
  } catch {
    return { ok: false };
  }
}

function campaignRecord(body: unknown): Record<string, unknown> | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const record = body as Record<string, unknown>;
  const data = record.data;
  if (data && typeof data === "object" && !Array.isArray(data)) return data as Record<string, unknown>;
  return record;
}

/**
 * Fetch campaign metadata used for link suggestions. Adcash needs the Client API
 * token; PropellerAds reuses the Spending API token.
 */
export async function fetchExternalCampaignMeta(
  provider: string,
  externalCampaignId: string,
  secret: string,
  fetchFn: FetchFn,
  accessTokenCache?: Map<string, string | null>,
  cacheKey?: string,
): Promise<{ urls: string[]; name: string | null } | null> {
  if (!/^\d{1,15}$/.test(externalCampaignId.trim())) return null;
  const id = externalCampaignId.trim();

  if (provider === "adcash") {
    let access = cacheKey && accessTokenCache ? accessTokenCache.get(cacheKey) : undefined;
    if (access === undefined) {
      const exchanged = await readJson(fetchFn, ADCASH_CLIENT_TOKEN_URL, {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({ api_token: secret }),
      });
      const token = exchanged.ok ? campaignRecord(exchanged.body)?.access_token : null;
      access = typeof token === "string" && token.trim() ? token : null;
      if (cacheKey && accessTokenCache) accessTokenCache.set(cacheKey, access);
    }
    if (!access) return null;
    const loaded = await readJson(fetchFn, `${ADCASH_CLIENT_API}/campaigns/${id}`, {
      method: "GET",
      headers: { Accept: "application/json", Authorization: `Bearer ${access}` },
    });
    if (!loaded.ok) return null;
    return collectNetworkCampaignMeta(loaded.body);
  }

  if (provider === "propellerads") {
    const loaded = await readJson(fetchFn, `https://ssp-api.propellerads.com/v5/adv/campaigns/${id}`, {
      method: "GET",
      headers: { Accept: "application/json", Authorization: `Bearer ${secret}` },
    });
    if (!loaded.ok) return null;
    return collectNetworkCampaignMeta(loaded.body);
  }

  return null;
}
