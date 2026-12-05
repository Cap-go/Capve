import { ADCASH_STATS_URL, ADCASH_TOKEN_URL } from "../worker/cron/cost-providers";

/** Two-step Adcash Reporting API v2 mock: token exchange, then paged report rows. */
export function mockAdcashFetch(rows: unknown[]) {
  return async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    if (url.origin + url.pathname === ADCASH_TOKEN_URL) {
      return Response.json({
        data: { access_token: "access-token", token_type: "Bearer", expires_in: 900 },
      });
    }
    if (url.origin + url.pathname !== ADCASH_STATS_URL) {
      return Response.json({ error: { message: "unexpected host", code: 0 } }, { status: 404 });
    }
    const headers = new Headers(init?.headers);
    if (headers.get("authorization") !== "Bearer access-token") {
      return Response.json({ message: "The access token is invalid or has expired" }, { status: 401 });
    }
    const offset = Number(url.searchParams.get("offset") ?? 0);
    const limit = Number(url.searchParams.get("limit") ?? rows.length);
    const page = rows.slice(offset, offset + limit);
    return Response.json({
      data: { rows: page },
      meta: {
        currency: "EUR",
        timezone: "Europe/Paris",
        pagination: { limit, offset, total: rows.length },
      },
    });
  };
}
