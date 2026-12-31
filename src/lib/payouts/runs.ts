/**
 * Payout runs: one statement per clinic and period that reproduces Lisa's
 * check, line by line. A draft is recomputed from the source rows until it's
 * settled; then its lines are frozen and every payment on it is spoken for
 * (PayoutLine.lineKey is unique), so nothing is ever paid out twice:
 *  - positive total → "paid": a ClinicPayout is recorded (no money moves);
 *  - negative total → "invoiced": the clinic owes RevOS, a ClinicInvoice is made;
 *  - zero → "closed".
 * A refund on a charge an earlier run already paid becomes a refund line on
 * the next run; so does a chargeback (and its reversal), counted like a
 * refund (chargebackLines in rules.ts, docs/disputes.md).
 */
import { Prisma } from "@prisma/client";
import { prisma } from "../prisma";
import { addDays, type Day } from "../call-center/time";
import { PayoutError } from "./errors";
import { nextInvoiceNumber } from "./invoices";
import { assertSheetLinesCurrent, lockSheet, sheetLines } from "./sheet-server";
import { commissionStates } from "./commission";
import {
  chargebackTimelines,
  chunks,
  clinicMoves,
  disputedChargeIds,
  lateForWorkbook,
  loggedAfterWorkbook,
  nullableRowsMaybeAt,
  paidAt,
  PATIENT_CLINIC,
  refundTimelines,
  rowsMaybeAt,
  shareConfigFor,
  SHARE_SELECT,
  workbookCoverage,
} from "./sources";
import {
  automationsFeeDays,
  automationsLine,
  centralDay,
  chargebackLines,
  chargeLine,
  commissionLine,
  commissionMove,
  dayOf,
  dayToDate,
  isOutsideMethod,
  outsideLine,
  periodBounds,
  refundedBefore,
  refundLine,
  sumAmounts,
  sumLines,
  withCommission,
  withTakeBack,
  type ChargeIn,
  type ClinicMove,
  type PayoutLineDraft,
} from "./rules";

export { PayoutError };

export const SETTLED = ["paid", "invoiced", "closed"] as const;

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
  occurredOn: true,
  run: { select: { clinicId: true, status: true, periodStart: true, periodEnd: true } },
} as const;
type SavedLine = Prisma.PayoutLineGetPayload<{ select: typeof LINE_SELECT }>;

/**
 * The first day this clinic's runs take money from: its first run's start
 * (`first` for its first run), and never a day the revenue workbook already
 * paid out (Clinic.payoutsPaidThrough). Before it, a run only takes what the
 * workbook didn't have (sources.ts workbookCoverage).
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

const isPaymentLine = (l: PayoutLineDraft, a: { source: "charge" | "carecredit" | "outside"; id: string }) =>
  (a.source === "charge" && l.kind === "sale" && l.chargeId === a.id) ||
  (a.source === "carecredit" && l.kind === "outside" && l.careCreditId === a.id) ||
  (a.source === "outside" && l.kind === "outside" && l.outsidePaymentId === a.id);

export type RunLineOptions = {
  /**
   * For the clinic ledger (earnings, the clinic API, reports), not a run:
   * each sale at its full amount and each refund as its own line on the day
   * it happened, instead of the sale net of the period's refunds.
   */
  split?: boolean;
  /** Patients' moves between clinics, when the caller already read them (sources.ts clinicMoves). */
  moves?: Map<string, ClinicMove[]>;
};

/**
 * The lines a run for this clinic should hold right now. It takes every
 * payment no run has claimed yet (any clinic's run) that was paid on or
 * before the period's last day and on or after the clinic's floor (plus any
 * the revenue workbook didn't have), so a hold captured later, an ACH payment
 * that cleared later or a charge the reconciler backdated is paid by the next
 * run. A payment is the clinic's where the patient was when they paid, even if
 * they moved since. Refunds count as of the period's last day (a later one is
 * the next run's) and go to the clinic whose run paid the sale. A run that was
 * reopened keeps its sales as it had them when later runs already took refunds
 * on them. The commission is decided per patient (commission.ts,
 * rules.ts commissionMove). `exclude`: runs whose lines don't count (the run
 * being recomputed; the ledger passes the clinic's drafts).
 */
export async function computeRunLines(
  clinicId: string,
  first: Day,
  last: Day,
  exclude: string | string[] | null,
  now: Date = new Date(),
  opts: RunLineOptions = {},
): Promise<PayoutLineDraft[]> {
  const excluded = new Set(exclude == null ? [] : Array.isArray(exclude) ? exclude : [exclude]);
  const [cfg, floor, cov, moves] = await Promise.all([shareConfigFor(clinicId), clinicFloor(clinicId, first), workbookCoverage(clinicId), opts.moves ?? clinicMoves()]);
  const { from } = periodBounds(floor, floor);
  const { to } = periodBounds(first, last);
  const refundDay = now < to ? now : new Date(to.getTime() - 1);

  // The clinic's payments: saved with it, saved with no clinic for its patients,
  // and those of patients who moved away since (theirs from before the move).
  const maybeHere = nullableRowsMaybeAt(clinicId, moves);
  // From the floor, plus what's dated before the workbook's paid-through day (only what it didn't have is kept).
  const dated = (field: "createdAt" | "collectedOn") =>
    cov.throughEnd ? { OR: [{ [field]: { gte: from, lt: to } }, { [field]: { lt: cov.throughEnd < to ? cov.throughEnd : to } }] } : { [field]: { gte: from, lt: to } };
  const chargeSelect = { id: true, customerId: true, clinicId: true, amountCents: true, refundedCents: true, description: true, createdAt: true, ...PATIENT_CLINIC } as const;
  const [foundCharges, foundCareCredits, foundOutside, periods, paidHere] = await Promise.all([
    prisma.charge.findMany({ where: { status: { in: ["paid", "refunded"] }, AND: [maybeHere, dated("createdAt")] }, select: chargeSelect }),
    // Rows from a workbook import were settled in the workbook (its checks and invoices).
    prisma.careCredit.findMany({
      where: { importBatchId: null, AND: [maybeHere, dated("collectedOn")] },
      select: { id: true, customerId: true, clinicId: true, amountCents: true, collectedOn: true, createdAt: true, ...PATIENT_CLINIC },
    }),
    prisma.outsidePayment.findMany({
      where: { importBatchId: null, AND: [rowsMaybeAt(clinicId, moves), dated("collectedOn")] },
      select: { id: true, customerId: true, clinicId: true, amountCents: true, collectedOn: true, createdAt: true, method: true },
    }),
    prisma.clinicAutomationsPeriod.findMany({ where: { clinicId } }),
    // Sales this clinic's runs paid: refunds on them come back here, wherever the patient is now.
    prisma.payoutLine.findMany({ where: { run: { clinicId }, kind: { in: ["sale", "renewal"] }, chargeId: { not: null } }, select: { chargeId: true }, distinct: ["chargeId"] }),
  ]);
  const mine = <T extends { customerId: string; clinicId: string | null; customer?: { clinicId: string | null } | null }>(rows: T[], at: (r: T) => Date, late: (r: T) => boolean) =>
    rows.filter((r) => paidAt(moves, r, at(r)) === clinicId && (at(r) >= from || late(r)));
  const charges = mine(foundCharges, (c) => c.createdAt, (c) => lateForWorkbook(cov, c));
  const careCredits = mine(foundCareCredits, (c) => c.collectedOn, (c) => loggedAfterWorkbook(cov, c));
  const outside = mine(foundOutside, (o) => o.collectedOn, (o) => loggedAfterWorkbook(cov, o));

  const candidates = new Set(charges.map((c) => c.id));
  const refunded: typeof foundCharges = [];
  const paidEarlier = paidHere.flatMap((l) => (l.chargeId && !candidates.has(l.chargeId) ? [l.chargeId] : []));
  // Sales this clinic's runs paid that were refunded or charged back since.
  const disputed = await disputedChargeIds(paidEarlier);
  for (const part of chunks(paidEarlier)) {
    refunded.push(
      ...(await prisma.charge.findMany({
        where: { id: { in: part }, status: { in: ["paid", "refunded"] }, OR: [{ refundedCents: { gt: 0 } }, { id: { in: part.filter((id) => disputed.has(id)) } }] },
        select: chargeSelect,
      })),
    );
  }

  // Lines any run already holds for these payments (only these: never all earlier lines).
  const byId = new Map([...refunded, ...charges].map((c) => [c.id, c]));
  const saved: SavedLine[] = [];
  for (const part of chunks([...byId.keys()])) saved.push(...(await prisma.payoutLine.findMany({ where: { chargeId: { in: part } }, select: LINE_SELECT })));
  for (const part of chunks(careCredits.map((c) => c.id))) saved.push(...(await prisma.payoutLine.findMany({ where: { careCreditId: { in: part } }, select: LINE_SELECT })));
  for (const part of chunks(outside.map((o) => o.id))) saved.push(...(await prisma.payoutLine.findMany({ where: { outsidePaymentId: { in: part } }, select: LINE_SELECT })));
  if (periods.length) saved.push(...(await prisma.payoutLine.findMany({ where: { automationsPeriodId: { in: periods.map((p) => p.id) } }, select: LINE_SELECT })));
  const others = saved.filter((l) => !excluded.has(l.runId));
  const takenKeys = new Set(others.map((l) => l.lineKey));
  const linesOf = new Map<string, { mine: SavedLine[]; others: SavedLine[] }>();
  for (const l of saved) {
    if (!l.chargeId) continue;
    const e = linesOf.get(l.chargeId) ?? { mine: [], others: [] };
    (excluded.has(l.runId) ? e.mine : e.others).push(l);
    linesOf.set(l.chargeId, e);
  }
  const takenCareCredits = new Set(others.flatMap((l) => (l.careCreditId ? [l.careCreditId] : [])));
  const takenOutside = new Set(others.flatMap((l) => (l.outsidePaymentId ? [l.outsidePaymentId] : [])));

  const steps = await refundTimelines([...byId.values()]);
  const chargebacks = await chargebackTimelines([...byId.values()]);
  const refundedBy = (ch: ChargeIn) => refundedBefore(steps.get(ch.id) ?? [], to);
  const isSale = (l: SavedLine) => l.kind === "sale" || l.kind === "renewal";
  // Chargeback lines are their own (below): refunds never count them.
  const notChargeback = (ls: SavedLine[]) => ls.filter((l) => l.kind !== "chargeback");
  const maxSnap = (ls: SavedLine[]) => ls.reduce((m, l) => Math.max(m, l.refundedCentsSnapshot), 0);
  /** Refund lines taking the charge from `fromCents` to `toCents` refunded: one (dated at the last refund), or one per refund when split. */
  const refundsOf = (ch: ChargeIn, before: Parameters<typeof refundLine>[2], fromCents: number, toCents: number): PayoutLineDraft[] => {
    const these = (steps.get(ch.id) ?? []).filter((s) => s.to > fromCents && s.from < toCents);
    if (!opts.split) {
      const line = refundLine(ch, cfg, before, these.length ? these[these.length - 1].at : refundDay, toCents);
      return line && !takenKeys.has(line.lineKey) ? [line] : [];
    }
    const out: PayoutLineDraft[] = [];
    let b = before;
    for (const s of these) {
      const line = refundLine(ch, cfg, b, s.at, Math.min(s.to, toCents));
      if (!line) continue;
      out.push(line);
      b = sumAmounts([b, line]);
    }
    return out;
  };

  const lines: PayoutLineDraft[] = [];
  for (const ch of byId.values()) {
    const { mine: here, others: elsewhere } = linesOf.get(ch.id) ?? { mine: [], others: [] };
    const target = refundedBy(ch);
    const paidBy = elsewhere.find(isSale);
    if (paidBy) {
      // Another run paid the sale: refunds since go to the clinic it paid. A
      // charge still on another draft gets its refunds when that draft is recomputed.
      if (elsewhere.some((l) => l.run.status === "draft")) continue;
      const snap = maxSnap(elsewhere);
      if (paidBy.run.clinicId !== clinicId || target <= snap) continue;
      lines.push(...refundsOf(ch, sumAmounts(notChargeback(elsewhere)), snap, target));
      continue;
    }
    if (!candidates.has(ch.id)) continue;
    const laterRefunds = elsewhere.filter((l) => l.kind === "refund");
    if (laterRefunds.length) {
      // Reopened: later runs took refunds on this sale. Keep it as this run had it.
      const mySale = here.find(isSale);
      const sale = chargeLine(ch, cfg, savedCommission(mySale), mySale?.refundedCentsSnapshot ?? 0);
      lines.push(sale);
      const snap = maxSnap(laterRefunds);
      if (target > snap) lines.push(...refundsOf(ch, sumAmounts([sale, ...laterRefunds]), snap, target));
      continue;
    }
    if (opts.split) {
      const sale = chargeLine(ch, cfg, null, 0);
      lines.push(sale, ...refundsOf(ch, sale, 0, target));
      continue;
    }
    const line = chargeLine(ch, cfg, null, target);
    if (line.grossCents === 0 && line.netCents === 0) continue; // fully refunded within the period
    lines.push(line);
  }

  // Chargebacks, counted like refunds: on the run that pays the sale, or
  // (paid already) the next run of the clinic whose run paid it. Each run
  // reconciles: what the history takes as of its last day less what earlier
  // runs took (rules.ts chargebackLines). A run reopened after a later run
  // took chargeback lines for the charge keeps its own as they were (as the
  // refund "Reopened" branch does), so it never absorbs the later run's.
  const periodFrom = periodBounds(first, first).from;
  for (const ch of byId.values()) {
    const t = chargebacks.get(ch.id);
    if (!t) continue;
    const { mine: here, others: elsewhere } = linesOf.get(ch.id) ?? { mine: [], others: [] };
    const paidBy = elsewhere.find(isSale);
    if (paidBy) {
      if (elsewhere.some((l) => l.run.status === "draft") || paidBy.run.clinicId !== clinicId) continue;
    } else if (!candidates.has(ch.id)) continue;
    const cbLines = elsewhere.filter((l) => l.kind === "chargeback");
    const later = cbLines.filter((l) => dayOf(l.run.periodStart) > last);
    if (later.length && !opts.split) {
      for (const own of here.filter((l) => l.kind === "chargeback")) lines.push(keptChargeback(own, ch.customerId));
      continue;
    }
    const earlier = cbLines.filter((l) => dayOf(l.run.periodEnd) < first);
    let seq = cbLines.length + 1;
    while (takenKeys.has(`chargeback:${ch.id}:fix:${seq}`)) seq++;
    for (const line of chargebackLines(ch, cfg, t, steps.get(ch.id) ?? [], to, { booked: sumAmounts(earlier), seq, ...(opts.split ? { split: { from: periodFrom } } : {}) })) {
      lines.push(line);
    }
  }

  for (const cc of careCredits) {
    if (takenCareCredits.has(cc.id)) continue;
    lines.push(outsideLine({ id: cc.id, customerId: cc.customerId, amountCents: cc.amountCents, collectedOn: cc.collectedOn, method: "care_credit" }, cfg, null));
  }
  for (const op of outside) {
    if (takenOutside.has(op.id) || !isOutsideMethod(op.method)) continue;
    lines.push(outsideLine({ id: op.id, customerId: op.customerId, amountCents: op.amountCents, collectedOn: op.collectedOn, method: op.method }, cfg, null));
  }

  // The commission, per patient: everyone on this run, and everyone this
  // clinic's runs paid before (a commission may be due late, or come back).
  const before = await prisma.payoutLine.findMany({
    where: { run: { clinicId }, customerId: { not: null }, kind: { in: ["sale", "outside", "commission"] } },
    select: { customerId: true },
    distinct: ["customerId"],
  });
  const patients = new Set([...lines.flatMap((l) => (l.customerId ? [l.customerId] : [])), ...before.flatMap((l) => (l.customerId ? [l.customerId] : []))]);
  const states = await commissionStates(patients, { excludeRunIds: excluded });
  for (const [customerId, state] of states) {
    // A reopened run's kept sale already carries what it took.
    const kept = lines.reduce((s, l) => s + (l.customerId === customerId ? l.implementorFeeCents : 0), 0);
    const s = kept ? { ...state, dockedCents: state.dockedCents + kept, dockedClinicId: state.dockedClinicId ?? clinicId } : state;
    const anchorAt = s.anchor ? lines.findIndex((l) => l.customerId === customerId && isPaymentLine(l, s.anchor!)) : -1;
    const move = commissionMove(s, clinicId, anchorAt >= 0);
    if (!move) continue;
    if (move.kind === "dock" && move.on === "anchor") {
      lines[anchorAt] = withCommission(lines[anchorAt], move);
      continue;
    }
    if (move.kind === "take_back") {
      // On the refund (or chargeback, which counts like one) that left no sale money, when it's on this run.
      const refundAt = lines.reduce((best, l, i) => (l.customerId === customerId && (l.kind === "refund" || (l.kind === "chargeback" && l.netCents < 0)) && (best < 0 || l.occurredOn >= lines[best].occurredOn) ? i : best), -1);
      if (refundAt >= 0) {
        lines[refundAt] = withTakeBack(lines[refundAt], move);
        continue;
      }
    }
    lines.push(commissionLine(customerId, move, move.kind === "dock" && s.anchor ? s.anchor.at : refundDay, s.commissionSeq + 1));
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
  // The payouts sheet: rows Lisa added and money columns that change the due (sheet.ts), each once.
  const sheet = await sheetLines(clinicId, to);
  if (sheet.length) {
    const held = await prisma.payoutLine.findMany({ where: { lineKey: { in: sheet.map((l) => l.lineKey) } }, select: { lineKey: true, runId: true } });
    const takenSheet = new Set(held.filter((h) => !excluded.has(h.runId)).map((h) => h.lineKey));
    for (const l of sheet) if (!takenSheet.has(l.lineKey)) lines.push(l);
  }
  lines.sort((a, b) => a.occurredOn.getTime() - b.occurredOn.getTime());
  return lines;
}

/**
 * A reopened run's own chargeback line, as it was. The commission it gave
 * back isn't kept: the commission is worked out again for the run (so it's
 * never given back twice).
 */
function keptChargeback(l: SavedLine, customerId: string): PayoutLineDraft {
  return {
    lineKey: l.lineKey,
    kind: "chargeback",
    chargeId: l.chargeId,
    outsidePaymentId: null,
    careCreditId: null,
    automationsPeriodId: null,
    customerId,
    implementorId: null,
    occurredOn: l.occurredOn,
    method: "revos",
    grossCents: l.grossCents,
    baseCents: l.baseCents,
    clinicShareCents: l.clinicShareCents,
    revosShareCents: l.revosShareCents,
    implementorFeeCents: 0,
    collectedByClinicCents: 0,
    deductionCents: 0,
    netCents: l.clinicShareCents,
    refundedCentsSnapshot: 0,
  };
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
    // The payouts sheet can't change while this settles, and its lines must still be what it says.
    await lockSheet(tx, run.clinicId);
    await assertSheetLinesCurrent(tx, run.id);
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
