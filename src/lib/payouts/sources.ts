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
import { chargebackStepFor, chargebackTimeline, type CaseStatus, type ChargebackCase, type ChargebackTimeline } from "../disputes/chargeback-math";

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

/**
 * Each charge's chargeback history (disputes matched to it), keyed by charge
 * id; charges without a dispute aren't in the map. From the Dispute rows and
 * their status history: the status each case had when RevOS first saw it
 * (`dispute.received`) and each change since (`dispute.status_changed`),
 * never from the charge (../disputes/chargeback-math.ts).
 */
export async function chargebackTimelines(charges: { id: string; amountCents: number }[]): Promise<Map<string, ChargebackTimeline>> {
  const out = new Map<string, ChargebackTimeline>();
  if (!charges.length) return out;
  const byId = new Map(charges.map((c) => [c.id, c]));
  const cases: { id: string; chargeId: string | null; caseNumber: string; cycle: number; status: string; amountCents: number; receivedOn: Date | null; firstSeenAt: Date; statusChangedAt: Date; firstImport: boolean }[] = [];
  for (const part of chunks([...byId.keys()])) {
    cases.push(
      ...(await prisma.dispute.findMany({
        where: { chargeId: { in: part } },
        select: { id: true, chargeId: true, caseNumber: true, cycle: true, status: true, amountCents: true, receivedOn: true, firstSeenAt: true, statusChangedAt: true, firstImport: true },
      })),
    );
  }
  if (!cases.length) return out;
  const history = await disputeStatusHistory(cases);
  const of = new Map<string, ChargebackCase[]>();
  for (const c of cases) {
    if (!c.chargeId) continue;
    of.set(c.chargeId, [
      ...(of.get(c.chargeId) ?? []),
      { caseNumber: c.caseNumber, cycle: c.cycle, amountCents: c.amountCents, receivedOn: c.receivedOn, firstSeenAt: c.firstSeenAt, firstImport: !!c.firstImport, statuses: history.get(c.id) ?? [] },
    ]);
  }
  for (const [id, list] of of) {
    const ch = byId.get(id);
    if (ch) out.set(id, chargebackTimeline(list, ch.amountCents));
  }
  return out;
}

/**
 * Each case's statuses over time, oldest first: what it was when first seen,
 * then every change. A case with no audit rows (or none readable) has its
 * current status from when it was first seen.
 */
async function disputeStatusHistory(cases: { id: string; status: string; firstSeenAt: Date; statusChangedAt: Date }[]): Promise<Map<string, CaseStatus[]>> {
  const rows: { targetId: string | null; action: string; createdAt: Date; metadata: string | null }[] = [];
  for (const part of chunks(cases.map((c) => c.id))) {
    rows.push(
      ...(await prisma.auditLog.findMany({
        where: { targetType: "Dispute", targetId: { in: part }, action: { in: ["dispute.received", "dispute.status_changed"] } },
        select: { targetId: true, action: true, createdAt: true, metadata: true },
      })),
    );
  }
  const byCase = new Map<string, typeof rows>();
  for (const r of rows) if (r.targetId) byCase.set(r.targetId, [...(byCase.get(r.targetId) ?? []), r]);
  const out = new Map<string, CaseStatus[]>();
  for (const c of cases) {
    const own = (byCase.get(c.id) ?? []).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    const received = own.find((r) => r.action === "dispute.received");
    const changes = own.filter((r) => r.action === "dispute.status_changed").map((r) => ({ at: r.createdAt, m: parse(r.metadata) }));
    const first = (received && typeof parse(received.metadata)?.status === "string" ? (parse(received.metadata)!.status as string) : null) ?? (typeof changes[0]?.m?.from === "string" ? (changes[0].m!.from as string) : null) ?? c.status;
    const list: CaseStatus[] = [{ at: c.firstSeenAt, status: first }];
    for (const ch of changes) if (typeof ch.m?.to === "string") list.push({ at: ch.at, status: ch.m.to as string });
    // The row is the truth: a status with no audit row (one that failed to write) counts from when it changed.
    if (list[list.length - 1].status !== c.status) list.push({ at: c.statusChangedAt > list[list.length - 1].at ? c.statusChangedAt : list[list.length - 1].at, status: c.status });
    out.set(c.id, list);
  }
  return out;
}

/**
 * Words for chargeback lines (statements, the ledger, CSVs), by line key:
 * "Chargeback (case …)" when money went to the bank, "Chargeback reversed
 * (case …)" when it came back, and "Chargeback, refunded since (case …)"
 * for a refund made while it was charged back.
 */
export async function chargebackLineNotes(lines: { lineKey: string; kind: string; chargeId: string | null; occurredOn: Date; netCents: number; clinicShareCents?: number }[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const cb = lines.filter((l) => l.kind === "chargeback" && l.chargeId);
  if (!cb.length) return out;
  const amounts = new Map<string, number>();
  for (const part of chunks([...new Set(cb.map((l) => l.chargeId as string))])) {
    for (const c of await prisma.charge.findMany({ where: { id: { in: part } }, select: { id: true, amountCents: true } })) amounts.set(c.id, c.amountCents);
  }
  const timelines = await chargebackTimelines([...amounts].map(([id, amountCents]) => ({ id, amountCents })));
  for (const l of cb) {
    const step = chargebackStepFor(timelines.get(l.chargeId as string), l.lineKey, l.occurredOn);
    const c = step ? ` (case ${step.caseNumber})` : "";
    // Money to the bank, or back: by the line's sign, and what the history says then.
    out.set(l.lineKey, l.netCents < 0 ? `Chargeback${c}` : step && !step.out ? `Chargeback reversed${c}` : `Chargeback, refunded since${c}`);
  }
  return out;
}

/** Of these charges, the ones with a dispute matched to them. */
export async function disputedChargeIds(chargeIds: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  for (const part of chunks([...new Set(chargeIds)])) {
    for (const d of await prisma.dispute.findMany({ where: { chargeId: { in: part } }, select: { chargeId: true } })) if (d.chargeId) out.add(d.chargeId);
  }
  return out;
}

/** When each charge's refunds happened (refunds RevOS made, and ones the processor reported). */
export async function refundTimelines(charges: { id: string; amountCents: number; refundedCents: number; createdAt: Date }[]): Promise<Map<string, RefundStep[]>> {
  const byId = new Map(charges.filter((c) => c.refundedCents > 0).map((c) => [c.id, c]));
  const out = new Map<string, RefundStep[]>();
  if (!byId.size) return out;
  const logged = new Map<string, { at: Date; totalRefundedCents: number | null; refundedAmount: number | null; fromScan?: boolean; ref?: string }[]>();
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  for (const part of chunks([...byId.keys()])) {
    const rows = await prisma.auditLog.findMany({
      where: { targetType: "Charge", targetId: { in: part }, action: { in: ["charge.refund", "charge.refunded.webhook", "fortis_scan.record_refund"] } },
      select: { id: true, targetId: true, action: true, createdAt: true, metadata: true },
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
      logged.set(ch.id, [...(logged.get(ch.id) ?? []), { at, totalRefundedCents: total, refundedAmount: webhook ? null : num(m.refundedAmount), fromScan, ...(a.id ? { ref: a.id } : {}) }]);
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
