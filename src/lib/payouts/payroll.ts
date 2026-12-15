/**
 * Implementor payroll, paid on the 1st and 15th: each implementor's
 * commission on the sales in the pay period (the same sales whose commission
 * comes out of the clinic's due, rules.ts), plus bonuses a person adds. A
 * sale's commission is on one run only (PayrollLine.lineKey is unique).
 * Marking a run paid records it; nothing is sent to anyone.
 */
import { Prisma } from "@prisma/client";
import { prisma } from "../prisma";
import type { Day } from "../call-center/time";
import { PayoutError } from "./errors";
import { centralDay, dayToDate, periodBounds, RENEWAL_RE } from "./rules";
import { netChargeAmountCents } from "../reporting";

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

/** Commissions earned on sales in [first, last] (Central days) that no run has paid yet. */
export async function commissionLines(first: Day, last: Day, excludeRunId: string | null = null): Promise<CommissionDraft[]> {
  const { from, to } = periodBounds(first, last);
  const [charges, careCredits, outside, taken] = await Promise.all([
    prisma.charge.findMany({
      where: { status: { in: ["paid", "refunded"] }, createdAt: { gte: from, lt: to }, customer: { implementorId: { not: null } } },
      select: { id: true, clinicId: true, customerId: true, amountCents: true, refundedCents: true, description: true, createdAt: true, customer: { select: { implementor: IMPLEMENTOR } } },
    }),
    prisma.careCredit.findMany({
      where: { collectedOn: { gte: from, lt: to }, amountCents: { gt: 0 }, customer: { implementorId: { not: null } } },
      select: { id: true, clinicId: true, customerId: true, collectedOn: true, customer: { select: { implementor: IMPLEMENTOR } } },
    }),
    prisma.outsidePayment.findMany({
      where: { collectedOn: { gte: from, lt: to }, amountCents: { gt: 0 }, implementorId: { not: null } },
      select: { id: true, clinicId: true, customerId: true, collectedOn: true, implementor: IMPLEMENTOR },
    }),
    prisma.payrollLine.findMany({
      where: { lineKey: { not: null }, ...(excludeRunId ? { runId: { not: excludeRunId } } : {}) },
      select: { lineKey: true },
    }),
  ]);
  const takenKeys = new Set(taken.map((t) => t.lineKey));
  const out: CommissionDraft[] = [];
  const add = (d: CommissionDraft) => {
    if (!takenKeys.has(d.lineKey) && d.amountCents > 0) out.push(d);
  };
  for (const ch of charges) {
    const imp = ch.customer.implementor;
    if (!imp || RENEWAL_RE.test(ch.description ?? "") || netChargeAmountCents(ch.amountCents, ch.refundedCents) <= 0) continue;
    add({ lineKey: `commission:charge:${ch.id}`, implementorId: imp.id, implementorName: imp.name, chargeId: ch.id, outsidePaymentId: null, careCreditId: null, customerId: ch.customerId, clinicId: ch.clinicId, amountCents: imp.commissionCents, occurredOn: ch.createdAt });
  }
  for (const cc of careCredits) {
    const imp = cc.customer.implementor;
    if (!imp) continue;
    add({ lineKey: `commission:carecredit:${cc.id}`, implementorId: imp.id, implementorName: imp.name, chargeId: null, outsidePaymentId: null, careCreditId: cc.id, customerId: cc.customerId, clinicId: cc.clinicId, amountCents: imp.commissionCents, occurredOn: cc.collectedOn });
  }
  for (const op of outside) {
    const imp = op.implementor;
    if (!imp) continue;
    add({ lineKey: `commission:outside:${op.id}`, implementorId: imp.id, implementorName: imp.name, chargeId: null, outsidePaymentId: op.id, careCreditId: null, customerId: op.customerId, clinicId: op.clinicId, amountCents: imp.commissionCents, occurredOn: op.collectedOn });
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
  const gone = await prisma.payrollRun.deleteMany({ where: { id: runId, status: "draft" } });
  if (gone.count !== 1) throw new PayoutError("Only a draft payroll run can be deleted.", 409);
}
