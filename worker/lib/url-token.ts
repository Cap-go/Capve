/** Last path segment of an offer or destination URL, used to match a campaign to an offer. */

const TOKEN = /^[a-z0-9]{4,64}$/;

/**
 * Identity of an offer URL: the last path segment, lowercased, when it is 4–64
 * letters or digits. Query strings, fragments and a trailing slash are ignored.
 * Host-only URLs and segments that contain other characters do not match.
 */
export function urlToken(url: string | null | undefined): string | null {
  if (!url?.trim()) return null;
  let pathname: string;
  try {
    pathname = new URL(url.trim()).pathname;
  } catch {
    return null;
  }
  const segment = pathname.replace(/\/+$/, "").split("/").filter(Boolean).pop()?.toLowerCase() ?? "";
  return TOKEN.test(segment) ? segment : null;
}
