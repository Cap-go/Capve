/** Cost provider fields the Spending API form renders. Same shape as `publicCostProviders()`. */
export type CostProviderInfo = {
  id: string;
  name: string;
  key_label: string;
  key_help: string;
  docs_url: string;
};

/** Key field label. Copy comes from the provider, not from a per-network branch. */
export function costApiKeyLabel(provider: CostProviderInfo | undefined, hasKey: boolean): string {
  const base = provider?.key_label ?? "API key";
  return hasKey ? `${base} (stored — leave empty to keep)` : base;
}

/** Shown when no key is stored yet. */
export function costApiMissingKey(provider: CostProviderInfo | undefined): string {
  const name = provider?.key_label ?? "API key";
  return `No API key saved. The import does not run until the ${name} is saved.`;
}

export type SpendingApiForm = {
  busy: boolean;
  /** Cost API chosen in the form. Empty string is None. */
  provider: string;
  /** Provider last saved. Null when none is saved. */
  savedProvider: string | null;
  /** Token field. Empty means keep the stored token. */
  apiKey: string;
  hasStoredKey: boolean;
  /** Adcash Client API token typed in the form. Empty means keep the stored token. */
  statusApiKey?: string;
  linkedCampaigns: number;
};

/**
 * Save stays available when a token is already stored or another field changed.
 * An empty token field keeps the stored token; it does not block the save.
 */
export function spendingApiCanSave(form: SpendingApiForm): boolean {
  if (form.busy) return false;
  if (form.provider !== (form.savedProvider ?? "")) return true;
  if (form.apiKey.trim()) return true;
  if (form.statusApiKey?.trim()) return true;
  return form.hasStoredKey;
}

/**
 * Sync reads the stored token. A typed token is saved first, so either one is enough.
 * A source with no campaign link still syncs: that spend is spread onto clicks.
 */
export function spendingApiCanSync(form: SpendingApiForm): boolean {
  if (form.busy) return false;
  const tokenReady = form.hasStoredKey || form.apiKey.trim().length > 0;
  return form.provider !== "" && tokenReady;
}

/** Why Sync cost now is unavailable. Empty when it can run or the form is busy. */
export function spendingApiSyncBlockReason(form: SpendingApiForm): string {
  if (form.busy || spendingApiCanSync(form)) return "";
  if (!form.provider) return "Choose a cost API before syncing.";
  return "Save an API token before syncing. After that, leave the field empty to keep the stored token.";
}
