/**
 * What the clinic API and the clinic earnings page show: a date window in
 * Central days, and lines and totals in the same words. No card data, and a
 * patient is only their id and name.
 */
import { addDays, type Day } from "../call-center/time";
import { centralDay, isDay, periodBounds, sumLines, type PayoutLineDraft, type ClinicBalance } from "../payouts/rules";
import type { LedgerLine, LedgerWindow } from "../payouts/ledger";

export type DayRange = { first: Day; last: Day; window: LedgerWindow };

/** `from`/`to` (YYYY-MM-DD, both inclusive); default this month to date. Null if they're bad. */
export function dayRange(from: string | null, to: string | null, now: Date = new Date()): DayRange | null {
  const today = centralDay(now);
  const first = from ?? `${today.slice(0, 8)}01`;
  const last = to ?? today;
  if (!isDay(first) || !isDay(last) || last < first) return null;
  // Over five years at once is a mistake, not a report.
  if (addDays(first, 1900) < last) return null;
  return { first, last, window: { ...periodBounds(first, last) } };
}

export function lineJson(l: LedgerLine | (PayoutLineDraft & { customerName?: string | null })) {
  return {
    id: l.lineKey,
    date: centralDay(l.occurredOn),
    kind: l.kind,
    method: l.method,
    patient: l.customerId ? { id: l.customerId, name: l.customerName ?? null } : null,
    grossCents: l.grossCents,
    baseCents: l.baseCents,
    clinicShareCents: l.clinicShareCents,
    revosShareCents: l.revosShareCents,
    implementorFeeCents: l.implementorFeeCents,
    collectedByClinicCents: l.collectedByClinicCents,
    deductionCents: l.deductionCents,
    netCents: l.netCents,
  };
}

/** The earnings summary: what came in, how it split, what was taken out, and the balance. */
export function earningsJson(range: DayRange, lines: PayoutLineDraft[], balance: ClinicBalance) {
  const revos = lines.filter((l) => l.method === "revos");
  const t = sumLines(lines);
  return {
    from: range.first,
    to: range.last,
    collectedByRevosCents: sumLines(revos).grossCents,
    collectedByClinicCents: t.collectedByClinicCents,
    clinicShareCents: t.clinicShareCents,
    revosShareCents: t.revosShareCents,
    implementorFeesCents: balance.implementorFeesCents,
    automationsCents: balance.automationsCents,
    owedToRevosForClinicCollectedCents: balance.outsideOwedCents,
    payoutsCents: balance.payoutsCents,
    invoicePaymentsCents: balance.invoicePaymentsCents,
    balanceCents: balance.balanceCents,
  };
}

/** An offset cursor over an in-memory list ("50" → start at the 51st). */
export function pageOf<T>(items: T[], limit: number, cursor: string | null): { data: T[]; nextCursor: string | null } {
  const start = cursor && /^\d{1,7}$/.test(cursor) ? Number(cursor) : 0;
  const data = items.slice(start, start + limit);
  return { data, nextCursor: start + limit < items.length ? String(start + limit) : null };
}
