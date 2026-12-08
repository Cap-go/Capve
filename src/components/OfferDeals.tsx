import { FormEvent, useEffect, useState } from "react";
import { ErrorBox, Field, SelectField } from "./ui";
import { api, formatMoney, type Deal } from "../lib/api";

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

export function OfferDeals({ offerId, offerName, canWrite }: { offerId: string; offerName: string; canWrite: boolean }) {
  const [timezone, setTimezone] = useState("UTC");
  const [deals, setDeals] = useState<Deal[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [eventType, setEventType] = useState<"ftd" | "registration">("ftd");
  const [amount, setAmount] = useState("15.00");
  const [currency, setCurrency] = useState<"USD" | "EUR">("USD");
  const [effectiveFrom, setEffectiveFrom] = useState("");
  const [note, setNote] = useState("");

  async function reload() {
    const next = await api.deals(offerId);
    setTimezone(next.timezone);
    setDeals(next.deals);
  }

  useEffect(() => {
    reload().catch((err) => setError(err instanceof Error ? err.message : "Could not load deals"));
  }, [offerId]);

  const current = EVENTS.map((event) => ({
    ...event,
    deal: deals.find((deal) => deal.event_type === event.value && deal.effective_to == null) ?? null,
  }));

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    const cents = Math.round(Number(amount) * 100);
    if (!Number.isFinite(cents) || cents < 0) {
      setError("Amount must be zero or more");
      return;
    }
    setBusy(true);
    setError("");
    api
      .changeDeal(offerId, {
        event_type: eventType,
        amount_cents: cents,
        currency,
        effective_from: effectiveFrom,
        note: note.trim() || undefined,
      })
      .then(() => reload())
      .then(() => {
        setNote("");
      })
      .catch((err) => setError(err instanceof Error ? err.message : "Could not change the deal"))
      .finally(() => setBusy(false));
  }

  return (
    <div className="rounded-md bg-[var(--velo-bg)] p-4">
      <h3 className="font-semibold">Deals · {offerName}</h3>
      <p className="mt-1 text-sm text-[var(--velo-muted)]">
        Revenue for a registration or FTD is this amount when the postback sends no payout or zero.
        A payout above zero is kept. Dates are calendar days in {timezone}. Old conversions keep the
        version that covered that day.
      </p>
      <ErrorBox message={error} />
      <div className="mt-3 flex flex-wrap gap-4 text-sm">
        {current.map((event) => (
          <p key={event.value}>
            <span className="text-[var(--velo-muted)]">Current {event.label}: </span>
            {event.deal
              ? `${formatMoney(event.deal.amount_cents, event.deal.currency)} from ${event.deal.effective_from}`
              : "No deal"}
          </p>
        ))}
      </div>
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
            {deals.length === 0 && (
              <tr>
                <td colSpan={7} className="text-[var(--velo-muted)]">
                  No deals yet. Set the first one below, including a start date at the beginning of the campaign.
                </td>
              </tr>
            )}
            {deals.map((deal) => (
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
              {busy ? "Saving…" : "Change deal"}
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
