/** Capve delivery state. The sync never archives or deletes a campaign. */
export type DeliveryStatus = "active" | "paused";

/**
 * Adcash Client API `data.status` (GET /client-api/v1/campaigns/{id}).
 * Documented values are RUNNING, PAUSED and ENDED (ENDED is archived on Adcash).
 * Unknown values return null so the Capve campaign is left unchanged.
 */
const ADCASH_ACTIVE = new Set(["running", "active", "live"]);
const ADCASH_PAUSED = new Set([
  "paused",
  "stopped",
  "ended",
  "archived",
  "rejected",
  "finished",
  "completed",
  "draft",
  "pending",
  "moderation",
  "suspended",
  "invalid",
  "disabled",
  "hold",
]);

export function mapAdcashCampaignStatus(raw: unknown): DeliveryStatus | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (!value) return null;
  if (ADCASH_ACTIVE.has(value)) return "active";
  if (ADCASH_PAUSED.has(value)) return "paused";
  return null;
}

/**
 * PropellerAds CampaignStatus on GET /v5/adv/campaigns/{id}:
 * 1 draft, 2 moderation, 3 rejected, 6 working, 7 paused, 8 stopped.
 * `is_archived` 1 is not delivering. Any other code is unknown.
 */
const PROPELLER_ACTIVE = new Set([6]);
const PROPELLER_PAUSED = new Set([1, 2, 3, 7, 8]);
const PROPELLER_NAMES: Record<string, DeliveryStatus> = {
  working: "active",
  active: "active",
  draft: "paused",
  moderation: "paused",
  rejected: "paused",
  paused: "paused",
  stopped: "paused",
  archived: "paused",
  finished: "paused",
  completed: "paused",
};

function archivedFlag(value: unknown): boolean {
  return value === 1 || value === true || value === "1";
}

export function mapPropellerCampaignStatus(status: unknown, isArchived?: unknown): DeliveryStatus | null {
  if (archivedFlag(isArchived)) return "paused";
  if (typeof status === "number" && Number.isInteger(status)) {
    if (PROPELLER_ACTIVE.has(status)) return "active";
    if (PROPELLER_PAUSED.has(status)) return "paused";
    return null;
  }
  if (typeof status === "string") {
    const trimmed = status.trim().toLowerCase();
    if (/^\d+$/.test(trimmed)) return mapPropellerCampaignStatus(Number(trimmed), isArchived);
    return PROPELLER_NAMES[trimmed] ?? null;
  }
  return null;
}
