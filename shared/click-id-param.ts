/** Query-param name brands use for Capve's click id (e.g. payload, afp, aff_click_id). */
export const CLICK_ID_PARAM_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;

/**
 * Capve and common traffic-source click-id placeholders in a destination URL.
 * When any of these are present, Capve substitutes the click id in place and must
 * not also append a brand/auto-detected query parameter.
 */
const CLICK_ID_PLACEHOLDER_RE =
  /\{click_?id\}|%7[Bb]click_?id%7[Dd]|\[click[_]?id\]|%5[Bb]click[_]?id%5[Dd]|\$\{SUBID\}|%24%7[Bb]SUBID%7[Dd]/i;

/**
 * MyAffiliates tracking links: `https://record.<host>/_<token>/<n>/` expect `payload`.
 * Path shape is unambiguous; host alone is not (many products use "record").
 */
const MYAFFILIATES_RECORD_RE = /^https?:\/\/record\.[^/?#]+\/_[^/?#]+\/\d+\/?(?:[?#]|$)/i;

/** Trim and validate; empty → null. Invalid strings return null (callers that must reject use parseClickIdParam). */
export function normalizeClickIdParam(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!CLICK_ID_PARAM_PATTERN.test(trimmed)) return null;
  return trimmed;
}

/**
 * API body helper. `undefined` = field omitted; `null`/"" = clear; invalid → error string.
 */
export function parseClickIdParam(
  raw: unknown,
): { ok: true; value: string | null | undefined } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (raw === null) return { ok: true, value: null };
  if (typeof raw !== "string") {
    return { ok: false, error: "Click-ID parameter must be a string" };
  }
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: null };
  if (!CLICK_ID_PARAM_PATTERN.test(trimmed)) {
    return {
      ok: false,
      error: "Click-ID parameter must be 1–64 letters, numbers, dots, underscores, or hyphens",
    };
  }
  return { ok: true, value: trimmed };
}

/** True when the saved URL already carries a Capve (or source) click-id macro. */
export function urlHasClickIdPlaceholder(url: string): boolean {
  return CLICK_ID_PLACEHOLDER_RE.test(url);
}

/**
 * Well-known affiliate platform URL → query param Capve should append.
 * Only unambiguous patterns; prefer an explicit brand `click_id_param` when set.
 */
export function detectAffiliateClickIdParam(url: string): string | null {
  const trimmed = url.trim();
  if (!trimmed) return null;
  if (MYAFFILIATES_RECORD_RE.test(trimmed)) return "payload";
  return null;
}

/**
 * Param to append on redirect when the URL has no click-id placeholder.
 * Brand setting wins; otherwise auto-detect. Null = append only velo_ref / click_id.
 */
export function resolveExtraClickIdParam(
  rawDestination: string,
  brandClickIdParam?: string | null,
): string | null {
  if (urlHasClickIdPlaceholder(rawDestination)) return null;
  return normalizeClickIdParam(brandClickIdParam) ?? detectAffiliateClickIdParam(rawDestination);
}

export type ClickIdTrackingHint =
  | { kind: "placeholder" }
  | { kind: "brand"; param: string }
  | { kind: "auto"; param: string }
  | { kind: "missing" };

/**
 * UI status for a typed/saved destination or creative URL.
 * Returns null when the field is empty or not an http(s) URL.
 */
export function clickIdTrackingHint(
  url: string,
  brandClickIdParam?: string | null,
): ClickIdTrackingHint | null {
  const trimmed = url.trim();
  if (!trimmed) return null;
  if (!/^https?:\/\//i.test(trimmed)) return null;
  if (urlHasClickIdPlaceholder(trimmed)) return { kind: "placeholder" };
  const brand = normalizeClickIdParam(brandClickIdParam);
  if (brand) return { kind: "brand", param: brand };
  const auto = detectAffiliateClickIdParam(trimmed);
  if (auto) return { kind: "auto", param: auto };
  return { kind: "missing" };
}

/** Suggest a brand click-id param from a URL the user is looking at (e.g. creative paste). */
export function suggestClickIdParamFromUrl(url: string): string | null {
  return detectAffiliateClickIdParam(url);
}
