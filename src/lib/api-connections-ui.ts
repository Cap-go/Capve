/** Confirm copy before deleting a stored advertising-platform credential. */
export function credentialRemovePrompt(
  field: "api_key" | "status_api_key",
  sourceName: string,
  apiProvider: string | null,
): { what: string; detail: string } {
  if (field === "status_api_key") {
    return {
      what: `Client API token for ${sourceName}`,
      detail:
        "Campaign status sync will stop for this source until a new Client API token is saved.",
    };
  }
  return {
    what: `API token for ${sourceName}`,
    detail:
      apiProvider === "propellerads"
        ? "Spend import and campaign status sync will stop for this source until a new API token is saved."
        : "Spend import will stop for this source until a new API token is saved.",
  };
}

/** Hide the postback key= value in UI while Copy still uses the full URL. */
export function maskPostbackKey(url: string): string {
  return url.replace(/([?&]key=)[^&]*/gi, "$1••••••");
}
