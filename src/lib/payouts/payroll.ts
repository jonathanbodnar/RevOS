/**
 * Implementor payroll, paid on the 1st and 15th: each implementor's
 * commission, once per patient, plus bonuses a person adds. Who's owed what
 * comes from the same per-patient commission state payout runs use
 * (commission.ts), on the sale's first payment (rules.ts pickSaleAnchors), so
 * payroll and payouts agree: someone credited after a payout run settled is
 * paid by the next payroll run and docked on the clinic's next payout run.
 * "Already paid" is by patient (a commission line for that patient on any
 * other payroll run), so installments, Care Credit and a merge of duplicate
 * patients never pay it twice. A run takes every sale not paid yet up to its
 * last day (a hold captured later is paid by the next run), never before the
 * first payroll run's start, and runs follow each other with no gaps. Sales
 * the revenue workbook covered (imported, or paid on or before its
 * paid-through day when it was imported) were paid in the workbook. Marking a
 * run paid records it; nothing is sent to anyone.
 */
import { Prisma } from "@prisma/client";
import { prisma } from "../prisma";
import { addDays, type Day } from "../call-center/time";
import { PayoutError } from "./errors";
import { NOT_RENEWAL } from "./anchors";
import { commissionStates } from "./commission";
import { chunks, clinicMoves, lateForWorkbook, loggedAfterWorkbook, paidAt, PATIENT_CLINIC, workbookCoverage, type WorkbookCoverage } from "./sources";
import { centralDay, dayOf, dayToDate, periodBounds } from "./rules";

export type CommissionDraft = {
  lineKey: string;
  implementorId: string;
  implementorName: string;
  chargeId: string | null;
  outsidePaymentId: string | null;
  careCreditId: string | null;
  customerId: string;
  clinicId: string | null;
  amountCents: number;
  occurredOn: Date;
};

export const saleKey = (customerId: string) => `commission:sale:${customerId}`;

/** The first day payroll pays sales from: the first payroll run's start (`first` for the first run). */
async function payrollFloor(first: Day): Promise<Day> {
  const firstRun = await prisma.payrollRun.findFirst({ orderBy: { periodStart: "asc" }, select: { periodStart: true } });
  return firstRun ? dayOf(firstRun.periodStart) : first;
}

/** Commissions on sales up to `last` (Central days, from the payroll floor) that no other run has paid. */
export async function commissionLines(first: Day, last: Day, excludeRunId: string | null = null): Promise<CommissionDraft[]> {
  const floor = await payrollFloor(first);
  const { from } = periodBounds(floor, floor);
  const { to } = periodBounds(first, last);
  const inRange = (d: Date) => d >= from && d < to;
  // Patients with a sale payment in range (the first payment may be earlier: then it's not this period's).
  const [charged, credited, outsidePaid] = await Promise.all([
    prisma.charge.findMany({ where: { status: { in: ["paid", "refunded"] }, createdAt: { gte: from, lt: to }, ...NOT_RENEWAL }, select: { customerId: true }, distinct: ["customerId"] }),
    prisma.careCredit.findMany({ where: { collectedOn: { gte: from, lt: to }, amountCents: { gt: 0 } }, select: { customerId: true }, distinct: ["customerId"] }),
    prisma.outsidePayment.findMany({ where: { collectedOn: { gte: from, lt: to }, amountCents: { gt: 0 } }, select: { customerId: true }, distinct: ["customerId"] }),
  ]);
  const states = await commissionStates([...charged, ...credited, ...outsidePaid].map((x) => x.customerId), { excludePayrollRunId: excludeRunId });
  const due = [...states.values()].filter((s) => s.anchor && s.owed && inRange(s.anchor.at) && !s.payrollPaid);
  if (!due.length) return [];

  // Names, and the clinic the patient was at when they paid.
  const idsOf = (source: "charge" | "carecredit" | "outside") => due.flatMap((s) => (s.anchor!.source === source ? [s.anchor!.id] : []));
  const rowOf = new Map<string, { customerId: string; clinicId: string | null; createdAt: Date | null; customer?: { clinicId: string | null } | null }>();
  const names = new Map<string, string>();
  for (const part of chunks(idsOf("charge"))) {
    for (const c of await prisma.charge.findMany({ where: { id: { in: part } }, select: { id: true, customerId: true, clinicId: true, ...PATIENT_CLINIC } })) rowOf.set(c.id, { ...c, createdAt: null });
  }
  for (const part of chunks(idsOf("carecredit"))) {
    for (const c of await prisma.careCredit.findMany({ where: { id: { in: part } }, select: { id: true, customerId: true, clinicId: true, createdAt: true, ...PATIENT_CLINIC } })) rowOf.set(c.id, c);
  }
  for (const part of chunks(idsOf("outside"))) {
    for (const o of await prisma.outsidePayment.findMany({ where: { id: { in: part } }, select: { id: true, customerId: true, clinicId: true, createdAt: true } })) rowOf.set(o.id, o);
  }
  for (const part of chunks([...new Set(due.map((s) => s.owed!.implementorId))])) {
    for (const i of await prisma.implementor.findMany({ where: { id: { in: part } }, select: { id: true, name: true } })) names.set(i.id, i.name);
  }
  const moves = await clinicMoves();
  const clinicOf = (s: (typeof due)[number]) => {
    const row = rowOf.get(s.anchor!.id);
    return row ? paidAt(moves, row, s.anchor!.at) : null;
  };
  // A sale the revenue workbook covered had its commission paid there.
  const coverage = new Map<string, WorkbookCoverage>();
  for (const c of await prisma.clinic.findMany({ where: { payoutsPaidThrough: { not: null } }, select: { id: true } })) coverage.set(c.id, await workbookCoverage(c.id));
  const paidInWorkbook = (s: (typeof due)[number]) => {
    const clinicId = clinicOf(s);
    const cov = clinicId ? coverage.get(clinicId) : undefined;
    const a = s.anchor!;
    if (!cov?.throughEnd || a.at >= cov.throughEnd) return false;
    if (a.source === "charge") return !lateForWorkbook(cov, { id: a.id, createdAt: a.at });
    const createdAt = rowOf.get(a.id)?.createdAt;
    return !!createdAt && !loggedAfterWorkbook(cov, { collectedOn: a.at, createdAt });
  };

  return due
    .filter((s) => !paidInWorkbook(s))
    .map((s): CommissionDraft => {
      const a = s.anchor!;
      return {
        lineKey: saleKey(s.customerId),
        implementorId: s.owed!.implementorId,
        implementorName: names.get(s.owed!.implementorId) ?? "Implementor",
        chargeId: a.source === "charge" ? a.id : null,
        careCreditId: a.source === "carecredit" ? a.id : null,
        outsidePaymentId: a.source === "outside" ? a.id : null,
        customerId: s.customerId,
        clinicId: clinicOf(s),
        amountCents: s.owed!.cents,
        occurredOn: a.at,
      };
    })
    .sort((a, b) => a.occurredOn.getTime() - b.occurredOn.getTime());
}


const isUnique = (e: unknown) => e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002";

async function retotal(tx: Prisma.TransactionClient, runId: string) {
  const sum = await tx.payrollLine.aggregate({ where: { runId }, _sum: { amountCents: true } });
  await tx.payrollRun.update({ where: { id: runId }, data: { totalCents: sum._sum.amountCents ?? 0 } });
  return sum._sum.amountCents ?? 0;
}

export async function createPayrollRun(input: { first: Day; last: Day; payDate: Day; actorId: string; now?: Date }) {
  if (input.last < input.first) throw new PayoutError("The period ends before it starts.");
  if (input.last >= centralDay(input.now ?? new Date())) throw new PayoutError("A pay period can only cover days that are over.");
  // No gaps: each run starts the day after the last one.
  const lastRun = await prisma.payrollRun.findFirst({ orderBy: { periodEnd: "desc" }, select: { periodEnd: true } });
  if (lastRun && input.first !== addDays(dayOf(lastRun.periodEnd), 1)) {
    throw new PayoutError(`The last payroll run ended ${dayOf(lastRun.periodEnd)}, so the next one starts ${addDays(dayOf(lastRun.periodEnd), 1)}.`, 409);
  }
  const overlap = await prisma.payrollRun.findFirst({
    where: { periodStart: { lte: dayToDate(input.last) }, periodEnd: { gte: dayToDate(input.first) } },
    select: { id: true },
  });
  if (overlap) throw new PayoutError("Another payroll run already covers some of these days.", 409);
  const lines = await commissionLines(input.first, input.last);
  try {
    return await prisma.$transaction(async (tx) => {
      const run = await tx.payrollRun.create({
        data: { periodStart: dayToDate(input.first), periodEnd: dayToDate(input.last), payDate: dayToDate(input.payDate), createdById: input.actorId },
      });
      if (lines.length) await tx.payrollLine.createMany({ data: lines.map((l) => ({ ...l, runId: run.id, kind: "commission" })) });
      const totalCents = await retotal(tx, run.id);
      return { run, lines: lines.length, totalCents };
    });
  } catch (e) {
    if (isUnique(e)) throw new PayoutError("Another payroll run just took some of these sales. Try again.", 409);
    throw e;
  }
}

async function draftOrThrow(tx: Prisma.TransactionClient, runId: string) {
  const run = await tx.payrollRun.findUnique({ where: { id: runId } });
  if (!run) throw new PayoutError("Payroll run not found.", 404);
  if (run.status !== "draft") throw new PayoutError("This payroll run is already paid. Reopen it first.", 409);
  return run;
}

/** Recompute a draft's commissions (sales added or refunded since); bonuses stay. */
export async function refreshPayrollRun(runId: string) {
  const run = await prisma.payrollRun.findUnique({ where: { id: runId } });
  if (!run) throw new PayoutError("Payroll run not found.", 404);
  const first = run.periodStart.toISOString().slice(0, 10);
  const last = run.periodEnd.toISOString().slice(0, 10);
  const lines = await commissionLines(first, last, run.id);
  try {
    return await prisma.$transaction(async (tx) => {
      await draftOrThrow(tx, runId);
      await tx.payrollLine.deleteMany({ where: { runId, kind: "commission" } });
      if (lines.length) await tx.payrollLine.createMany({ data: lines.map((l) => ({ ...l, runId, kind: "commission" })) });
      return { lines: lines.length, totalCents: await retotal(tx, runId) };
    });
  } catch (e) {
    if (isUnique(e)) throw new PayoutError("Another payroll run just took some of these sales. Try again.", 409);
    throw e;
  }
}

export async function addBonus(input: { runId: string; implementorId: string; amountCents: number; note: string; actorId: string }) {
  if (input.amountCents <= 0) throw new PayoutError("Enter a bonus above $0.");
  const imp = await prisma.implementor.findUnique({ where: { id: input.implementorId }, select: { id: true, name: true } });
  if (!imp) throw new PayoutError("Implementor not found.", 404);
  return prisma.$transaction(async (tx) => {
    const run = await draftOrThrow(tx, input.runId);
    const line = await tx.payrollLine.create({
      data: {
        runId: run.id,
        implementorId: imp.id,
        implementorName: imp.name,
        kind: "bonus",
        amountCents: input.amountCents,
        occurredOn: run.payDate,
        note: input.note.trim() || null,
        createdById: input.actorId,
      },
    });
    return { lineId: line.id, totalCents: await retotal(tx, run.id) };
  });
}

export async function removeBonus(runId: string, lineId: string) {
  return prisma.$transaction(async (tx) => {
    await draftOrThrow(tx, runId);
    const gone = await tx.payrollLine.deleteMany({ where: { id: lineId, runId, kind: "bonus" } });
    if (gone.count !== 1) throw new PayoutError("Bonus not found.", 404);
    return { totalCents: await retotal(tx, runId) };
  });
}

/** Mark it paid, if the total is still what the person looked at. */
export async function payPayrollRun(input: { runId: string; expectedTotalCents: number; actorId: string; now?: Date }) {
  await refreshPayrollRun(input.runId);
  return prisma.$transaction(async (tx) => {
    const run = await draftOrThrow(tx, input.runId);
    if (run.totalCents !== input.expectedTotalCents) {
      throw new PayoutError("The numbers changed since you opened this run. Look it over again.", 409);
    }
    await tx.payrollRun.update({ where: { id: run.id }, data: { status: "paid", paidAt: input.now ?? new Date(), paidById: input.actorId } });
    return { totalCents: run.totalCents };
  });
}

export async function reopenPayrollRun(runId: string) {
  const done = await prisma.payrollRun.updateMany({ where: { id: runId, status: "paid" }, data: { status: "draft", paidAt: null, paidById: null } });
  if (done.count !== 1) throw new PayoutError("Only a paid run can be reopened.", 409);
}

export async function deletePayrollRun(runId: string) {
  const run = await prisma.payrollRun.findUnique({ where: { id: runId }, select: { periodEnd: true } });
  if (!run) throw new PayoutError("Payroll run not found.", 404);
  if ((await prisma.payrollRun.count({ where: { periodEnd: { gt: run.periodEnd } } })) > 0) {
    throw new PayoutError("Only the latest payroll run can be deleted; later runs start after it.", 409);
  }
  const gone = await prisma.payrollRun.deleteMany({ where: { id: runId, status: "draft" } });
  if (gone.count !== 1) throw new PayoutError("Only a draft payroll run can be deleted.", 409);
}
