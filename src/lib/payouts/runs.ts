/**
 * Payout runs: one statement per clinic and period that reproduces Lisa's
 * check, line by line. A draft is recomputed from the source rows until it's
 * settled; then its lines are frozen and every payment on it is spoken for
 * (PayoutLine.lineKey is unique), so nothing is ever paid out twice:
 *  - positive total → "paid": a ClinicPayout is recorded (no money moves);
 *  - negative total → "invoiced": the clinic owes RevOS, a ClinicInvoice is made;
 *  - zero → "closed".
 * A refund on a charge an earlier run already paid becomes a refund line on
 * the next run.
 */
import { Prisma } from "@prisma/client";
import { prisma } from "../prisma";
import { addDays, type Day } from "../call-center/time";
import { PayoutError } from "./errors";
import { nextInvoiceNumber } from "./invoices";
import { commissionOf, shareConfigFor, SHARE_SELECT } from "./ledger";
import {
  automationsFeeDays,
  automationsLine,
  centralDay,
  chargeLine,
  dayOf,
  dayToDate,
  isOutsideMethod,
  outsideLine,
  periodBounds,
  refundLine,
  sumLines,
  type PayoutLineDraft,
} from "./rules";

export { PayoutError };

export const SETTLED = ["paid", "invoiced", "closed"] as const;

const IMPLEMENTOR = { select: { id: true, name: true, commissionCents: true } } as const;

/**
 * The lines a run for this clinic and period should hold right now: the
 * period's payments that no other run has, plus refunds on charges other runs
 * already paid.
 */
export async function computeRunLines(clinicId: string, first: Day, last: Day, excludeRunId: string | null, now: Date = new Date()): Promise<PayoutLineDraft[]> {
  const cfg = await shareConfigFor(clinicId);
  const { from, to } = periodBounds(first, last);
  const otherRuns = { run: { clinicId, ...(excludeRunId ? { id: { not: excludeRunId } } : {}) } };

  const [charges, careCredits, outside, periods, taken] = await Promise.all([
    prisma.charge.findMany({
      where: { clinicId, status: { in: ["paid", "refunded"] }, createdAt: { gte: from, lt: to } },
      select: { id: true, customerId: true, amountCents: true, refundedCents: true, description: true, createdAt: true, customer: { select: { implementor: IMPLEMENTOR } } },
    }),
    prisma.careCredit.findMany({
      where: { clinicId, collectedOn: { gte: from, lt: to } },
      select: { id: true, customerId: true, amountCents: true, collectedOn: true, customer: { select: { implementor: IMPLEMENTOR } } },
    }),
    prisma.outsidePayment.findMany({
      where: { clinicId, collectedOn: { gte: from, lt: to } },
      select: { id: true, customerId: true, amountCents: true, collectedOn: true, method: true, implementor: IMPLEMENTOR },
    }),
    prisma.clinicAutomationsPeriod.findMany({ where: { clinicId } }),
    // What other runs of this clinic already hold.
    prisma.payoutLine.findMany({
      where: otherRuns,
      select: { lineKey: true, chargeId: true, careCreditId: true, outsidePaymentId: true, refundedCentsSnapshot: true, run: { select: { status: true } } },
    }),
  ]);

  const takenKeys = new Set(taken.map((t) => t.lineKey));
  const takenCharges = new Set(taken.flatMap((t) => (t.chargeId ? [t.chargeId] : [])));
  // Refunds since a charge was paid out count from what a SETTLED run paid; a
  // charge still on another draft picks its refunds up when that draft is recomputed.
  const inOtherDraft = new Set(taken.flatMap((t) => (t.chargeId && t.run.status === "draft" ? [t.chargeId] : [])));
  const chargeBaseline = new Map<string, number>(); // charge id → refunds already accounted for
  for (const t of taken) {
    if (!t.chargeId || t.run.status === "draft" || inOtherDraft.has(t.chargeId)) continue;
    chargeBaseline.set(t.chargeId, Math.max(chargeBaseline.get(t.chargeId) ?? 0, t.refundedCentsSnapshot));
  }
  const takenCareCredits = new Set(taken.flatMap((t) => (t.careCreditId ? [t.careCreditId] : [])));
  const takenOutside = new Set(taken.flatMap((t) => (t.outsidePaymentId ? [t.outsidePaymentId] : [])));

  const lines: PayoutLineDraft[] = [];
  for (const ch of charges) {
    if (takenCharges.has(ch.id)) continue; // on another run; refunds since are handled below
    const line = chargeLine(ch, cfg, commissionOf(ch.customer.implementor));
    if (line.grossCents === 0 && line.netCents === 0) continue;
    lines.push(line);
  }

  // Refunds since another run paid a charge (any period: the next run picks them up).
  if (chargeBaseline.size > 0) {
    const refunded = await prisma.charge.findMany({
      where: { clinicId, refundedCents: { gt: 0 } },
      select: { id: true, customerId: true, amountCents: true, refundedCents: true, description: true, createdAt: true, customer: { select: { implementor: IMPLEMENTOR } } },
    });
    const refundDay = now < to ? now : new Date(to.getTime() - 1);
    for (const ch of refunded) {
      const baseline = chargeBaseline.get(ch.id);
      if (baseline === undefined || ch.refundedCents <= baseline) continue;
      const line = refundLine(ch, cfg, commissionOf(ch.customer.implementor), baseline, refundDay);
      if (line && !takenKeys.has(line.lineKey)) lines.push(line);
    }
  }

  for (const cc of careCredits) {
    if (takenCareCredits.has(cc.id)) continue;
    lines.push(outsideLine({ id: cc.id, customerId: cc.customerId, amountCents: cc.amountCents, collectedOn: cc.collectedOn, method: "care_credit" }, cfg, commissionOf(cc.customer.implementor)));
  }
  for (const op of outside) {
    if (takenOutside.has(op.id) || !isOutsideMethod(op.method)) continue;
    lines.push(outsideLine({ id: op.id, customerId: op.customerId, amountCents: op.amountCents, collectedOn: op.collectedOn, method: op.method }, cfg, commissionOf(op.implementor)));
  }

  const today = centralDay(now);
  const through = last < today ? last : today;
  for (const p of periods) {
    for (const day of automationsFeeDays(p, through)) {
      if (day < first) continue;
      const line = automationsLine(p, day);
      if (!takenKeys.has(line.lineKey)) lines.push(line);
    }
  }
  lines.sort((a, b) => a.occurredOn.getTime() - b.occurredOn.getTime());
  return lines;
}

const toRow = (runId: string, l: PayoutLineDraft): Prisma.PayoutLineCreateManyInput => ({ runId, ...l });

function isUnique(e: unknown): boolean {
  return e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002";
}

/** A new draft run. Periods of one clinic never overlap. */
export async function createRun(input: { clinicId: string; first: Day; last: Day; actorId: string; note?: string | null; now?: Date }) {
  const now = input.now ?? new Date();
  if (input.last < input.first) throw new PayoutError("The period ends before it starts.");
  if (input.last >= centralDay(now)) throw new PayoutError("A payout run can only cover days that are over. End it yesterday or earlier.");
  const clinic = await prisma.clinic.findUnique({ where: { id: input.clinicId }, select: { id: true, ...SHARE_SELECT } });
  if (!clinic) throw new PayoutError("Clinic not found.", 404);
  const overlap = await prisma.payoutRun.findFirst({
    where: { clinicId: input.clinicId, periodStart: { lte: dayToDate(input.last) }, periodEnd: { gte: dayToDate(input.first) } },
    select: { periodStart: true, periodEnd: true },
  });
  if (overlap) {
    throw new PayoutError(`This clinic already has a run for ${dayOf(overlap.periodStart)} – ${dayOf(overlap.periodEnd)}. Pick days after it.`, 409);
  }
  const lines = await computeRunLines(input.clinicId, input.first, input.last, null, now);
  const totals = sumLines(lines);
  try {
    return await prisma.$transaction(async (tx) => {
      const run = await tx.payoutRun.create({
        data: {
          clinicId: input.clinicId,
          periodStart: dayToDate(input.first),
          periodEnd: dayToDate(input.last),
          totalCents: totals.netCents,
          ruleJson: JSON.stringify({
            revosDownPaymentSharePct: clinic.revosDownPaymentSharePct,
            revosRecurringShareCents: clinic.revosRecurringShareCents,
            implementorFee: "taken from the clinic's share",
          }),
          note: input.note?.trim() || null,
          createdById: input.actorId,
        },
      });
      if (lines.length) await tx.payoutLine.createMany({ data: lines.map((l) => toRow(run.id, l)) });
      return { run, lines: lines.length, totalCents: totals.netCents };
    });
  } catch (e) {
    if (isUnique(e)) throw new PayoutError("Another run just took some of these payments. Refresh and try again.", 409);
    throw e;
  }
}

/** Recompute a draft from the source rows (payments added, refunded or moved since). */
export async function refreshRun(runId: string, now: Date = new Date()) {
  const run = await prisma.payoutRun.findUnique({ where: { id: runId } });
  if (!run) throw new PayoutError("Payout run not found.", 404);
  if (run.status !== "draft") throw new PayoutError("Only a draft can be recomputed. Reopen it first.", 409);
  const lines = await computeRunLines(run.clinicId, dayOf(run.periodStart), dayOf(run.periodEnd), run.id, now);
  const total = sumLines(lines).netCents;
  try {
    await prisma.$transaction(async (tx) => {
      // Only if nobody settled it meanwhile.
      const still = await tx.payoutRun.updateMany({ where: { id: run.id, status: "draft" }, data: { totalCents: total } });
      if (still.count !== 1) throw new PayoutError("This run was just settled.", 409);
      await tx.payoutLine.deleteMany({ where: { runId: run.id } });
      if (lines.length) await tx.payoutLine.createMany({ data: lines.map((l) => toRow(run.id, l)) });
    });
  } catch (e) {
    if (isUnique(e)) throw new PayoutError("Another run just took some of these payments. Refresh and try again.", 409);
    throw e;
  }
  return { lines: lines.length, totalCents: total };
}

/**
 * Settle a draft. It's recomputed first; if the total isn't what the person
 * looked at, nothing is recorded and they're asked to look again.
 */
export async function settleRun(input: {
  runId: string;
  expectedTotalCents: number;
  paidOn: Day;
  dueOn?: Day | null;
  note?: string | null;
  actorId: string;
  now?: Date;
}) {
  const now = input.now ?? new Date();
  const { totalCents } = await refreshRun(input.runId, now);
  if (totalCents !== input.expectedTotalCents) {
    throw new PayoutError("The numbers changed since you opened this run. Look it over again before settling.", 409);
  }
  const run = await prisma.payoutRun.findUniqueOrThrow({ where: { id: input.runId } });
  const label = `${dayOf(run.periodStart)} – ${dayOf(run.periodEnd)}`;
  const note = input.note?.trim() || null;
  return prisma.$transaction(async (tx) => {
    if (totalCents > 0) {
      const payout = await tx.clinicPayout.create({
        data: {
          clinicId: run.clinicId,
          amountCents: totalCents,
          paidOn: dayToDate(input.paidOn),
          note: note ?? `Payout run ${label}`,
          createdById: input.actorId,
        },
      });
      const done = await tx.payoutRun.updateMany({
        where: { id: run.id, status: "draft" },
        data: { status: "paid", payoutId: payout.id, settledAt: now, settledById: input.actorId, note: note ?? run.note },
      });
      if (done.count !== 1) throw new PayoutError("This run was just settled.", 409);
      return { status: "paid" as const, payoutId: payout.id, invoiceId: null, totalCents };
    }
    if (totalCents < 0) {
      const number = await nextInvoiceNumber(tx, run.clinicId);
      const invoice = await tx.clinicInvoice.create({
        data: {
          clinicId: run.clinicId,
          number,
          issuedOn: dayToDate(input.paidOn),
          dueOn: input.dueOn ? dayToDate(input.dueOn) : dayToDate(addDays(input.paidOn, 14)),
          amountCents: -totalCents,
          kind: "Payout run",
          note: note ?? `Payout run ${label}: the clinic collected more than it was due.`,
          createdById: input.actorId,
        },
      });
      const done = await tx.payoutRun.updateMany({
        where: { id: run.id, status: "draft" },
        data: { status: "invoiced", invoiceId: invoice.id, settledAt: now, settledById: input.actorId, note: note ?? run.note },
      });
      if (done.count !== 1) throw new PayoutError("This run was just settled.", 409);
      return { status: "invoiced" as const, payoutId: null, invoiceId: invoice.id, totalCents };
    }
    const done = await tx.payoutRun.updateMany({
      where: { id: run.id, status: "draft" },
      data: { status: "closed", settledAt: now, settledById: input.actorId, note: note ?? run.note },
    });
    if (done.count !== 1) throw new PayoutError("This run was just settled.", 409);
    return { status: "closed" as const, payoutId: null, invoiceId: null, totalCents };
  });
}

/**
 * Back to draft, for a mistake: removes the payout it recorded, or its
 * invoice if nothing was paid on it yet.
 */
export async function reopenRun(runId: string) {
  return prisma.$transaction(async (tx) => {
    const run = await tx.payoutRun.findUnique({ where: { id: runId }, include: { invoice: { include: { payments: { select: { id: true } } } } } });
    if (!run) throw new PayoutError("Payout run not found.", 404);
    if (run.status === "draft") throw new PayoutError("This run is already a draft.", 409);
    if (run.invoice && run.invoice.payments.length > 0) {
      throw new PayoutError("The clinic already paid part of this run's invoice. Record a correction instead of reopening it.", 409);
    }
    await tx.payoutRun.update({ where: { id: run.id }, data: { status: "draft", payoutId: null, invoiceId: null, settledAt: null, settledById: null } });
    if (run.payoutId) await tx.clinicPayout.delete({ where: { id: run.payoutId } });
    if (run.invoiceId) await tx.clinicInvoice.delete({ where: { id: run.invoiceId } });
    return { clinicId: run.clinicId, removedPayoutId: run.payoutId, removedInvoiceId: run.invoiceId };
  });
}

/** Drafts only: settled runs are history. */
export async function deleteRun(runId: string) {
  const gone = await prisma.payoutRun.deleteMany({ where: { id: runId, status: "draft" } });
  if (gone.count !== 1) throw new PayoutError("Only a draft run can be deleted.", 409);
}

/** The first day a new run for this clinic should start: the day after its last run. */
export async function suggestedRunStart(clinicId: string): Promise<Day | null> {
  const last = await prisma.payoutRun.findFirst({ where: { clinicId }, orderBy: { periodEnd: "desc" }, select: { periodEnd: true } });
  return last ? addDays(dayOf(last.periodEnd), 1) : null;
}
