/**
 * The monthly churn report (Admin → Cancellations → Churn report): patients
 * who left in a month, by clinic and reason, against the patients each clinic
 * had on a plan when the month began.
 *
 * Who counts, once per patient per month:
 *  - a cancel request decided "cancelled" that month, under its reason;
 *  - a subscription ended that month with no such request: "Failed card"
 *    when billing ended it after declines (auto_failed), else "Cancelled, no
 *    request". Plans a decided request cancelled are never counted twice.
 * Lost monthly revenue is every subscription that ended that month, as a
 * monthly amount. Months are calendar months in UTC, like billing dates.
 */
import { prisma } from "../prisma";
import { CHURN_REASONS, isCancelReason, parsePlanRef, type ChurnReason } from "./vocab";

export type ChurnInput = {
  requests: { customerId: string; clinicId: string | null; reason: string; decidedAt: Date | null; cancelledPlans: string[] }[];
  subscriptions: {
    id: string;
    customerId: string;
    clinicId: string | null;
    status: string;
    cancelReason: string | null;
    cancelledAt: Date | null;
    startOn: Date | null;
    createdAt: Date;
    amountCents: number;
    frequency: string;
  }[];
  clinics: { id: string; name: string }[];
};

export type ChurnRow = {
  clinicId: string | null;
  clinicName: string;
  byReason: Record<ChurnReason, number>;
  churned: number;
  activeAtStart: number;
  /** Churned ÷ patients on a plan at the start of the month, in percent. */
  ratePct: number | null;
  lostMonthlyCents: number;
};

export type ChurnReport = { month: string; rows: ChurnRow[]; total: ChurnRow };

/** A plan's amount per month, so weekly, quarterly and yearly plans add up with monthly ones. */
export function monthlyCents(amountCents: number, frequency: string): number {
  switch (frequency) {
    case "weekly":
      return Math.round((amountCents * 52) / 12);
    case "quarterly":
      return Math.round(amountCents / 3);
    case "yearly":
      return Math.round(amountCents / 12);
    default:
      return amountCents;
  }
}

/** "2026-12" → [Dec 1, Jan 1) in UTC; null for anything else. */
export function monthRange(month: string): { start: Date; end: Date } | null {
  const m = /^(\d{4})-(\d{2})$/.exec(month);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  if (mo < 1 || mo > 12) return null;
  return { start: new Date(Date.UTC(y, mo - 1, 1)), end: new Date(Date.UTC(y, mo, 1)) };
}

export const monthOf = (d: Date) => d.toISOString().slice(0, 7);

/** The `count` months ending with `month`, oldest first. */
export function lastMonths(month: string, count: number): string[] {
  const r = monthRange(month);
  if (!r) return [];
  const out: string[] = [];
  for (let i = count - 1; i >= 0; i--) {
    out.push(monthOf(new Date(Date.UTC(r.start.getUTCFullYear(), r.start.getUTCMonth() - i, 1))));
  }
  return out;
}

const emptyReasons = () => Object.fromEntries(CHURN_REASONS.map((r) => [r, 0])) as Record<ChurnReason, number>;

/** Pure: the report for one month from already-loaded rows. */
export function computeChurn(input: ChurnInput, month: string): ChurnReport {
  const range = monthRange(month);
  if (!range) throw new Error(`Bad month: ${month}`);
  const inMonth = (d: Date | null) => !!d && d >= range.start && d < range.end;
  const clinicName = new Map(input.clinics.map((c) => [c.id, c.name]));
  const rows = new Map<string, ChurnRow>();
  const rowFor = (clinicId: string | null) => {
    const key = clinicId ?? "";
    let row = rows.get(key);
    if (!row) {
      row = {
        clinicId,
        clinicName: clinicId ? clinicName.get(clinicId) ?? "Unknown clinic" : "No clinic",
        byReason: emptyReasons(),
        churned: 0,
        activeAtStart: 0,
        ratePct: null,
        lostMonthlyCents: 0,
      };
      rows.set(key, row);
    }
    return row;
  };

  // Patients on a plan when the month began, per clinic.
  const activeAtStart = new Map<string, Set<string>>();
  for (const s of input.subscriptions) {
    const began = s.startOn ?? s.createdAt;
    const stillOn = s.status === "active" || (s.cancelledAt != null && s.cancelledAt >= range.start);
    if (began < range.start && stillOn) {
      const key = s.clinicId ?? "";
      activeAtStart.set(key, (activeAtStart.get(key) ?? new Set()).add(s.customerId));
      rowFor(s.clinicId);
    }
  }

  const counted = new Set<string>();
  const coveredPlans = new Set<string>();
  for (const r of input.requests) {
    for (const p of r.cancelledPlans) {
      const ref = parsePlanRef(p);
      if (ref?.kind === "subscription") coveredPlans.add(ref.id);
    }
  }
  const sorted = [...input.requests].sort((a, b) => (a.decidedAt?.getTime() ?? 0) - (b.decidedAt?.getTime() ?? 0));
  for (const r of sorted) {
    if (!inMonth(r.decidedAt) || counted.has(r.customerId)) continue;
    counted.add(r.customerId);
    const row = rowFor(r.clinicId);
    row.byReason[isCancelReason(r.reason) ? r.reason : "other"]++;
    row.churned++;
  }
  for (const s of input.subscriptions) {
    if (s.status !== "cancelled" || !inMonth(s.cancelledAt)) continue;
    rowFor(s.clinicId).lostMonthlyCents += monthlyCents(s.amountCents, s.frequency);
    if (coveredPlans.has(s.id) || counted.has(s.customerId)) continue;
    counted.add(s.customerId);
    const row = rowFor(s.clinicId);
    row.byReason[s.cancelReason === "auto_failed" ? "failed_card" : "no_request"]++;
    row.churned++;
  }

  const list = [...rows.values()];
  for (const row of list) {
    row.activeAtStart = activeAtStart.get(row.clinicId ?? "")?.size ?? 0;
    row.ratePct = row.activeAtStart ? Math.round((row.churned / row.activeAtStart) * 1000) / 10 : null;
  }
  list.sort((a, b) => b.churned - a.churned || a.clinicName.localeCompare(b.clinicName));

  const total: ChurnRow = {
    clinicId: null,
    clinicName: "All clinics",
    byReason: emptyReasons(),
    churned: 0,
    activeAtStart: new Set(input.subscriptions.filter((s) => (s.startOn ?? s.createdAt) < range.start && (s.status === "active" || (s.cancelledAt != null && s.cancelledAt >= range.start))).map((s) => s.customerId)).size,
    ratePct: null,
    lostMonthlyCents: 0,
  };
  for (const row of list) {
    for (const r of CHURN_REASONS) total.byReason[r] += row.byReason[r];
    total.churned += row.churned;
    total.lostMonthlyCents += row.lostMonthlyCents;
  }
  total.ratePct = total.activeAtStart ? Math.round((total.churned / total.activeAtStart) * 1000) / 10 : null;
  return { month, rows: list.filter((r) => r.churned > 0 || r.activeAtStart > 0 || r.lostMonthlyCents > 0), total };
}

/** Load what the report needs (all subscriptions, decided cancellations, clinics). */
export async function loadChurnInput(): Promise<ChurnInput> {
  const [requests, subscriptions, clinics] = await Promise.all([
    prisma.cancellationRequest.findMany({
      where: { outcome: "cancelled" },
      select: { customerId: true, clinicId: true, reason: true, decidedAt: true, cancelledPlans: true },
    }),
    prisma.subscription.findMany({
      select: {
        id: true,
        customerId: true,
        clinicId: true,
        status: true,
        cancelReason: true,
        cancelledAt: true,
        startOn: true,
        createdAt: true,
        amountCents: true,
        frequency: true,
      },
    }),
    prisma.clinic.findMany({ select: { id: true, name: true } }),
  ]);
  return { requests, subscriptions, clinics };
}
