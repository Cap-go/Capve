/**
 * Account timezone helpers for reports.
 *
 * D1/SQLite has no IANA timezone support, so reports apply a fixed UTC offset at query time:
 * the offset is computed once per request at the start of the report range (or now when the
 * range is open). Ranges that cross a DST change are bucketed with the offset that applied at
 * the range start (days after the switch are off by one hour). Range boundaries given as
 * calendar dates (YYYY-MM-DD) are converted exactly, per boundary.
 */

export const DEFAULT_TIMEZONE = "UTC";

export function isValidTimeZone(value: unknown): value is string {
  if (typeof value !== "string" || !value.trim() || value.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value.trim() });
    return true;
  } catch {
    return false;
  }
}

/** Minutes east of UTC for `timeZone` at instant `atMs` (Europe/Paris in summer = 120). */
export function timeZoneOffsetMinutes(timeZone: string, atMs: number): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(atMs));
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? 0);
  const asUtc = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    get("hour"),
    get("minute"),
    get("second"),
  );
  const flooredAt = Math.floor(atMs / 1000) * 1000;
  return Math.round((asUtc - flooredAt) / 60_000);
}

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** True only when `date` is a real YYYY-MM-DD calendar date (rejects e.g. 2026-00-01, 2026-02-30). */
export function isValidCalendarDate(date: string): boolean {
  const match = DATE_ONLY.exec(date);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const check = new Date(Date.UTC(year, month - 1, day));
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() + 1 === month &&
    check.getUTCDate() === day
  );
}

/** Local YYYY-MM-DD calendar date of `atMs` in `timeZone` (zero-padded 4-digit year; BC < any AD date). */
function localYmd(atMs: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    era: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(atMs));
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  const era = get("era").toUpperCase();
  if (era.includes("BC")) return "0000-00-00";
  return `${get("year").padStart(4, "0")}-${get("month")}-${get("day")}`;
}

/**
 * UTC ms of the first valid instant of calendar day `date` (YYYY-MM-DD) in `timeZone`.
 * On ordinary days this is local 00:00:00.000; on DST spring-forward-at-midnight days
 * (e.g. America/Santiago 2026-09-06) where 00:00 does not exist, it returns the first
 * valid instant of that local calendar day.
 */
export function zonedMidnightMs(date: string, timeZone: string): number | undefined {
  if (!isValidCalendarDate(date)) return undefined;
  const match = DATE_ONLY.exec(date)!;
  const naive = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  const guess = naive - timeZoneOffsetMinutes(timeZone, naive) * 60_000;
  const candidate = naive - timeZoneOffsetMinutes(timeZone, guess) * 60_000;

  // Fast path: ordinary day where candidate is local midnight and 1 ms earlier is the previous day.
  if (localYmd(candidate, timeZone) === date && localYmd(candidate - 1, timeZone) < date) {
    return candidate;
  }

  // DST transition at midnight: binary search at 1-minute resolution for the first instant of `date`.
  let lo = candidate;
  let hi = candidate;
  if (localYmd(candidate, timeZone) < date) {
    hi = candidate + 3 * 3_600_000;
    for (let steps = 0; steps < 8 && localYmd(hi, timeZone) < date; steps += 1) hi += 3 * 3_600_000;
  } else {
    lo = candidate - 3 * 3_600_000;
    for (let steps = 0; steps < 8 && localYmd(lo, timeZone) >= date; steps += 1) lo -= 3 * 3_600_000;
  }
  while (hi - lo > 60_000) {
    const mid = lo + Math.floor((hi - lo) / 120_000) * 60_000;
    if (mid <= lo) break;
    if (localYmd(mid, timeZone) < date) lo = mid;
    else hi = mid;
  }
  return hi;
}

/**
 * Report boundary from a query param: Unix ms stays absolute; YYYY-MM-DD is a calendar day in
 * the account timezone (`from` = start of that day, `to` = end of that day, inclusive).
 */
export function parseRangeBoundary(
  raw: string | undefined,
  timeZone: string,
  edge: "from" | "to",
): number | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  const match = DATE_ONLY.exec(value);
  if (!match) return Number(value);
  if (!isValidCalendarDate(value)) return undefined;
  if (edge === "from") return zonedMidnightMs(value, timeZone);
  const nextDay = new Date(
    Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + 1),
  ).toISOString();
  const nextStart = zonedMidnightMs(nextDay.slice(0, 10), timeZone);
  return nextStart === undefined ? undefined : nextStart - 1;
}
