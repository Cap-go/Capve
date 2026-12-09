import { HTTPException } from "hono/http-exception";
import { getAccountTimezone } from "../db/settings";
import { parseReportFilters, type ReportFilters } from "./metrics";
import { isValidCalendarDate, parseRangeBoundary, timeZoneOffsetMinutes } from "./timezone";

export type ZonedReportFilters = ReportFilters & {
  /** Account timezone (IANA). */
  timezone: string;
  /** UTC offset (minutes) at the range start, used for date buckets. */
  tz_offset_minutes: number;
  /** Explicit YYYY-MM-DD calendar date when the caller supplied a date-only `from` param. */
  from_date?: string;
  /** Explicit YYYY-MM-DD calendar date when the caller supplied a date-only `to` param. */
  to_date?: string;
};

/**
 * Report filters from query params, in the account timezone. `from`/`to` accept Unix ms or
 * YYYY-MM-DD (a calendar day in the account timezone).
 */
export async function zonedReportFilters(
  db: D1Database,
  accountId: string,
  query: (name: string) => string | undefined,
  options: { onlyRange?: boolean } = {},
): Promise<ZonedReportFilters> {
  const timezone = await getAccountTimezone(db, accountId);
  const base = options.onlyRange
    ? {}
    : parseReportFilters({
        group_id: query("group_id"),
        traffic_source_id: query("traffic_source_id"),
        status: query("status"),
      });
  const rawFrom = query("from")?.trim();
  const rawTo = query("to")?.trim();
  const from = parseRangeBoundary(rawFrom, timezone, "from");
  const to = parseRangeBoundary(rawTo, timezone, "to");
  if (
    (rawFrom && (from === undefined || !Number.isFinite(from))) ||
    (rawTo && (to === undefined || !Number.isFinite(to)))
  ) {
    throw new HTTPException(400, {
      res: Response.json({ error: "Invalid from/to date boundary" }, { status: 400 }),
    });
  }
  const anchor = from != null && Number.isFinite(from) ? from : Date.now();
  return {
    ...base,
    from,
    to,
    from_date: rawFrom && isValidCalendarDate(rawFrom) ? rawFrom : undefined,
    to_date: rawTo && isValidCalendarDate(rawTo) ? rawTo : undefined,
    timezone,
    tz_offset_minutes: timeZoneOffsetMinutes(timezone, anchor),
  };
}
