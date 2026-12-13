import { getAccountTimezone } from "./settings";
import { id } from "../lib/utils";

export const DEAL_EVENTS = ["ftd", "registration", "revshare"] as const;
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
  brand_id: string;
  event_type: string;
  amount_cents: number;
  currency: string;
  effective_from: string;
  effective_to: string | null;
  note: string | null;
  created_at: number;
  created_by: string;
  created_by_label: string;
  revshare_bps: number | null;
};

const DEAL_SELECT = `d.id, d.brand_id, d.event_type, d.amount_cents, d.currency,
  d.effective_from, d.effective_to, d.note, d.created_at, d.created_by, d.revshare_bps,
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

async function brandOwned(db: D1Database, brandId: string, accountId: string): Promise<boolean> {
  const row = await db
    .prepare("SELECT id FROM brands WHERE id = ? AND user_id = ?")
    .bind(brandId, accountId)
    .first<{ id: string }>();
  return Boolean(row);
}

/** Every deal version on this account, newest period first within each brand and event. */
export async function listDealsForAccount(db: D1Database, accountId: string): Promise<Deal[]> {
  const { results } = await db
    .prepare(
      `SELECT ${DEAL_SELECT}
       FROM deals d
       JOIN brands b ON b.id = d.brand_id AND b.user_id = ?
       LEFT JOIN users u ON u.id = d.created_by
       ORDER BY d.brand_id, d.event_type, d.effective_from DESC, d.created_at DESC`,
    )
    .bind(accountId)
    .all<Deal>();
  return results ?? [];
}

export async function listDeals(
  db: D1Database,
  accountId: string,
  brandId: string,
): Promise<{ timezone: string; deals: Deal[] }> {
  if (!(await brandOwned(db, brandId, accountId))) throw new DealError("Brand not found", 404);
  const timezone = await getAccountTimezone(db, accountId);
  const { results } = await db
    .prepare(
      `SELECT ${DEAL_SELECT}
       FROM deals d
       LEFT JOIN users u ON u.id = d.created_by
       WHERE d.brand_id = ?
       ORDER BY d.event_type, d.effective_from DESC, d.created_at DESC`,
    )
    .bind(brandId)
    .all<Deal>();
  return { timezone, deals: results ?? [] };
}

export type ChangeDealInput = {
  event_type: string;
  amount_cents: number;
  currency: string;
  effective_from: string;
  note?: string | null;
  revshare_bps?: number | null;
};

function normalizeRevshareBps(raw: number | null | undefined, required: boolean): number | null {
  if (raw == null || (typeof raw === "number" && Number.isNaN(raw))) {
    if (required) throw new DealError("revshare_bps is required for revenue share deals");
    return null;
  }
  if (!Number.isSafeInteger(raw) || raw < 0 || raw > 10000) {
    throw new DealError("revshare_bps must be an integer from 0 to 10000 (10000 = 100%)");
  }
  return raw;
}

/**
 * Closes the open deal for this brand and event the day before `effective_from`,
 * then inserts the new version. Amounts already stored are not edited.
 * Every offer of the brand shares this history.
 *
 * - ftd / registration: fixed CPA in amount_cents. Optional revshare_bps on ftd
 *   makes a hybrid FTD + RS % deal.
 * - revshare: RS % only (revshare_bps required, amount_cents stored as 0).
 */
export async function changeDeal(
  db: D1Database,
  accountId: string,
  actorId: string,
  brandId: string,
  input: ChangeDealInput,
): Promise<{ deal: Deal; closed: Deal | null }> {
  if (!(await brandOwned(db, brandId, accountId))) throw new DealError("Brand not found", 404);
  if (!(DEAL_EVENTS as readonly string[]).includes(input.event_type)) {
    throw new DealError("event_type must be ftd, registration, or revshare");
  }

  const currency = input.currency.trim().toUpperCase();
  if (!(CURRENCIES as readonly string[]).includes(currency)) {
    throw new DealError("currency must be USD or EUR");
  }
  const effectiveFrom = input.effective_from.trim();
  if (!isCalendarDate(effectiveFrom)) throw new DealError("effective_from must be YYYY-MM-DD");
  const note = input.note == null ? null : String(input.note).trim();
  if (note && note.length > 500) throw new DealError("note must be 500 characters or fewer");

  let amountCents = input.amount_cents;
  let revshareBps: number | null = null;

  if (input.event_type === "revshare") {
    revshareBps = normalizeRevshareBps(input.revshare_bps, true);
    if (!Number.isSafeInteger(amountCents) || amountCents < 0) {
      amountCents = 0;
    }
    if (amountCents !== 0) {
      throw new DealError("revshare deals store the share in revshare_bps; amount_cents must be 0");
    }
  } else if (input.event_type === "ftd") {
    if (!Number.isSafeInteger(amountCents) || amountCents < 0) {
      throw new DealError("amount_cents must be a non-negative integer");
    }
    revshareBps = normalizeRevshareBps(input.revshare_bps, false);
  } else {
    if (!Number.isSafeInteger(amountCents) || amountCents < 0) {
      throw new DealError("amount_cents must be a non-negative integer");
    }
    if (input.revshare_bps != null && !Number.isNaN(input.revshare_bps as number)) {
      throw new DealError("registration deals do not accept revshare_bps");
    }
    revshareBps = null;
  }

  const { results } = await db
    .prepare(
      `SELECT ${DEAL_SELECT}
       FROM deals d
       LEFT JOIN users u ON u.id = d.created_by
       WHERE d.brand_id = ? AND d.event_type = ?`,
    )
    .bind(brandId, input.event_type)
    .all<Deal>();
  const existing = results ?? [];
  const open = existing.find((deal) => deal.effective_to == null) ?? null;
  if (open && effectiveFrom <= open.effective_from) {
    const sameTerms =
      open.amount_cents === amountCents &&
      open.currency === currency &&
      (open.revshare_bps ?? null) === (revshareBps ?? null);
    throw new DealError(
      sameTerms
        ? `This deal is already active from ${open.effective_from}`
        : `Start date must be after the current deal's start (${open.effective_from}). The first deal can start in the past; a later change keeps that history.`,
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
           WHERE id = ? AND brand_id = ? AND effective_to IS NULL AND amount_cents = ?`,
        )
        .bind(closedTo, open.id, brandId, open.amount_cents),
    );
  }
  statements.push(
    db
      .prepare(
        `INSERT INTO deals (
          id, brand_id, event_type, amount_cents, currency, effective_from, effective_to, note, created_at, created_by, revshare_bps
        ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
      )
      .bind(
        dealId,
        brandId,
        input.event_type,
        amountCents,
        currency,
        effectiveFrom,
        note && note.length > 0 ? note : null,
        createdAt,
        actorId,
        revshareBps,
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
