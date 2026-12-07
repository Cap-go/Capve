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

/**
 * Destination of an active creative on this campaign.
 * Off, archived, unknown, or another campaign's creative returns null:
 * the click then follows paths, rules, the safe page and the campaign destination.
 */
export function activeCreativeDestination(programId: string, hit: CreativeHit | null): string | null {
  if (!hit || hit.program_id !== programId || hit.status !== "active" || !hit.destination_url) return null;
  return hit.destination_url;
}
