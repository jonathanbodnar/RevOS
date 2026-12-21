/**
 * What the payout math reads besides the payments themselves: a clinic's
 * split, where a patient was when they paid, when each refund happened and
 * what a workbook import already paid out. Shared by payout runs, the clinic
 * ledger (earnings, the clinic API, reports) and payroll.
 */
import { prisma } from "../prisma";
import type { ClinicShareConfig } from "../reporting";
import type { Day } from "../call-center/time";
import { clinicAt, periodBounds, refundSteps, type ClinicMove, type Commission, type RefundStep } from "./rules";

const CHUNK = 1000;
export const chunks = <T,>(xs: T[]) => Array.from({ length: Math.ceil(xs.length / CHUNK) }, (_, i) => xs.slice(i * CHUNK, (i + 1) * CHUNK));

export const SHARE_SELECT = {
  revosDownPaymentSharePct: true,
  implementorFeeCents: true,
  revosRecurringShareCents: true,
} as const;

const DEFAULT_SHARE: ClinicShareConfig = { revosDownPaymentSharePct: 50, implementorFeeCents: 14_000, revosRecurringShareCents: 7_500 };

export async function shareConfigFor(clinicId: string): Promise<ClinicShareConfig> {
  const c = await prisma.clinic.findUnique({ where: { id: clinicId }, select: SHARE_SELECT });
  return c ? { revosDownPaymentSharePct: c.revosDownPaymentSharePct, implementorFeeCents: c.implementorFeeCents, revosRecurringShareCents: c.revosRecurringShareCents } : DEFAULT_SHARE;
}

export const personName = (c: { firstName: string | null; lastName: string | null; email?: string | null } | null | undefined): string | null =>
  c ? [c.firstName, c.lastName].filter(Boolean).join(" ").trim() || c.email || null : null;

type Implementorish = { id: string; name: string; commissionCents: number } | null | undefined;
export const commissionOf = (imp: Implementorish): Commission => (imp ? { implementorId: imp.id, cents: imp.commissionCents } : null);

const parse = (json: string | null): Record<string, unknown> | null => {
  try {
    const v = JSON.parse(json ?? "{}");
    return v && typeof v === "object" ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

/** Every patient's moves between clinics, oldest first (from the audit log; moves are rare). */
export async function clinicMoves(): Promise<Map<string, ClinicMove[]>> {
  const rows = await prisma.auditLog.findMany({
    where: { action: "customer.move_clinic", targetType: "Customer" },
    select: { targetId: true, createdAt: true, metadata: true },
  });
  const out = new Map<string, ClinicMove[]>();
  const str = (v: unknown) => (typeof v === "string" && v ? v : null);
  for (const r of rows) {
    const m = parse(r.metadata);
    if (!r.targetId || !m) continue;
    out.set(r.targetId, [...(out.get(r.targetId) ?? []), { at: r.createdAt, fromClinicId: str(m.fromClinicId), toClinicId: str(m.toClinicId) }]);
  }
  for (const ms of out.values()) ms.sort((a, b) => a.at.getTime() - b.at.getTime());
  return out;
}

/** Patients who ever moved away from this clinic (their earlier payments are still its). */
export const movedAwayFrom = (moves: Map<string, ClinicMove[]>, clinicId: string) =>
  [...moves.entries()].filter(([, ms]) => ms.some((m) => m.fromClinicId === clinicId)).map(([id]) => id);

/**
 * Payment rows that may be this clinic's: saved with it, or a patient who
 * moved away since. `paidAt` then says whose each one is.
 */
export function rowsMaybeAt(clinicId: string, moves: Map<string, ClinicMove[]>) {
  const movedAway = movedAwayFrom(moves, clinicId);
  return { OR: [{ clinicId }, ...(movedAway.length ? [{ customerId: { in: movedAway } }] : [])] };
}

/** The same for rows whose clinic may be empty (charges, Care Credit): also those saved with none for a patient at the clinic. */
export function nullableRowsMaybeAt(clinicId: string, moves: Map<string, ClinicMove[]>) {
  return { OR: [...rowsMaybeAt(clinicId, moves).OR, { clinicId: null, customer: { clinicId } }] };
}

/** Select this with a payment row so `paidAt` can fall back to the patient's clinic. */
export const PATIENT_CLINIC = { customer: { select: { clinicId: true } } } as const;

/**
 * The clinic a payment row belongs to: where the patient was when they paid
 * (rules.ts clinicAt). A row saved with no clinic counts for the patient's.
 */
export function paidAt(moves: Map<string, ClinicMove[]>, row: { customerId: string; clinicId: string | null; customer?: { clinicId: string | null } | null }, at: Date): string | null {
  return clinicAt(moves.get(row.customerId), at, row.clinicId ?? row.customer?.clinicId ?? null);
}

/** When each charge's refunds happened (refunds RevOS made, and ones the processor reported). */
export async function refundTimelines(charges: { id: string; amountCents: number; refundedCents: number; createdAt: Date }[]): Promise<Map<string, RefundStep[]>> {
  const byId = new Map(charges.filter((c) => c.refundedCents > 0).map((c) => [c.id, c]));
  const out = new Map<string, RefundStep[]>();
  if (!byId.size) return out;
  const logged = new Map<string, { at: Date; totalRefundedCents: number | null; refundedAmount: number | null; fromScan?: boolean }[]>();
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  for (const part of chunks([...byId.keys()])) {
    const rows = await prisma.auditLog.findMany({
      where: { targetType: "Charge", targetId: { in: part }, action: { in: ["charge.refund", "charge.refunded.webhook", "fortis_scan.record_refund"] } },
      select: { targetId: true, action: true, createdAt: true, metadata: true },
    });
    for (const a of rows) {
      const ch = a.targetId ? byId.get(a.targetId) : undefined;
      const m = parse(a.metadata);
      if (!ch || !m) continue;
      // The webhook carries the processor's refunded total (or says it's all refunded).
      const webhook = a.action === "charge.refunded.webhook";
      const total = webhook ? (m.fullRefund === true ? ch.amountCents : num(m.refundedCents)) : num(m.totalRefundedCents);
      // A refund recorded later from the unmatched-payments scan is dated when
      // Fortis made it, so its running total (from when it was recorded) can't be trusted.
      const fromScan = a.action === "fortis_scan.record_refund";
      const at = fromScan && typeof m.refundedAt === "string" ? new Date(m.refundedAt) : a.createdAt;
      logged.set(ch.id, [...(logged.get(ch.id) ?? []), { at, totalRefundedCents: total, refundedAmount: webhook ? null : num(m.refundedAmount), fromScan }]);
    }
  }
  for (const c of byId.values()) {
    const entries = logged.get(c.id) ?? [];
    // With a back-dated refund in the mix, totals recorded at the time are out of
    // order: build the steps from each refund's own amount instead.
    const amounts = entries.some((e) => e.fromScan) ? entries.map((e) => (e.refundedAmount != null ? { ...e, totalRefundedCents: null } : e)) : entries;
    out.set(c.id, refundSteps(c, amounts));
  }
  return out;
}

/**
 * What the clinic's revenue workbook imports already paid out: every day up to
 * `throughEnd` (Clinic.payoutsPaidThrough), but only the payments RevOS had
 * then. A charge dated on or before that day that settled after the import (a
 * hold captured, an ACH payment cleared, a backdated charge), or Care Credit
 * or a clinic-collected sale logged after it, wasn't in the workbook: the
 * next payout run takes it.
 */
export type WorkbookCoverage = {
  /** The end of the paid-through day (Central), or null when no import set one. */
  throughEnd: Date | null;
  /** Charges each import found paid on or before its paid-through day. */
  chargeIds: Set<string>;
  /** Imports that set a paid-through day: when they ran and through what day. */
  imports: { at: Date; throughEnd: Date }[];
};

const dayEnd = (day: Day) => periodBounds(day, day).to;

export async function workbookCoverage(clinicId: string): Promise<WorkbookCoverage> {
  const [clinic, imports] = await Promise.all([
    prisma.clinic.findUnique({ where: { id: clinicId }, select: { payoutsPaidThrough: true } }),
    prisma.paymentImport.findMany({ where: { clinicId, status: "applied" }, select: { createdAt: true, changesJson: true } }),
  ]);
  const out: WorkbookCoverage = {
    throughEnd: clinic?.payoutsPaidThrough ? dayEnd(clinic.payoutsPaidThrough.toISOString().slice(0, 10)) : null,
    chargeIds: new Set(),
    imports: [],
  };
  for (const imp of imports) {
    const c = parse(imp.changesJson) as { paidThrough?: { after?: Day } | null; coveredChargeIds?: unknown } | null;
    const after = c?.paidThrough?.after;
    if (!after) continue;
    out.imports.push({ at: imp.createdAt, throughEnd: dayEnd(after) });
    if (Array.isArray(c.coveredChargeIds)) for (const id of c.coveredChargeIds) if (typeof id === "string") out.chargeIds.add(id);
  }
  return out;
}

/** A charge dated on or before the workbook's paid-through day that the workbook didn't have. */
export const lateForWorkbook = (cov: WorkbookCoverage, ch: { id: string; createdAt: Date }): boolean =>
  !!cov.throughEnd && ch.createdAt < cov.throughEnd && !cov.chargeIds.has(ch.id);

/** Care Credit or a clinic-collected sale dated on or before the paid-through day, logged after the import that covered its day. */
export const loggedAfterWorkbook = (cov: WorkbookCoverage, row: { collectedOn: Date; createdAt: Date }): boolean =>
  !!cov.throughEnd && row.collectedOn < cov.throughEnd && !cov.imports.some((i) => row.collectedOn < i.throughEnd && row.createdAt <= i.at);
