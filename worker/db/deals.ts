import { getAccountTimezone } from "./settings";
import { timeZoneOffsetMinutes } from "../lib/timezone";
import { id } from "../lib/utils";

export const DEAL_EVENTS = ["ftd", "registration"] as const;
export type DealEvent = (typeof DEAL_EVENTS)[number];

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const CURRENCIES = ["USD", "EUR"] as const;

export class DealError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 = 400,
  ) {
    super(message);
  }
}

export type Deal = {
  id: string;
  offer_id: string;
  event_type: string;
  amount_cents: number;
  currency: string;
  effective_from: string;
  effective_to: string | null;
  note: string | null;
  created_at: number;
  created_by: string;
  created_by_label: string;
};

const DEAL_SELECT = `d.id, d.offer_id, d.event_type, d.amount_cents, d.currency,
  d.effective_from, d.effective_to, d.note, d.created_at, d.created_by,
  COALESCE(NULLIF(TRIM(u.name), ''), u.email, d.created_by) AS created_by_label`;

export function isCalendarDate(value: string): boolean {
  const match = DATE_ONLY.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/** Calendar day before `iso` (YYYY-MM-DD). Dates are account-timezone labels, not instants. */
export function previousCalendarDay(iso: string): string {
  const match = DATE_ONLY.exec(iso);
  if (!match || !isCalendarDate(iso)) throw new DealError("effective_from must be YYYY-MM-DD");
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  date.setUTCDate(date.getUTCDate() - 1);
  return date.toISOString().slice(0, 10);
}

function rangesOverlap(
  leftFrom: string,
  leftTo: string | null,
  rightFrom: string,
  rightTo: string | null,
): boolean {
  const leftEnd = leftTo ?? "9999-12-31";
  const rightEnd = rightTo ?? "9999-12-31";
  return leftFrom <= rightEnd && rightFrom <= leftEnd;
}

async function offerOwned(db: D1Database, offerId: string, accountId: string): Promise<boolean> {
  const row = await db
    .prepare("SELECT id FROM offers WHERE id = ? AND user_id = ?")
    .bind(offerId, accountId)
    .first<{ id: string }>();
  return Boolean(row);
}

export async function listDeals(
  db: D1Database,
  accountId: string,
  offerId: string,
): Promise<{ timezone: string; deals: Deal[] }> {
  if (!(await offerOwned(db, offerId, accountId))) throw new DealError("Offer not found", 404);
  const timezone = await getAccountTimezone(db, accountId);
  const { results } = await db
    .prepare(
      `SELECT ${DEAL_SELECT}
       FROM deals d
       LEFT JOIN users u ON u.id = d.created_by
       WHERE d.offer_id = ?
       ORDER BY d.event_type, d.effective_from DESC, d.created_at DESC`,
    )
    .bind(offerId)
    .all<Deal>();
  return { timezone, deals: results ?? [] };
}

export type ChangeDealInput = {
  event_type: string;
  amount_cents: number;
  currency: string;
  effective_from: string;
  note?: string | null;
};

/**
 * Closes the open deal for this offer and event the day before `effective_from`,
 * then inserts the new version. Amounts already stored are not edited.
 */
export async function changeDeal(
  db: D1Database,
  accountId: string,
  actorId: string,
  offerId: string,
  input: ChangeDealInput,
): Promise<{ deal: Deal; closed: Deal | null }> {
  if (!(await offerOwned(db, offerId, accountId))) throw new DealError("Offer not found", 404);
  if (input.event_type === "revshare") {
    throw new DealError("revshare deals are not available yet");
  }
  if (!(DEAL_EVENTS as readonly string[]).includes(input.event_type)) {
    throw new DealError("event_type must be ftd or registration");
  }
  if (!Number.isSafeInteger(input.amount_cents) || input.amount_cents < 0) {
    throw new DealError("amount_cents must be a non-negative integer");
  }
  const currency = input.currency.trim().toUpperCase();
  if (!(CURRENCIES as readonly string[]).includes(currency)) {
    throw new DealError("currency must be USD or EUR");
  }
  const effectiveFrom = input.effective_from.trim();
  if (!isCalendarDate(effectiveFrom)) throw new DealError("effective_from must be YYYY-MM-DD");
  const note = input.note == null ? null : String(input.note).trim();
  if (note && note.length > 500) throw new DealError("note must be 500 characters or fewer");

  const { results } = await db
    .prepare(
      `SELECT ${DEAL_SELECT}
       FROM deals d
       LEFT JOIN users u ON u.id = d.created_by
       WHERE d.offer_id = ? AND d.event_type = ?`,
    )
    .bind(offerId, input.event_type)
    .all<Deal>();
  const existing = results ?? [];
  const open = existing.find((deal) => deal.effective_to == null) ?? null;
  if (open && effectiveFrom <= open.effective_from) {
    throw new DealError(
      `Start date must be after the current deal's start (${open.effective_from}). The first deal can start in the past; a later change keeps that history.`,
      409,
    );
  }

  const closedTo = open ? previousCalendarDay(effectiveFrom) : null;
  const projected = existing.map((deal) =>
    open && deal.id === open.id ? { ...deal, effective_to: closedTo } : deal,
  );
  for (const deal of projected) {
    if (rangesOverlap(deal.effective_from, deal.effective_to, effectiveFrom, null)) {
      throw new DealError(
        `That period overlaps the ${deal.event_type} deal from ${deal.effective_from} to ${deal.effective_to ?? "now"}.`,
        409,
      );
    }
  }

  const dealId = id("deal");
  const createdAt = Date.now();
  const statements: D1PreparedStatement[] = [];
  if (open && closedTo) {
    statements.push(
      db
        .prepare(
          `UPDATE deals SET effective_to = ?
           WHERE id = ? AND offer_id = ? AND effective_to IS NULL AND amount_cents = ?`,
        )
        .bind(closedTo, open.id, offerId, open.amount_cents),
    );
  }
  statements.push(
    db
      .prepare(
        `INSERT INTO deals (
          id, offer_id, event_type, amount_cents, currency, effective_from, effective_to, note, created_at, created_by
        ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
      )
      .bind(
        dealId,
        offerId,
        input.event_type,
        input.amount_cents,
        currency,
        effectiveFrom,
        note && note.length > 0 ? note : null,
        createdAt,
        actorId,
      ),
  );
  await db.batch(statements);

  const deal = await db
    .prepare(`SELECT ${DEAL_SELECT} FROM deals d LEFT JOIN users u ON u.id = d.created_by WHERE d.id = ?`)
    .bind(dealId)
    .first<Deal>();
  if (!deal) throw new DealError("Could not save the deal");
  const closed = open ? { ...open, effective_to: closedTo } : null;
  return { deal, closed };
}

/** Deal fill for an outgoing postback. Stored amount_cents is left unchanged. */
export async function dealRevenueForConversion(
  db: D1Database,
  input: {
    accountId: string;
    conversionId: string;
    clickId: string | null;
    event: string | null;
    amountCents: number;
    currency: string;
  },
): Promise<{ cents: number; currency: string }> {
  const posted = (input.currency || "USD").trim().toUpperCase() || "USD";
  if (input.amountCents > 0 || !input.clickId || (input.event !== "ftd" && input.event !== "registration")) {
    return { cents: Math.max(0, input.amountCents), currency: posted };
  }
  const row = await db
    .prepare("SELECT created_at FROM conversions WHERE id = ?")
    .bind(input.conversionId)
    .first<{ created_at: number }>();
  if (!row) return { cents: 0, currency: posted };
  const timezone = await getAccountTimezone(db, input.accountId);
  const offset = timeZoneOffsetMinutes(timezone, row.created_at);
  const shifted = new Date(row.created_at + offset * 60_000);
  const day = shifted.toISOString().slice(0, 10);
  const deal = await db
    .prepare(
      `SELECT d.amount_cents, d.currency
       FROM deals d
       JOIN clicks c ON c.id = ? AND c.offer_id = d.offer_id
       WHERE d.event_type = ?
         AND d.effective_from <= ?
         AND (d.effective_to IS NULL OR d.effective_to >= ?)
       ORDER BY d.effective_from DESC
       LIMIT 1`,
    )
    .bind(input.clickId, input.event, day, day)
    .first<{ amount_cents: number; currency: string }>();
  if (!deal) return { cents: 0, currency: posted };
  return { cents: deal.amount_cents, currency: deal.currency };
}
