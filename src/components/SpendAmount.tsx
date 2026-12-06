import { conversionTitle, type SpendRateNote } from "../../shared/spend-fx";
import { formatMoney } from "../lib/api";

/** One spend column. Converted amounts carry the ECB rate for that day; the network's own amount does not. */
export function SpendAmount({
  cents,
  currency,
  native,
  rates,
}: {
  cents: number | null | undefined;
  currency: "EUR" | "USD";
  native: "EUR" | "USD" | null | undefined;
  rates: SpendRateNote[] | null | undefined;
}) {
  if (cents == null) return <>–</>;
  const text = formatMoney(cents, currency);
  const title = native && native !== currency ? conversionTitle(rates ?? []) : "";
  if (!title) return <>{text}</>;
  return (
    <span className="underline decoration-dotted underline-offset-2" title={title}>
      {text}
    </span>
  );
}
