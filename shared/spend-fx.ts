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
