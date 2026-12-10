/** USD per 1 EUR on the ECB business day that covers a stats day. */
export type EurUsdRate = { rate: number; sourceDate: string };

export type SpendRateNote = {
  date: string;
  source_date: string;
  rate: number;
};

export type SpendPair = {
  eur_cents: number | null;
  usd_cents: number | null;
  native: "EUR" | "USD" | null;
  rates: SpendRateNote[];
};

export const EMPTY_SPEND: SpendPair = { eur_cents: null, usd_cents: null, native: null, rates: [] };

/** ECB reference rates are published to 4 decimal places. Conversion uses that same rate. */
export function ecbRate(rate: number): number {
  return Math.round(rate * 10_000) / 10_000;
}

function nativeCode(currency: string): "EUR" | "USD" | null {
  const code = currency.trim().toUpperCase();
  return code === "EUR" || code === "USD" ? code : null;
}

/**
 * Split one source's imported cents into euro and dollar columns.
 * The source currency is the amount the network sent. The other column is
 * converted at that stats day's EUR/USD rate. A missing rate leaves the
 * converted column empty and still returns the full native sum.
 */
export function aggregateSpend(
  days: Iterable<[string, number]> | null | undefined,
  currency: string,
  rates: ReadonlyMap<string, EurUsdRate>,
): SpendPair {
  if (!days) return EMPTY_SPEND;
  const native = nativeCode(currency);
  const list = [...days];
  if (list.length === 0 || !native) return EMPTY_SPEND;

  let nativeSum = 0;
  let converted = 0;
  let missing = false;
  const notes: SpendRateNote[] = [];
  for (const [date, cents] of list) {
    nativeSum += cents;
    const rate = rates.get(date);
    const snapped = rate ? ecbRate(rate.rate) : 0;
    if (!rate || !(snapped > 0)) {
      missing = true;
      continue;
    }
    converted += native === "EUR" ? Math.round(cents * snapped) : Math.round(cents / snapped);
    notes.push({ date, source_date: rate.sourceDate, rate: snapped });
  }
  notes.sort((a, b) => a.date.localeCompare(b.date));
  if (missing) {
    return native === "EUR"
      ? { eur_cents: nativeSum, usd_cents: null, native, rates: [] }
      : { eur_cents: null, usd_cents: nativeSum, native, rates: [] };
  }
  return native === "EUR"
    ? { eur_cents: nativeSum, usd_cents: converted, native, rates: notes }
    : { eur_cents: converted, usd_cents: nativeSum, native, rates: notes };
}

/** USD cents from EUR cents, or EUR cents from USD cents, at one ECB rate (USD per 1 EUR). */
export function convertEurUsdCents(cents: number, from: string, to: string, usdPerEur: number): number | null {
  if (from === to) return Math.round(cents);
  const rate = ecbRate(usdPerEur);
  if (!(rate > 0)) return null;
  if (from === "EUR" && to === "USD") return Math.round(cents * rate);
  if (from === "USD" && to === "EUR") return Math.round(cents / rate);
  return null;
}

export type RatePick = {
  rate: number;
  sourceDate: string;
  /** `day` is the row already stored for that date, including a weekend's previous business day. */
  how: "day" | "earlier" | "later" | "stored";
};

/**
 * ECB rate for one revenue day.
 * 1. The rate stored for that day (already the previous business day when the market was closed).
 * 2. The latest loaded rate on or before the day.
 * 3. The earliest loaded rate after the day.
 * 4. `stored`, the newest EUR/USD row already in the database, when this report loaded none.
 * Null only when no rate exists at all. Callers must not invent a rate and must not show n/a.
 */
export function eurUsdRateForDay(
  date: string,
  rates: ReadonlyMap<string, EurUsdRate>,
  stored?: EurUsdRate | null,
): RatePick | null {
  const exact = rates.get(date);
  if (exact && exact.rate > 0) {
    return { rate: ecbRate(exact.rate), sourceDate: exact.sourceDate, how: "day" };
  }
  let earlier = "";
  let later = "";
  for (const day of rates.keys()) {
    const rate = rates.get(day);
    if (!rate || !(rate.rate > 0)) continue;
    if (day <= date && day > earlier) earlier = day;
    if (day > date && (later === "" || day < later)) later = day;
  }
  if (earlier) {
    const rate = rates.get(earlier)!;
    return { rate: ecbRate(rate.rate), sourceDate: rate.sourceDate, how: "earlier" };
  }
  if (later) {
    const rate = rates.get(later)!;
    return { rate: ecbRate(rate.rate), sourceDate: rate.sourceDate, how: "later" };
  }
  if (stored && stored.rate > 0) {
    return { rate: ecbRate(stored.rate), sourceDate: stored.sourceDate, how: "stored" };
  }
  return null;
}

/** Newest loaded rate, used for revenue that has no day of its own. */
export function latestEurUsdRate(
  rates: ReadonlyMap<string, EurUsdRate>,
  stored?: EurUsdRate | null,
): EurUsdRate | null {
  let best = "";
  for (const day of rates.keys()) {
    const rate = rates.get(day);
    if (rate && rate.rate > 0 && day > best) best = day;
  }
  if (best) return rates.get(best)!;
  return stored && stored.rate > 0 ? stored : null;
}

/**
 * Convert each day's cents, then add. A day with no rate is left in `unresolved`
 * (original cents) so the caller can avoid dropping it or inventing a rate.
 */
export function sumConvertedCents(
  days: Array<{ date: string; cents: number }>,
  from: string,
  to: string,
  rates: ReadonlyMap<string, EurUsdRate>,
  stored?: EurUsdRate | null,
): { cents: number; unresolved: number } {
  if (from === to) {
    return { cents: days.reduce((sum, day) => sum + day.cents, 0), unresolved: 0 };
  }
  let cents = 0;
  let unresolved = 0;
  for (const day of days) {
    const pick = eurUsdRateForDay(day.date, rates, stored);
    const converted = pick ? convertEurUsdCents(day.cents, from, to, pick.rate) : null;
    if (converted == null) unresolved += day.cents;
    else cents += converted;
  }
  return { cents, unresolved };
}

export function formatFxRate(rate: number): string {
  return rate.toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
}

/** Tooltip for a converted cell. Empty when the cell is the amount the network sent. */
export function conversionTitle(notes: SpendRateNote[]): string {
  if (notes.length === 0) return "";
  const parts = notes.map((note) => {
    const rate = `1 EUR = ${formatFxRate(note.rate)} USD`;
    if (note.source_date === note.date) return `${note.date}: ${rate}`;
    return `${note.date}: ${rate} (latest rate before that day, ${note.source_date})`;
  });
  if (notes.length === 1) {
    const note = notes[0]!;
    const when = note.source_date === note.date
      ? note.date
      : `${note.source_date} (latest rate before ${note.date})`;
    return `Converted at the ECB rate on ${when}: 1 EUR = ${formatFxRate(note.rate)} USD.`;
  }
  return `Converted at the ECB rate for each day: ${parts.join("; ")}.`;
}
