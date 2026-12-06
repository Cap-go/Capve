import { formatMoney } from "../lib/api";
import {
  eventCostCents,
  FTD_COST_FORMULA,
  MISSING_EVENT_COST,
  REG_COST_FORMULA,
} from "../../shared/event-cost";

/** Reg cost or FTD cost: Spend € divided by that event's count. */
export function EventCostAmount({
  spendEurCents,
  count,
  kind,
  cents: centsOverride,
}: {
  spendEurCents?: number | null;
  count?: number;
  kind: "registration" | "ftd";
  /** Euro cents already divided, used by the total row. */
  cents?: number | null;
}) {
  const cents = centsOverride !== undefined ? centsOverride : eventCostCents(spendEurCents, count ?? 0);
  const title = kind === "registration" ? REG_COST_FORMULA : FTD_COST_FORMULA;
  if (cents == null) return <span title={title}>{MISSING_EVENT_COST}</span>;
  return (
    <span className="underline decoration-dotted underline-offset-2" title={title}>
      {formatMoney(cents, "EUR")}
    </span>
  );
}
