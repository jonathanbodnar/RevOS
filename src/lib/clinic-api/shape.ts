/**
 * What the clinic API and the clinic earnings page show: a date window in
 * Central days, and lines and totals in the same words. No card data, and a
 * patient is only their id and name.
 */
import { addDays, type Day } from "../call-center/time";
import { centralDay, isDay, KIND_LABEL, METHOD_LABEL, periodBounds, sumLines, type PayoutLineDraft, type ClinicBalance } from "../payouts/rules";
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

type Labelled = PayoutLineDraft & { customerName?: string | null; bookedOn?: Date };

/** The day a line counts toward: its own, or the start of the later run that paid it (ledger.ts). */
const bookedDay = (l: Labelled) => centralDay(l.bookedOn ?? l.occurredOn);

export function lineJson(l: LedgerLine | Labelled) {
  return {
    id: l.lineKey,
    date: bookedDay(l),
    paidOn: centralDay(l.occurredOn),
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
  // Sheet adjustments aren't payments: they're their own figure.
  const t = sumLines(lines.filter((l) => l.method !== "adjustment"));
  return {
    from: range.first,
    to: range.last,
    collectedByRevosCents: sumLines(revos).grossCents,
    collectedByClinicCents: t.collectedByClinicCents,
    clinicShareCents: t.clinicShareCents,
    revosShareCents: t.revosShareCents,
    implementorFeesCents: balance.implementorFeesCents,
    automationsCents: balance.automationsCents,
    adjustmentsCents: balance.adjustmentsCents,
    chargebacksCents: balance.chargebacksCents,
    owedToRevosForClinicCollectedCents: balance.outsideOwedCents,
    payoutsCents: balance.payoutsCents,
    invoicePaymentsCents: balance.invoicePaymentsCents,
    balanceCents: balance.balanceCents,
  };
}

export const EARNINGS_PRESETS = [
  { key: "mtd", label: "This month" },
  { key: "last_month", label: "Last month" },
  { key: "ytd", label: "This year" },
  { key: "all", label: "All time" },
] as const;
export type EarningsPreset = (typeof EARNINGS_PRESETS)[number]["key"];
export const isEarningsPreset = (v: unknown): v is EarningsPreset => EARNINGS_PRESETS.some((p) => p.key === v);

/** The clinic earnings page's periods, as day ranges (All time: unbounded). */
export function earningsRange(preset: EarningsPreset, now: Date = new Date()): DayRange {
  const today = centralDay(now);
  const firstOfMonth = `${today.slice(0, 8)}01`;
  const lastMonthEnd = addDays(firstOfMonth, -1);
  if (preset === "all") return { first: "", last: today, window: { from: null, to: null } };
  const r =
    preset === "last_month"
      ? dayRange(`${lastMonthEnd.slice(0, 8)}01`, lastMonthEnd, now)
      : preset === "ytd"
        ? dayRange(`${today.slice(0, 4)}-01-01`, today, now)
        : dayRange(firstOfMonth, today, now);
  return r as DayRange;
}

/** The earnings lines as CSV (built on the server, on request). */
export function earningsCsv(lines: Labelled[]): string {
  const money = (c: number) => (c / 100).toFixed(2);
  const esc = (v: string) => (/[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  return [
    "Date,Paid on,Patient,Kind,Method,Collected,Price,Clinic share,Implementor fee,Paid at clinic,Deduction,Net to clinic",
    ...lines.map((l) =>
      [bookedDay(l), centralDay(l.occurredOn), esc(l.customerName ?? ""), KIND_LABEL[l.kind], METHOD_LABEL[l.method], money(l.grossCents), money(l.baseCents), money(l.clinicShareCents), money(l.implementorFeeCents), money(l.collectedByClinicCents), money(l.deductionCents), money(l.netCents)].join(","),
    ),
  ].join("\n");
}

/** An offset cursor over an in-memory list ("50" → start at the 51st). */
export function pageOf<T>(items: T[], limit: number, cursor: string | null): { data: T[]; nextCursor: string | null } {
  const start = cursor && /^\d{1,7}$/.test(cursor) ? Number(cursor) : 0;
  const data = items.slice(start, start + limit);
  return { data, nextCursor: start + limit < items.length ? String(start + limit) : null };
}
