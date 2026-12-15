import { ecbRate, type EurUsdRate } from "../../shared/spend-fx";

const PAIR = "EURUSD";
const FRANKFURTER = "https://api.frankfurter.app";
const LOOKBACK_DAYS = 10;
/**
 * A weekday synced before the ECB rate exists (~16:00 CET) is stored with the
 * previous business day's rate. Keep refetching that row only while the stats
 * day is still this recent. Older weekdays are holidays whose fallback is final.
 */
const PROVISIONAL_WEEKDAY_DAYS = 3;
/** Recheck a provisional weekday rate at most once per hour instead of on every dashboard reload. */
const PROVISIONAL_RECHECK_MS = 60 * 60 * 1000;

type CachedEurUsdRate = EurUsdRate & { fetchedAt: number };

type FetchLike = (input: RequestInfo, init?: RequestInit) => Promise<Response>;

export function previousIsoDay(iso: string): string {
  const ms = Date.parse(`${iso}T00:00:00Z`);
  return new Date(ms - 86_400_000).toISOString().slice(0, 10);
}

function isIsoDay(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value);
}

function isoDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function isWeekday(iso: string): boolean {
  const day = new Date(`${iso}T00:00:00Z`).getUTCDay();
  return day >= 1 && day <= 5;
}

function dayDistance(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/**
 * True when this cached row is a weekday still waiting for its own ECB rate.
 * Weekend and holiday fallbacks (and any weekday older than the window) stay cached.
 */
function provisionalWeekday(rateDate: string, sourceDate: string, now: number): boolean {
  if (!(sourceDate < rateDate) || !isWeekday(rateDate)) return false;
  const age = dayDistance(rateDate, isoDay(now));
  return age >= 0 && age <= PROVISIONAL_WEEKDAY_DAYS;
}

function parseSingle(body: unknown, requested: string): EurUsdRate | null {
  if (!body || typeof body !== "object") return null;
  const record = body as { date?: unknown; rates?: { USD?: unknown } };
  const rate = record.rates?.USD;
  const sourceDate = record.date;
  if (typeof rate !== "number" || !(rate > 0) || typeof sourceDate !== "string" || !isIsoDay(sourceDate)) return null;
  if (sourceDate > requested) return null;
  const snapped = ecbRate(rate);
  if (!(snapped > 0)) return null;
  return { rate: snapped, sourceDate };
}

function parseRange(body: unknown): Map<string, number> {
  const out = new Map<string, number>();
  if (!body || typeof body !== "object") return out;
  const rates = (body as { rates?: unknown }).rates;
  if (!rates || typeof rates !== "object" || Array.isArray(rates)) return out;
  for (const [date, value] of Object.entries(rates)) {
    const usd = (value as { USD?: unknown })?.USD;
    if (isIsoDay(date) && typeof usd === "number" && usd > 0) {
      const snapped = ecbRate(usd);
      if (snapped > 0) out.set(date, snapped);
    }
  }
  return out;
}

function rateOnOrBefore(series: Map<string, number>, date: string): EurUsdRate | null {
  let sourceDate = "";
  for (const day of series.keys()) {
    if (day <= date && day > sourceDate) sourceDate = day;
  }
  if (!sourceDate) return null;
  const rate = series.get(sourceDate);
  return rate ? { rate, sourceDate } : null;
}

async function readCached(db: D1Database, dates: string[]): Promise<Map<string, CachedEurUsdRate>> {
  const out = new Map<string, CachedEurUsdRate>();
  for (let offset = 0; offset < dates.length; offset += 80) {
    const chunk = dates.slice(offset, offset + 80);
    const { results } = await db
      .prepare(
        `SELECT rate_date, rate, source_date, fetched_at FROM fx_rates
         WHERE pair = ? AND rate_date IN (${chunk.map(() => "?").join(",")})`,
      )
      .bind(PAIR, ...chunk)
      .all<{ rate_date: string; rate: number; source_date: string; fetched_at: number | null }>();
    for (const row of results ?? []) {
      if (row.rate > 0) {
        out.set(row.rate_date, {
          rate: row.rate,
          sourceDate: row.source_date,
          fetchedAt: row.fetched_at ?? 0,
        });
      }
    }
  }
  return out;
}

const FX_WRITE_BATCH_SIZE = 40;

/** Worst-case D1 RPC calls `ensureEurUsdRates` can issue for `uniqueDateCount` dates (reads + batched writes). */
export function maxFxRateD1Calls(uniqueDateCount: number): number {
  if (uniqueDateCount <= 0) return 0;
  const readCalls = Math.ceil(uniqueDateCount / 80);
  const writeCalls = Math.ceil((uniqueDateCount * 2) / FX_WRITE_BATCH_SIZE);
  return readCalls + writeCalls;
}

function buildStoreRateStmt(db: D1Database, rateDate: string, rate: EurUsdRate, overwrite: boolean, now: number): D1PreparedStatement {
  const sql = overwrite
    ? `INSERT INTO fx_rates (rate_date, pair, rate, source_date, fetched_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(rate_date, pair) DO UPDATE SET
         rate = excluded.rate, source_date = excluded.source_date, fetched_at = excluded.fetched_at`
    : `INSERT INTO fx_rates (rate_date, pair, rate, source_date, fetched_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(rate_date, pair) DO NOTHING`;
  return db.prepare(sql).bind(rateDate, PAIR, rate.rate, rate.sourceDate, now);
}

function fxSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([timeout, signal]) : timeout;
}

async function fetchSingle(fetchFn: FetchLike, date: string, signal?: AbortSignal): Promise<EurUsdRate | null> {
  let cursor = date;
  for (let step = 0; step < LOOKBACK_DAYS; step++) {
    if (signal?.aborted) return null;
    let res: Response;
    try {
      res = await fetchFn(`${FRANKFURTER}/${cursor}?from=EUR&to=USD`, { signal: fxSignal(8000, signal) });
    } catch {
      return null;
    }
    if (res.ok) {
      const parsed = parseSingle(await res.json().catch(() => null), cursor);
      if (parsed) return parsed;
    } else {
      await res.body?.cancel().catch(() => {});
    }
    cursor = previousIsoDay(cursor);
  }
  return null;
}

async function fetchRange(fetchFn: FetchLike, from: string, to: string, signal?: AbortSignal): Promise<Map<string, number>> {
  if (signal?.aborted) return new Map();
  let cursor = from;
  for (let step = 0; step < 7; step++) cursor = previousIsoDay(cursor);
  let res: Response;
  try {
    res = await fetchFn(`${FRANKFURTER}/${cursor}..${to}?from=EUR&to=USD`, { signal: fxSignal(8000, signal) });
  } catch {
    return new Map();
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    return new Map();
  }
  return parseRange(await res.json().catch(() => null));
}

/**
 * ECB euro/dollar reference rates via Frankfurter, one row per stats day.
 * A weekend or holiday stores the latest earlier business-day rate.
 * A weekday row that still points at an earlier day is refetched while that
 * day is recent, so a sync before the ECB publishes does not stick forever.
 * A failed fetch leaves the previous cached rate in place.
 */
export async function ensureEurUsdRates(
  db: D1Database,
  dates: string[],
  fetchFn: FetchLike = fetch,
  now = Date.now(),
  signal?: AbortSignal,
): Promise<Map<string, EurUsdRate>> {
  const wanted = [...new Set(dates.filter(isIsoDay))].sort();
  const cachedMap = await readCached(db, wanted);
  const out = new Map<string, EurUsdRate>();
  for (const [date, cached] of cachedMap) {
    out.set(date, { rate: cached.rate, sourceDate: cached.sourceDate });
  }
  const missing = wanted.filter((date) => {
    const cached = cachedMap.get(date);
    if (!cached) return true;
    if (!provisionalWeekday(date, cached.sourceDate, now)) return false;
    return now - cached.fetchedAt >= PROVISIONAL_RECHECK_MS;
  });
  if (missing.length === 0 || signal?.aborted) return out;

  const series = missing.length > 1 ? await fetchRange(fetchFn, missing[0]!, missing[missing.length - 1]!, signal) : new Map<string, number>();
  const writeStmts: D1PreparedStatement[] = [];
  for (const date of missing) {
    if (signal?.aborted) return out;
    let rate = rateOnOrBefore(series, date);
    if (!rate) rate = await fetchSingle(fetchFn, date, signal);
    if (!rate) continue;
    writeStmts.push(buildStoreRateStmt(db, date, rate, true, now));
    if (rate.sourceDate !== date) {
      writeStmts.push(buildStoreRateStmt(db, rate.sourceDate, { rate: rate.rate, sourceDate: rate.sourceDate }, false, now));
    }
    out.set(date, rate);
  }
  if (signal?.aborted) return out;
  for (let offset = 0; offset < writeStmts.length; offset += FX_WRITE_BATCH_SIZE) {
    await db.batch(writeStmts.slice(offset, offset + FX_WRITE_BATCH_SIZE));
  }
  return out;
}

/**
 * Cached EUR/USD rows for these days. Read only: a report must not write rates
 * while it is building profit. A day that is absent stays absent.
 */
export async function readEurUsdRates(db: D1Database, dates: string[]): Promise<Map<string, EurUsdRate>> {
  const cached = await readCached(db, dates.filter(isIsoDay));
  const out = new Map<string, EurUsdRate>();
  for (const [date, row] of cached) out.set(date, { rate: row.rate, sourceDate: row.sourceDate });
  return out;
}

/** Newest EUR/USD row already stored. Used when a report day has no loaded rate. */
export async function latestStoredEurUsdRate(db: D1Database): Promise<EurUsdRate | null> {
  const row = await db
    .prepare(
      `SELECT rate, source_date FROM fx_rates
       WHERE pair = ? AND rate > 0
       ORDER BY rate_date DESC
       LIMIT 1`,
    )
    .bind(PAIR)
    .first<{ rate: number; source_date: string }>();
  if (!row || !(row.rate > 0)) return null;
  return { rate: row.rate, sourceDate: row.source_date };
}
