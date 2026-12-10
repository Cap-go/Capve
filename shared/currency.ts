import {
  convertEurUsdCents,
  latestEurUsdRate,
  sumConvertedCents,
  type EurUsdRate,
} from "./spend-fx";

/** ISO 4217 codes offered in the traffic-source form. The API accepts any code Intl recognizes. */
export const CURRENCY_CODES = [
  "USD",
  "EUR",
  "GBP",
  "CAD",
  "AUD",
  "CHF",
  "SEK",
  "NOK",
  "DKK",
  "PLN",
  "CZK",
  "HUF",
  "RON",
  "TRY",
  "BRL",
  "MXN",
  "INR",
  "JPY",
  "CNY",
  "SGD",
  "HKD",
  "NZD",
  "ZAR",
] as const;

const ISO_CODE = /^[A-Z]{3}$/;

/**
 * Currency the cost API reports, which is the currency stored on imported spend.
 * Adcash wallets used here are EUR. PropellerAds `spent` is USD. Other providers
 * have no wallet currency here, so the caller keeps the source account currency.
 */
export function providerSpendCurrency(providerId: string | null | undefined): "EUR" | "USD" | null {
  if (providerId === "adcash") return "EUR";
  if (providerId === "propellerads") return "USD";
  return null;
}

/** Uppercase ISO code Intl can format, or null when the value is not a currency. */
export function normalizeCurrency(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const code = value.trim().toUpperCase();
  if (!ISO_CODE.test(code)) return null;
  try {
    new Intl.NumberFormat("en", { style: "currency", currency: code }).format(0);
    return code;
  } catch {
    return null;
  }
}

/** Non-zero amounts, alphabetical by currency code (EUR before USD). */
export function moneyEntries(byCurrency: Record<string, number>): Array<[string, number]> {
  return Object.entries(byCurrency)
    .filter(([, cents]) => cents !== 0)
    .sort(([a], [b]) => a.localeCompare(b));
}

/**
 * One currency code when every non-zero amount shares it.
 * Blank when several currencies are present. The only key when every amount is zero.
 */
export function singleCurrencyCode(byCurrency: Record<string, number>): string {
  const entries = moneyEntries(byCurrency);
  if (entries.length === 1) return entries[0][0];
  if (entries.length > 1) return "";
  return Object.keys(byCurrency)[0] ?? "";
}

/** Spreadsheet cell: one number, or `22.75 EUR + 77.71 USD` when several currencies are present. */
export function formatMoneyTotalsPlain(byCurrency: Record<string, number> | null | undefined): string {
  if (!byCurrency) return "";
  const entries = moneyEntries(byCurrency);
  if (entries.length === 0) return "0.00";
  if (entries.length === 1) return (entries[0][1] / 100).toFixed(2);
  return entries.map(([code, cents]) => `${(cents / 100).toFixed(2)} ${code}`).join(" + ");
}

export type FinalCost = {
  /** Rounded cents per currency. A mixed row keeps every non-zero currency. */
  cost_by_currency: Record<string, number>;
  /** The only currency, or null when the amounts must not be shown as one total. */
  cost_currency: string | null;
  /**
   * Cents in `cost_currency`. Zero when `cost_currency` is null so callers do not
   * add euros to dollars.
   */
  cost_cents: number;
};

/** Collapse a cost map. Different currencies stay separate. */
export function finalizeCost(byCurrency: Record<string, number>): FinalCost {
  const rounded: Record<string, number> = {};
  for (const [code, cents] of Object.entries(byCurrency)) {
    rounded[code || "USD"] = (rounded[code || "USD"] ?? 0) + Math.round(cents);
  }
  const nonzero = Object.entries(rounded).filter(([, cents]) => cents !== 0);
  if (nonzero.length > 1) {
    return { cost_by_currency: Object.fromEntries(nonzero), cost_currency: null, cost_cents: 0 };
  }
  if (nonzero.length === 1) {
    const [code, cents] = nonzero[0];
    return { cost_by_currency: { [code]: cents }, cost_currency: code, cost_cents: cents };
  }
  const codes = Object.keys(rounded);
  if (codes.length > 1) {
    return { cost_by_currency: rounded, cost_currency: null, cost_cents: 0 };
  }
  const code = codes[0] ?? "USD";
  return { cost_by_currency: { [code]: 0 }, cost_currency: code, cost_cents: 0 };
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Profit and ROI only subtract amounts that share a currency.
 * One revenue currency and a different cost currency → both null (do not subtract).
 * Report profit does not use this: `euroProfit` converts USD into EUR first.
 * Several currencies → profit per code, and no single ROI. Those currencies are not added together.
 */
export function likeCurrencyProfit(
  revenueBy: Record<string, number>,
  costBy: Record<string, number>,
  fallback = "USD",
): { profitBy: Record<string, number> | null; roi: number | null } {
  const revenueCodes = moneyEntries(revenueBy).map(([code]) => code);
  const costCodes = moneyEntries(costBy).map(([code]) => code);
  if (revenueCodes.length <= 1 && costCodes.length <= 1) {
    const revenueCode = revenueCodes[0] ?? costCodes[0] ?? fallback;
    const costCode = costCodes[0] ?? revenueCode;
    if (revenueCode !== costCode) return { profitBy: null, roi: null };
    const revenue = revenueBy[revenueCode] ?? 0;
    const cost = costBy[costCode] ?? 0;
    const profit = revenue - cost;
    return {
      profitBy: { [revenueCode]: profit },
      roi: cost > 0 ? round2((profit / cost) * 100) : null,
    };
  }
  const codes = [...new Set([...revenueCodes, ...costCodes])].sort();
  const profitBy: Record<string, number> = {};
  for (const code of codes) profitBy[code] = (revenueBy[code] ?? 0) - (costBy[code] ?? 0);
  return { profitBy, roi: null };
}

export type DayRevenue = { date: string; currency: string; cents: number };

/** True when profit needs an ECB rate: some non-zero amount is not already EUR. */
export function needsEuroFx(
  revenueBy: Record<string, number>,
  costBy: Record<string, number>,
): boolean {
  for (const [code, cents] of Object.entries(revenueBy)) {
    if (cents && code !== "EUR") return true;
  }
  for (const [code, cents] of Object.entries(costBy)) {
    if (cents && code !== "EUR") return true;
  }
  return false;
}

/**
 * One amount in EUR. EUR cents are kept. USD cents are converted per day at the
 * ECB rate (USD per 1 EUR). A day with no rate uses the nearest loaded rate,
 * then `stored`. Cents with no day use the newest loaded rate. Any other
 * currency, or USD with no rate anywhere, is unresolved: the caller must not
 * invent a rate or return a partial euro figure.
 */
function amountInEur(
  by: Record<string, number>,
  days: DayRevenue[],
  rates: ReadonlyMap<string, EurUsdRate>,
  stored?: EurUsdRate | null,
): { cents: number; unresolved: boolean } {
  const codes = new Set<string>([...Object.keys(by), ...days.map((day) => day.currency || "USD")]);
  let cents = 0;
  let unresolved = false;
  for (const code of codes) {
    const total = by[code] ?? 0;
    const slices = days.filter((day) => (day.currency || "USD") === code && day.date);
    const dated = slices.reduce((sum, day) => sum + day.cents, 0);
    const amount = code in by ? total : dated;
    if (amount === 0 && dated === 0) continue;
    if (code === "EUR") {
      cents += amount;
      continue;
    }
    if (code !== "USD") {
      unresolved = true;
      continue;
    }
    const converted = sumConvertedCents(
      slices.map((day) => ({ date: day.date, cents: day.cents })),
      "USD",
      "EUR",
      rates,
      stored,
    );
    if (converted.unresolved !== 0) {
      unresolved = true;
      continue;
    }
    cents += converted.cents;
    const remainder = amount - dated;
    if (remainder !== 0) {
      const pick = latestEurUsdRate(rates, stored);
      const value = pick ? convertEurUsdCents(remainder, "USD", "EUR", pick.rate) : null;
      if (value == null) unresolved = true;
      else cents += value;
    }
  }
  return { cents, unresolved };
}

/**
 * Profit in EUR for every row. EUR revenue and EUR cost are not converted.
 * USD revenue and USD cost are converted per day at the same ECB rate as
 * Spend € and Spend $, then subtracted: profit = EUR revenue − EUR cost.
 *
 * A day with no stored rate uses the nearest rate loaded for the report
 * (latest on or before that day, otherwise the earliest after it). When the
 * report loaded no rates, `storedRate` is the newest EUR/USD row in the
 * database. When a USD amount has no rate anywhere, or a currency is neither
 * EUR nor USD, `profitBy` is null. The UI shows an em dash: not n/a, not a
 * dollar amount, and not a partial euro total that drops the unconverted cents.
 */
export function euroProfit(input: {
  revenueBy: Record<string, number>;
  revenueByDay: DayRevenue[];
  costBy: Record<string, number>;
  costByDay: DayRevenue[];
  rates: ReadonlyMap<string, EurUsdRate>;
  storedRate?: EurUsdRate | null;
}): { profitBy: { EUR: number } | null; roi: number | null } {
  const revenue = amountInEur(input.revenueBy, input.revenueByDay, input.rates, input.storedRate);
  const cost = amountInEur(input.costBy, input.costByDay, input.rates, input.storedRate);
  if (revenue.unresolved || cost.unresolved) return { profitBy: null, roi: null };
  const profit = revenue.cents - cost.cents;
  return {
    profitBy: { EUR: profit },
    roi: cost.cents > 0 ? round2((profit / cost.cents) * 100) : null,
  };
}

/**
 * One ROI from per-currency profit and revenue.
 * Accounting cost is revenue minus profit in that currency, so imported spend
 * is included and click cost is not used as the denominator.
 * Several profit currencies, or a null profit, have no single ROI.
 * Profit that was converted into the cost currency has no revenue left in that
 * code, so it has no single ROI here either (the row's own ROI uses the cost).
 */
export function combinedRoi(
  profitBy: Record<string, number> | null,
  revenueBy: Record<string, number>,
): number | null {
  if (!profitBy) return null;
  const codes = moneyEntries(profitBy).map(([code]) => code);
  if (codes.length > 1) return null;
  const code = codes[0] ?? Object.keys(profitBy)[0];
  if (!code) return null;
  const profit = profitBy[code] ?? 0;
  const revenueInCode = revenueBy[code] ?? 0;
  const otherRevenue = moneyEntries(revenueBy).some(([other]) => other !== code);
  if (otherRevenue && revenueInCode === 0) return null;
  const accounting = revenueInCode - profit;
  if (!(accounting > 0)) return null;
  return round2((profit / accounting) * 100);
}

export function profitCents(profitBy: Record<string, number> | null): number | null {
  if (!profitBy) return null;
  const entries = moneyEntries(profitBy);
  if (entries.length > 1) return null;
  if (entries.length === 1) return entries[0][1];
  const zeros = Object.values(profitBy);
  return zeros.length === 1 ? zeros[0] : null;
}
