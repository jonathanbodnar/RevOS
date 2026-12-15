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
import { saleAnchorsFor } from "./anchors";
import {
  automationsFeeDays,
  automationsLine,
  centralDay,
  chargeLine,
  dayOf,
  dayToDate,
  isAnchor,
  isOutsideMethod,
  outsideLine,
  periodBounds,
  refundLine,
  sumAmounts,
  sumLines,
  type PayoutLineDraft,
} from "./rules";

export { PayoutError };

export const SETTLED = ["paid", "invoiced", "closed"] as const;

const IMPLEMENTOR = { select: { id: true, name: true, commissionCents: true } } as const;
const CHUNK = 1000;
const chunks = <T,>(xs: T[]) => Array.from({ length: Math.ceil(xs.length / CHUNK) }, (_, i) => xs.slice(i * CHUNK, (i + 1) * CHUNK));

const LINE_SELECT = {
  runId: true,
  lineKey: true,
  kind: true,
  chargeId: true,
  careCreditId: true,
  outsidePaymentId: true,
  implementorId: true,
  refundedCentsSnapshot: true,
  grossCents: true,
  baseCents: true,
  clinicShareCents: true,
  revosShareCents: true,
  implementorFeeCents: true,
  netCents: true,
  run: { select: { clinicId: true, status: true } },
} as const;
type SavedLine = Prisma.PayoutLineGetPayload<{ select: typeof LINE_SELECT }>;

/**
 * The first day this clinic's runs take money from: its first run's start
 * (`first` for its first run), and never a day the revenue workbook already
 * paid out (Clinic.payoutsPaidThrough). Nothing before it is ever paid by a run.
 */
export async function clinicFloor(clinicId: string, first: Day): Promise<Day> {
  const [firstRun, clinic] = await Promise.all([
    prisma.payoutRun.findFirst({ where: { clinicId }, orderBy: { periodStart: "asc" }, select: { periodStart: true } }),
    prisma.clinic.findUnique({ where: { id: clinicId }, select: { payoutsPaidThrough: true } }),
  ]);
  let floor = firstRun ? dayOf(firstRun.periodStart) : first;
  const paidThrough = clinic?.payoutsPaidThrough ? dayOf(clinic.payoutsPaidThrough) : null;
  if (paidThrough && floor <= paidThrough) floor = addDays(paidThrough, 1);
  return floor;
}

const savedCommission = (l: SavedLine | undefined) =>
  l && l.implementorFeeCents > 0 && l.implementorId ? { implementorId: l.implementorId, cents: l.implementorFeeCents } : null;

/**
 * The lines a run for this clinic should hold right now. It takes every
 * payment no run has claimed yet (any clinic's run) that was paid on or
 * before the period's last day and on or after the clinic's floor, so a hold
 * captured later, an ACH payment that cleared later or a charge the
 * reconciler backdated is paid by the next run. Refunds are followed by
 * charge: a refund is taken back by the clinic whose run paid the sale, even
 * if the patient moved since. A run that was reopened keeps its sales as it
 * had them when later runs already took refunds on them.
 */
export async function computeRunLines(clinicId: string, first: Day, last: Day, excludeRunId: string | null, now: Date = new Date()): Promise<PayoutLineDraft[]> {
  const cfg = await shareConfigFor(clinicId);
  const floor = await clinicFloor(clinicId, first);
  const { from } = periodBounds(floor, floor);
  const { to } = periodBounds(first, last);
  const chargeSelect = { id: true, customerId: true, amountCents: true, refundedCents: true, description: true, createdAt: true, customer: { select: { implementor: IMPLEMENTOR } } } as const;

  const [charges, refunded, careCredits, outside, periods] = await Promise.all([
    prisma.charge.findMany({ where: { clinicId, status: { in: ["paid", "refunded"] }, createdAt: { gte: from, lt: to } }, select: chargeSelect }),
    // Refunds on charges some run already paid (any clinic's: patients move).
    prisma.charge.findMany({ where: { refundedCents: { gt: 0 }, status: { in: ["paid", "refunded"] } }, select: chargeSelect }),
    // Rows from a workbook import were settled in the workbook (its checks and invoices).
    prisma.careCredit.findMany({
      where: { clinicId, importBatchId: null, collectedOn: { gte: from, lt: to } },
      select: { id: true, customerId: true, amountCents: true, collectedOn: true, customer: { select: { implementor: IMPLEMENTOR } } },
    }),
    prisma.outsidePayment.findMany({
      where: { clinicId, importBatchId: null, collectedOn: { gte: from, lt: to } },
      select: { id: true, customerId: true, amountCents: true, collectedOn: true, method: true, implementor: IMPLEMENTOR },
    }),
    prisma.clinicAutomationsPeriod.findMany({ where: { clinicId } }),
  ]);

  // Lines any run already holds for these payments (only these: never all earlier lines).
  const byId = new Map([...refunded, ...charges].map((c) => [c.id, c]));
  const saved: SavedLine[] = [];
  for (const part of chunks([...byId.keys()])) saved.push(...(await prisma.payoutLine.findMany({ where: { chargeId: { in: part } }, select: LINE_SELECT })));
  for (const part of chunks(careCredits.map((c) => c.id))) saved.push(...(await prisma.payoutLine.findMany({ where: { careCreditId: { in: part } }, select: LINE_SELECT })));
  for (const part of chunks(outside.map((o) => o.id))) saved.push(...(await prisma.payoutLine.findMany({ where: { outsidePaymentId: { in: part } }, select: LINE_SELECT })));
  if (periods.length) saved.push(...(await prisma.payoutLine.findMany({ where: { automationsPeriodId: { in: periods.map((p) => p.id) } }, select: LINE_SELECT })));
  const others = saved.filter((l) => l.runId !== excludeRunId);
  const takenKeys = new Set(others.map((l) => l.lineKey));
  const linesOf = new Map<string, { mine: SavedLine[]; others: SavedLine[] }>();
  for (const l of saved) {
    if (!l.chargeId) continue;
    const e = linesOf.get(l.chargeId) ?? { mine: [], others: [] };
    (l.runId === excludeRunId ? e.mine : e.others).push(l);
    linesOf.set(l.chargeId, e);
  }
  const takenCareCredits = new Set(others.flatMap((l) => (l.careCreditId ? [l.careCreditId] : [])));
  const takenOutside = new Set(others.flatMap((l) => (l.outsidePaymentId ? [l.outsidePaymentId] : [])));

  const anchors = await saleAnchorsFor([...charges.map((c) => c.customerId), ...careCredits.map((c) => c.customerId), ...outside.map((o) => o.customerId)]);
  const candidates = new Set(charges.map((c) => c.id));
  const refundDay = now < to ? now : new Date(to.getTime() - 1);
  const isSale = (l: SavedLine) => l.kind === "sale" || l.kind === "renewal";
  const maxSnap = (ls: SavedLine[]) => ls.reduce((m, l) => Math.max(m, l.refundedCentsSnapshot), 0);

  const lines: PayoutLineDraft[] = [];
  for (const ch of byId.values()) {
    const { mine, others: elsewhere } = linesOf.get(ch.id) ?? { mine: [], others: [] };
    const paidBy = elsewhere.find(isSale);
    if (paidBy) {
      // Another run paid the sale: refunds since go to the clinic it paid. A
      // charge still on another draft gets its refunds when that draft is recomputed.
      if (elsewhere.some((l) => l.run.status === "draft")) continue;
      if (paidBy.run.clinicId !== clinicId || ch.refundedCents <= maxSnap(elsewhere)) continue;
      const line = refundLine(ch, cfg, savedCommission(paidBy), sumAmounts(elsewhere), refundDay);
      if (line && !takenKeys.has(line.lineKey)) lines.push(line);
      continue;
    }
    if (!candidates.has(ch.id)) continue;
    const laterRefunds = elsewhere.filter((l) => l.kind === "refund");
    if (laterRefunds.length) {
      // Reopened: later runs took refunds on this sale. Keep it as this run had it.
      const mySale = mine.find(isSale);
      const sale = chargeLine(ch, cfg, savedCommission(mySale), mySale?.refundedCentsSnapshot ?? 0);
      lines.push(sale);
      if (ch.refundedCents > maxSnap(laterRefunds)) {
        const line = refundLine(ch, cfg, savedCommission(mySale), sumAmounts([sale, ...laterRefunds]), refundDay);
        if (line && !takenKeys.has(line.lineKey)) lines.push(line);
      }
      continue;
    }
    const commission = isAnchor(anchors, ch.customerId, "charge", ch.id) ? commissionOf(ch.customer.implementor) : null;
    const line = chargeLine(ch, cfg, commission);
    if (line.grossCents === 0 && line.netCents === 0) continue; // fully refunded before any run
    lines.push(line);
  }

  for (const cc of careCredits) {
    if (takenCareCredits.has(cc.id)) continue;
    const commission = isAnchor(anchors, cc.customerId, "carecredit", cc.id) ? commissionOf(cc.customer.implementor) : null;
    lines.push(outsideLine({ id: cc.id, customerId: cc.customerId, amountCents: cc.amountCents, collectedOn: cc.collectedOn, method: "care_credit" }, cfg, commission));
  }
  for (const op of outside) {
    if (takenOutside.has(op.id) || !isOutsideMethod(op.method)) continue;
    const commission = isAnchor(anchors, op.customerId, "outside", op.id) ? commissionOf(op.implementor) : null;
    lines.push(outsideLine({ id: op.id, customerId: op.customerId, amountCents: op.amountCents, collectedOn: op.collectedOn, method: op.method }, cfg, commission));
  }

  const today = centralDay(now);
  const through = last < today ? last : today;
  for (const p of periods) {
    for (const day of automationsFeeDays(p, through)) {
      if (day < floor) continue;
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
  const clinic = await prisma.clinic.findUnique({ where: { id: input.clinicId }, select: { id: true, payoutsPaidThrough: true, ...SHARE_SELECT } });
  if (!clinic) throw new PayoutError("Clinic not found.", 404);
  // No gaps: each run starts the day after the clinic's last one.
  const lastRun = await prisma.payoutRun.findFirst({ where: { clinicId: input.clinicId }, orderBy: { periodEnd: "desc" }, select: { periodEnd: true } });
  if (lastRun) {
    const next = addDays(dayOf(lastRun.periodEnd), 1);
    if (input.first !== next) throw new PayoutError(`This clinic's last run ended ${dayOf(lastRun.periodEnd)}, so the next one starts ${next}.`, 409);
  } else if (clinic.payoutsPaidThrough && input.first <= dayOf(clinic.payoutsPaidThrough)) {
    throw new PayoutError(`The revenue workbook already paid this clinic through ${dayOf(clinic.payoutsPaidThrough)}. Start on ${addDays(dayOf(clinic.payoutsPaidThrough), 1)} or later.`, 409);
  }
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

/** Drafts only (settled runs are history), and only the clinic's latest run, so no gap opens. */
export async function deleteRun(runId: string) {
  const run = await prisma.payoutRun.findUnique({ where: { id: runId }, select: { clinicId: true, periodEnd: true } });
  if (!run) throw new PayoutError("Payout run not found.", 404);
  const later = await prisma.payoutRun.count({ where: { clinicId: run.clinicId, periodEnd: { gt: run.periodEnd } } });
  if (later > 0) throw new PayoutError("Only the clinic's latest run can be deleted; later runs start after it.", 409);
  const gone = await prisma.payoutRun.deleteMany({ where: { id: runId, status: "draft" } });
  if (gone.count !== 1) throw new PayoutError("Only a draft run can be deleted.", 409);
}

/** The first day a new run for this clinic should start: the day after its last run (or after the workbook's paid-through day). */
export function nextRunStart(lastRunEnd: Date | null, paidThrough: Date | null, fallback: Day): Day {
  if (lastRunEnd) return addDays(dayOf(lastRunEnd), 1);
  if (paidThrough) return addDays(dayOf(paidThrough), 1);
  return fallback;
}
