/**
 * Implementor payroll, paid on the 1st and 15th: each implementor's
 * commission, once per sale, plus bonuses a person adds. The sale is the
 * patient's sale anchor (rules.ts pickSaleAnchors), the same payment whose
 * commission comes out of the clinic's due, so payroll and payouts agree.
 * Its line is keyed by patient (`commission:sale:<customerId>`, unique), so a
 * sale is paid once even when it was paid in installments or partly by Care
 * Credit. A run takes every sale not paid yet up to its last day (a hold
 * captured later is paid by the next run), never before the first payroll
 * run's start, and runs follow each other with no gaps. Sales from a
 * workbook import were paid in the workbook. Marking a run paid records it;
 * nothing is sent to anyone.
 */
import { Prisma } from "@prisma/client";
import { prisma } from "../prisma";
import { addDays, type Day } from "../call-center/time";
import { PayoutError } from "./errors";
import { NOT_RENEWAL, saleAnchorsFor } from "./anchors";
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

const IMPLEMENTOR = { select: { id: true, name: true, commissionCents: true } } as const;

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
  // Patients with a sale payment in range (the anchor itself may be earlier: then it's not this period's).
  const [charged, credited, outsidePaid] = await Promise.all([
    prisma.charge.findMany({ where: { status: { in: ["paid", "refunded"] }, createdAt: { gte: from, lt: to }, ...NOT_RENEWAL }, select: { customerId: true }, distinct: ["customerId"] }),
    prisma.careCredit.findMany({ where: { collectedOn: { gte: from, lt: to }, amountCents: { gt: 0 } }, select: { customerId: true }, distinct: ["customerId"] }),
    prisma.outsidePayment.findMany({ where: { collectedOn: { gte: from, lt: to }, amountCents: { gt: 0 } }, select: { customerId: true }, distinct: ["customerId"] }),
  ]);
  const anchors = await saleAnchorsFor([...charged, ...credited, ...outsidePaid].map((x) => x.customerId));
  const due = [...anchors.values()].filter((a) => inRange(a.at) && !a.imported);
  if (!due.length) return [];
  const [customers, outside, taken] = await Promise.all([
    prisma.customer.findMany({ where: { id: { in: due.map((a) => a.customerId) } }, select: { id: true, clinicId: true, implementor: IMPLEMENTOR } }),
    prisma.outsidePayment.findMany({ where: { id: { in: due.filter((a) => a.source === "outside").map((a) => a.id) } }, select: { id: true, clinicId: true, implementor: IMPLEMENTOR } }),
    prisma.payrollLine.findMany({
      where: { lineKey: { in: due.map((a) => saleKey(a.customerId)) }, ...(excludeRunId ? { runId: { not: excludeRunId } } : {}) },
      select: { lineKey: true },
    }),
  ]);
  const takenKeys = new Set(taken.map((t) => t.lineKey));
  const customerById = new Map(customers.map((c) => [c.id, c]));
  const outsideById = new Map(outside.map((o) => [o.id, o]));
  const out: CommissionDraft[] = [];
  for (const a of due) {
    const key = saleKey(a.customerId);
    const cust = customerById.get(a.customerId);
    const op = a.source === "outside" ? outsideById.get(a.id) : null;
    const imp = a.source === "outside" ? op?.implementor : cust?.implementor;
    if (!imp || takenKeys.has(key) || imp.commissionCents <= 0) continue;
    out.push({
      lineKey: key,
      implementorId: imp.id,
      implementorName: imp.name,
      chargeId: a.source === "charge" ? a.id : null,
      careCreditId: a.source === "carecredit" ? a.id : null,
      outsidePaymentId: a.source === "outside" ? a.id : null,
      customerId: a.customerId,
      clinicId: op?.clinicId ?? cust?.clinicId ?? null,
      amountCents: imp.commissionCents,
      occurredOn: a.at,
    });
  }
  return out.sort((a, b) => a.occurredOn.getTime() - b.occurredOn.getTime());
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
