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
