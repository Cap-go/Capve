import { FormEvent, useState } from "react";
import { ErrorBox, Field, SelectField } from "./ui";
import { api, formatMoney, type Brand, type Deal, type Offer } from "../lib/api";

const EVENTS = [
  { value: "ftd", label: "FTD" },
  { value: "registration", label: "Registration" },
] as const;

const CURRENCIES = [
  { value: "USD", label: "USD" },
  { value: "EUR", label: "EUR" },
];

function period(deal: Deal): string {
  return deal.effective_to ? `${deal.effective_from} – ${deal.effective_to}` : `${deal.effective_from} – current`;
}

function openDeal(deals: Deal[], event: "ftd" | "registration"): Deal | null {
  return deals.find((deal) => deal.event_type === event && deal.effective_to == null) ?? null;
}

/**
 * The brand's payout, shown on the offer page. Every offer of the brand shares it.
 * A postback payout above zero is kept. A missing or zero payout uses the version
 * that covers the conversion's day. EUR and USD are never added together.
 */
export function BrandDeals({
  brand,
  offers,
  timezone,
  canWrite,
  onChanged,
}: {
  brand: Brand;
  offers: Offer[];
  timezone: string;
  canWrite: boolean;
  onChanged: () => Promise<void>;
}) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [eventType, setEventType] = useState<"ftd" | "registration">("ftd");
  const currentFtd = openDeal(brand.deals, "ftd");
  // Prefill only the first YesPlay deal. A later change must pick a new start date;
  // resubmitting 2026-12-01 is rejected because it is not after the current start.
  const yesPlay = brand.name === "YesPlay" && !currentFtd;
  const [amount, setAmount] = useState(yesPlay ? "15.00" : "");
  const [currency, setCurrency] = useState<"USD" | "EUR">("USD");
  const [effectiveFrom, setEffectiveFrom] = useState(yesPlay ? "2026-12-01" : "");
  const [note, setNote] = useState("");
  const linked = offers.filter((offer) => offer.brand_id === brand.id);

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    const cents = Math.round(Number(amount) * 100);
    if (amount.trim() === "" || !Number.isFinite(cents) || cents < 0) {
      setError("Amount must be zero or more");
      return;
    }
    setBusy(true);
    setError("");
    api
      .changeBrandDeal(brand.id, {
        event_type: eventType,
        amount_cents: cents,
        currency,
        effective_from: effectiveFrom,
        note: note.trim() || undefined,
      })
      .then(() => onChanged())
      .then(() => setNote(""))
      .catch((err) => setError(err instanceof Error ? err.message : "Could not change the deal"))
      .finally(() => setBusy(false));
  }

  return (
    <section className="brand-deal">
      <div className="brand-deal-head">
        <h3>{brand.name}</h3>
        <p>
          {currentFtd
            ? `FTD ${formatMoney(currentFtd.amount_cents, currentFtd.currency)} from ${currentFtd.effective_from}`
            : "No FTD deal"}
          {" · "}
          {linked.length === 0 ? "No offers linked" : linked.map((offer) => offer.name).join(", ")}
        </p>
      </div>
      <p className="brand-deal-rule">
        Revenue for a registration or FTD is this amount when the postback sends no payout or zero.
        A payout above zero is kept, in the postback currency. EUR and USD are never added together.
        Every offer of {brand.name} uses this deal. Dates are calendar days in {timezone}. Old conversions
        keep the version that covered that day. Revenue share is not available yet.
      </p>
      <ErrorBox message={error} />
      <div className="mt-3 overflow-x-auto">
        <table className="table">
          <thead>
            <tr>
              <th>Period</th>
              <th>Event</th>
              <th>Amount</th>
              <th>Currency</th>
              <th>Note</th>
              <th>Who</th>
              <th>When</th>
            </tr>
          </thead>
          <tbody>
            {brand.deals.length === 0 && (
              <tr>
                <td colSpan={7} className="text-[var(--velo-muted)]">
                  No deal yet. Set the first one here. For YesPlay use 15.00 USD starting 2026-12-01.
                </td>
              </tr>
            )}
            {brand.deals.map((deal) => (
              <tr key={deal.id}>
                <td className="whitespace-nowrap">{period(deal)}</td>
                <td>{deal.event_type === "ftd" ? "FTD" : deal.event_type === "registration" ? "Registration" : deal.event_type}</td>
                <td>{formatMoney(deal.amount_cents, deal.currency)}</td>
                <td className="mono">{deal.currency}</td>
                <td>{deal.note || "—"}</td>
                <td>{deal.created_by_label}</td>
                <td className="whitespace-nowrap">{new Date(deal.created_at).toLocaleString()}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {canWrite && (
        <form className="mt-4 grid gap-3 sm:grid-cols-2" onSubmit={onSubmit}>
          <SelectField label="Event" value={eventType} onChange={(value) => setEventType(value as "ftd" | "registration")} options={[...EVENTS]} />
          <SelectField label="Currency" value={currency} onChange={(value) => setCurrency(value as "USD" | "EUR")} options={CURRENCIES} />
          <Field label="Amount" type="number" min="0" step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} required />
          <Field label="Start date" type="date" value={effectiveFrom} onChange={(e) => setEffectiveFrom(e.target.value)} required />
          <Field label="Note" value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} />
          <div className="flex items-end">
            <button className="btn btn-primary" disabled={busy} type="submit">
              {busy ? "Saving…" : currentFtd && eventType === "ftd" ? "Change deal" : "Set deal"}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}

export function currentDealLabel(deals: Deal[] | undefined, event: "ftd" | "registration"): string {
  const deal = deals ? openDeal(deals, event) : null;
  return deal ? `${formatMoney(deal.amount_cents, deal.currency)} from ${deal.effective_from}` : "No deal";
}
