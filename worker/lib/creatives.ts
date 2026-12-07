/** Query param on `/c/{key}` that selects a campaign creative. */
export const CREATIVE_PARAM = "cr";

const MAX_PARAM = 64;

export type CreativeStatus = "active" | "off" | "archived";

export type CreativeHit = {
  id: string;
  program_id: string;
  destination_url: string;
  status: string;
};

/**
 * The creative id that arrived on the click. Empty and control characters are dropped.
 * The value is kept even when it does not match a creative, so the click still records it.
 */
export function readCreativeParam(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const value = raw.trim().replace(/[\u0000-\u001f\u007f]/g, "");
  if (!value) return null;
  return value.slice(0, MAX_PARAM);
}

/** Append `cr=<id>` without re-encoding the network macros already in the link. */
export function withCreativeParam(trackingUrl: string, creativeId: string): string {
  const join = trackingUrl.includes("?") ? "&" : "?";
  return `${trackingUrl}${join}${CREATIVE_PARAM}=${encodeURIComponent(creativeId)}`;
}

export type CreativeRoute =
  | { kind: "creative"; url: string }
  | { kind: "campaign" }
  | { kind: "fallback"; url: string }
  | { kind: "paths" };

/**
 * Where a `/c` click with `cr` should go.
 * An active creative on this campaign wins. Otherwise the campaign destination,
 * then the first active creative, then the existing path rotation.
 */
export function routeCreativeClick(input: {
  programId: string;
  hit: CreativeHit | null;
  hasCampaignDestination: boolean;
  fallbackUrl: string | null;
}): CreativeRoute {
  const own = input.hit && input.hit.program_id === input.programId ? input.hit : null;
  if (own?.status === "active" && own.destination_url) {
    return { kind: "creative", url: own.destination_url };
  }
  if (input.hasCampaignDestination) return { kind: "campaign" };
  if (input.fallbackUrl) return { kind: "fallback", url: input.fallbackUrl };
  return { kind: "paths" };
}
