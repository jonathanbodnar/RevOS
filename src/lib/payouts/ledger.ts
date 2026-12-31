/**
 * A clinic's money, line by line: clinic earnings, the clinic API, the admin
 * reports' clinic balances and the payouts page all read it. It's the payout
 * runs' own numbers, so they always agree:
 *  - a period a settled run covers shows that run's lines, as they were paid
 *    (late money a later run took counts on the later run's days), so a past
 *    month never changes after the fact;
 *  - after the last settled run, what the next run would hold (runs.ts
 *    computeRunLines), with each refund on the day it happened;
 *  - before the clinic's runs start (paid by the revenue workbook, or before
 *    its first run), the payments as they were, at their dates.
 * A payment is the clinic's where the patient was when they paid (or whose
 * run paid it), never just where the patient is now.
 */
import { prisma } from "../prisma";
import type { ClinicShareConfig } from "../reporting";
import { addDays, type Day } from "../call-center/time";
import { commissionStates } from "./commission";
import { computeRunLines, SETTLED } from "./runs";
import {
  chargebackLineNotes,
  chunks,
  clinicMoves,
  lateForWorkbook,
  loggedAfterWorkbook,
  nullableRowsMaybeAt,
  paidAt,
  PATIENT_CLINIC,
  personName,
  refundTimelines,
  rowsMaybeAt,
  shareConfigFor,
  workbookCoverage,
} from "./sources";
import {
  centralDay,
  chargeLine,
  clinicBalance,
  dayOf,
  isOutsideMethod,
  outsideLine,
  periodBounds,
  refundLine,
  sumAmounts,
  withCommission,
  type ClinicBalance,
  type ClinicMove,
  type PayoutLineDraft,
} from "./rules";

export { commissionOf, personName, SHARE_SELECT, shareConfigFor } from "./sources";
export { refundSteps, type RefundStep } from "./rules";

/** [from, to); null on a side means unbounded. */
export type LedgerWindow = { from: Date | null; to: Date | null };

/** A line plus where it counts and the labels pages show (never sent to Slack or logs). */
export type LedgerLine = PayoutLineDraft & {
  /** The day it counts toward: its own day, or the first day of the run that paid it when that run came later. */
  bookedOn: Date;
  /** The settled run it's on (null: not on one yet, or from before the clinic's runs). */
  runId: string | null;
  customerName: string | null;
  implementorName: string | null;
  description: string | null;
};

/** Before any clinic's runs: the ledger's "from the start". */
const EPOCH: Day = "2000-01-01";

const LINE_FIELDS = {
  runId: true,
  lineKey: true,
  kind: true,
  chargeId: true,
  outsidePaymentId: true,
  careCreditId: true,
  automationsPeriodId: true,
  customerId: true,
  implementorId: true,
  occurredOn: true,
  method: true,
  grossCents: true,
  baseCents: true,
  clinicShareCents: true,
  revosShareCents: true,
  implementorFeeCents: true,
  collectedByClinicCents: true,
  deductionCents: true,
  netCents: true,
  refundedCentsSnapshot: true,
} as const;

type Booked = PayoutLineDraft & { bookedOn: Date; runId: string | null };

/** What a page reading several clinics' ledgers reads once for all of them. */
export type LedgerShared = { moves?: Map<string, ClinicMove[]> };

/** Every line for a clinic that counts in the window, oldest first. `now` caps the Automations fee and the live part. */
export async function clinicLines(clinicId: string, window: LedgerWindow, now: Date = new Date(), shared: LedgerShared = {}): Promise<{ cfg: ClinicShareConfig; lines: LedgerLine[] }> {
  const [cfg, runs, clinic, moves] = await Promise.all([
    shareConfigFor(clinicId),
    prisma.payoutRun.findMany({ where: { clinicId }, select: { id: true, status: true, periodStart: true, periodEnd: true }, orderBy: { periodStart: "asc" } }),
    prisma.clinic.findUnique({ where: { id: clinicId }, select: { payoutsPaidThrough: true } }),
    shared.moves ?? clinicMoves(),
  ]);
  const settled = runs.filter((r) => (SETTLED as readonly string[]).includes(r.status));
  const drafts = runs.filter((r) => r.status === "draft").map((r) => r.id);
  // Where the clinic's runs start: its first run, never on a day the workbook paid.
  const paidThrough = clinic?.payoutsPaidThrough ? dayOf(clinic.payoutsPaidThrough) : null;
  let floor: Day | null = runs.length ? dayOf(runs[0].periodStart) : null;
  if (paidThrough && (!floor || floor <= paidThrough)) floor = addDays(paidThrough, 1);
  const lastSettledEnd = settled.reduce<Day | null>((m, r) => (!m || dayOf(r.periodEnd) > m ? dayOf(r.periodEnd) : m), null);
  const liveFirst = lastSettledEnd ? addDays(lastSettledEnd, 1) : floor ?? EPOCH;
  const today = centralDay(now);

  const booked: Booked[] = [];
  // 1. What settled runs paid, on their days.
  const periodOf = new Map(settled.map((r) => [r.id, periodBounds(dayOf(r.periodStart), dayOf(r.periodEnd))]));
  for (const part of chunks(settled.map((r) => r.id))) {
    for (const l of await prisma.payoutLine.findMany({ where: { runId: { in: part } }, select: LINE_FIELDS })) {
      const p = periodOf.get(l.runId)!;
      const on = l.occurredOn < p.from ? p.from : l.occurredOn >= p.to ? new Date(p.to.getTime() - 1) : l.occurredOn;
      booked.push({ ...(l as PayoutLineDraft & { runId: string }), bookedOn: on });
    }
  }
  // 2. What the next run would hold (the clinic's drafts don't count yet), each refund on its day.
  if (liveFirst <= today) {
    const liveFrom = periodBounds(liveFirst, liveFirst).from;
    for (const l of await computeRunLines(clinicId, liveFirst, today, drafts, now, { split: true, moves })) {
      booked.push({ ...l, runId: null, bookedOn: l.occurredOn < liveFrom ? liveFrom : l.occurredOn });
    }
  }
  // 3. Before the clinic's runs start.
  if (floor) booked.push(...(await historyLines(clinicId, cfg, periodBounds(floor, floor).from, moves)));

  const inWindow = (d: Date) => (!window.from || d >= window.from) && (!window.to || d < window.to);
  const shown = booked.filter((l) => inWindow(l.bookedOn));
  shown.sort((a, b) => a.bookedOn.getTime() - b.bookedOn.getTime() || a.occurredOn.getTime() - b.occurredOn.getTime());
  return { cfg, lines: await labelled(shown) };
}

/**
 * Payments from before the clinic's floor that no run takes (the workbook
 * paid them, or they're from before its first run), at their dates, with the
 * refunds made before the floor. A chargeback on one never comes out of the
 * clinic's share (no run takes it back), so it isn't here either: RevOS
 * absorbs it (docs/payouts.md). Workbook-imported Care Credit and
 * clinic-collected sales are here too, whatever their date: the workbook
 * settled them.
 */
async function historyLines(clinicId: string, cfg: ClinicShareConfig, floorFrom: Date, moves: Map<string, ClinicMove[]>): Promise<Booked[]> {
  const cov = await workbookCoverage(clinicId);
  const maybeHere = nullableRowsMaybeAt(clinicId, moves);
  const [charges, careCredits, outside] = await Promise.all([
    prisma.charge.findMany({
      where: { status: { in: ["paid", "refunded"] }, createdAt: { lt: floorFrom }, AND: [maybeHere] },
      select: { id: true, customerId: true, clinicId: true, amountCents: true, refundedCents: true, description: true, createdAt: true, ...PATIENT_CLINIC },
    }),
    prisma.careCredit.findMany({
      where: { AND: [maybeHere, { OR: [{ importBatchId: { not: null } }, { collectedOn: { lt: floorFrom } }] }] },
      select: { id: true, customerId: true, clinicId: true, amountCents: true, collectedOn: true, createdAt: true, importBatchId: true, ...PATIENT_CLINIC },
    }),
    prisma.outsidePayment.findMany({
      where: { AND: [rowsMaybeAt(clinicId, moves), { OR: [{ importBatchId: { not: null } }, { collectedOn: { lt: floorFrom } }] }] },
      select: { id: true, customerId: true, clinicId: true, amountCents: true, collectedOn: true, createdAt: true, method: true, importBatchId: true },
    }),
  ]);
  const here = (row: { customerId: string; clinicId: string | null; customer?: { clinicId: string | null } | null }, at: Date) => paidAt(moves, row, at) === clinicId;
  // Anything a run took (late money) is the run's, not history.
  const onRuns = async (field: "chargeId" | "careCreditId" | "outsidePaymentId", ids: string[]) => {
    const out = new Set<string>();
    for (const part of chunks(ids)) for (const l of await prisma.payoutLine.findMany({ where: { [field]: { in: part } }, select: { [field]: true } })) out.add((l as Record<string, string>)[field]);
    return out;
  };
  const ch = charges.filter((c) => here(c, c.createdAt) && !lateForWorkbook(cov, c));
  const cc = careCredits.filter((c) => here(c, c.collectedOn) && (c.importBatchId || !loggedAfterWorkbook(cov, c)));
  const op = outside.filter((o) => here(o, o.collectedOn) && (o.importBatchId || !loggedAfterWorkbook(cov, o)) && isOutsideMethod(o.method));
  const [chTaken, ccTaken, opTaken] = await Promise.all([onRuns("chargeId", ch.map((c) => c.id)), onRuns("careCreditId", cc.map((c) => c.id)), onRuns("outsidePaymentId", op.map((o) => o.id))]);
  const steps = await refundTimelines(ch);
  const states = await commissionStates([...ch, ...cc, ...op].map((x) => x.customerId));
  const commissionFor = (customerId: string, source: "charge" | "carecredit" | "outside", id: string) => {
    const s = states.get(customerId);
    return s?.anchor && s.anchor.source === source && s.anchor.id === id ? s.implementor : null;
  };

  const out: Booked[] = [];
  const add = (l: PayoutLineDraft) => out.push({ ...l, runId: null, bookedOn: l.occurredOn });
  for (const c of ch) {
    if (chTaken.has(c.id)) continue;
    const commission = commissionFor(c.customerId, "charge", c.id);
    const sale = chargeLine(c, cfg, null, 0);
    add(commission && sale.kind === "sale" ? withCommission(sale, commission) : sale);
    let before = sumAmounts([sale]);
    for (const s of steps.get(c.id) ?? []) {
      if (s.at >= floorFrom) break;
      const line = refundLine(c, cfg, before, s.at, s.to);
      if (!line) continue;
      add(line);
      before = sumAmounts([before, line]);
    }
  }
  for (const c of cc) {
    if (ccTaken.has(c.id)) continue;
    add(outsideLine({ id: c.id, customerId: c.customerId, amountCents: c.amountCents, collectedOn: c.collectedOn, method: "care_credit" }, cfg, commissionFor(c.customerId, "carecredit", c.id)));
  }
  for (const o of op) {
    if (opTaken.has(o.id) || !isOutsideMethod(o.method)) continue;
    add(outsideLine({ id: o.id, customerId: o.customerId, amountCents: o.amountCents, collectedOn: o.collectedOn, method: o.method }, cfg, commissionFor(o.customerId, "outside", o.id)));
  }
  return out;
}

/** Names and descriptions for the lines (looked up once, not per line). */
async function labelled(lines: Booked[]): Promise<LedgerLine[]> {
  const ids = (f: (l: Booked) => string | null) => [...new Set(lines.flatMap((l) => (f(l) ? [f(l) as string] : [])))];
  const customerIds = ids((l) => l.customerId);
  const implementorIds = ids((l) => l.implementorId);
  const chargeIds = ids((l) => (l.kind === "sale" || l.kind === "renewal" ? l.chargeId : null));
  const ccIds = ids((l) => l.careCreditId);
  const opIds = ids((l) => l.outsidePaymentId);
  const names = new Map<string, string | null>();
  const imps = new Map<string, string>();
  const notes = new Map<string, string | null>();
  for (const part of chunks(customerIds)) for (const c of await prisma.customer.findMany({ where: { id: { in: part } }, select: { id: true, firstName: true, lastName: true, email: true } })) names.set(c.id, personName(c));
  for (const part of chunks(implementorIds)) for (const i of await prisma.implementor.findMany({ where: { id: { in: part } }, select: { id: true, name: true } })) imps.set(i.id, i.name);
  for (const part of chunks(chargeIds)) for (const c of await prisma.charge.findMany({ where: { id: { in: part } }, select: { id: true, description: true } })) notes.set(c.id, c.description);
  for (const part of chunks(ccIds)) for (const c of await prisma.careCredit.findMany({ where: { id: { in: part } }, select: { id: true, note: true } })) notes.set(c.id, c.note);
  for (const part of chunks(opIds)) for (const o of await prisma.outsidePayment.findMany({ where: { id: { in: part } }, select: { id: true, note: true } })) notes.set(o.id, o.note);
  // Sheet lines: the row's own words, or the column's name.
  const adjIds = ids((l) => (l.kind === "adjustment" && l.lineKey.startsWith("adjustment:") ? l.lineKey.slice(11) : null));
  const colIds = ids((l) => (l.kind === "adjustment" && l.lineKey.startsWith("cell:") ? l.lineKey.split(":")[1] : null));
  for (const part of chunks(adjIds)) for (const a of await prisma.payoutAdjustment.findMany({ where: { id: { in: part } }, select: { id: true, description: true } })) notes.set(`adjustment:${a.id}`, a.description);
  for (const part of chunks(colIds)) for (const c of await prisma.payoutSheetColumn.findMany({ where: { id: { in: part } }, select: { id: true, label: true } })) notes.set(`column:${c.id}`, c.label);
  const cbNotes = await chargebackLineNotes(lines);
  const describe = (l: Booked): string | null => {
    if (l.kind === "adjustment") return l.lineKey.startsWith("cell:") ? notes.get(`column:${l.lineKey.split(":")[1]}`) ?? "Sheet" : notes.get(l.lineKey) ?? "Adjustment";
    if (l.kind === "refund") return "Refund";
    if (l.kind === "chargeback") return cbNotes.get(l.lineKey) ?? "Chargeback";
    if (l.kind === "automations") return "RevOS Automations";
    if (l.kind === "commission") return l.implementorFeeCents < 0 ? "Commission given back (no sale money left)" : "Commission (credited after the sale was paid)";
    return notes.get(l.chargeId ?? l.careCreditId ?? l.outsidePaymentId ?? "") ?? null;
  };
  return lines.map((l) => ({
    ...l,
    customerName: l.customerId ? names.get(l.customerId) ?? null : null,
    implementorName: l.implementorId && l.implementorFeeCents !== 0 ? imps.get(l.implementorId) ?? null : null,
    description: describe(l),
  }));
}

/**
 * Per clinic, whether a chargeback on a charge comes out of the clinic's
 * share: only on a charge a payout run takes (on or after the clinic's floor,
 * or one dated earlier that the workbook didn't have). Before it (paid by the
 * workbook, or before its first run) no run takes a chargeback back, like a
 * refund then, so RevOS absorbs it and Reports say so too (docs/payouts.md).
 */
export async function chargebackScopes(clinicIds: string[]): Promise<Map<string, (ch: { id: string; createdAt: Date }) => boolean>> {
  const out = new Map<string, (ch: { id: string; createdAt: Date }) => boolean>();
  for (const clinicId of [...new Set(clinicIds)]) {
    const [first, clinic, cov] = await Promise.all([
      prisma.payoutRun.findFirst({ where: { clinicId }, orderBy: { periodStart: "asc" }, select: { periodStart: true } }),
      prisma.clinic.findUnique({ where: { id: clinicId }, select: { payoutsPaidThrough: true } }),
      workbookCoverage(clinicId),
    ]);
    const paidThrough = clinic?.payoutsPaidThrough ? dayOf(clinic.payoutsPaidThrough) : null;
    let floor: Day | null = first ? dayOf(first.periodStart) : null;
    if (paidThrough && (!floor || floor <= paidThrough)) floor = addDays(paidThrough, 1);
    const floorFrom = floor ? periodBounds(floor, floor).from : null;
    out.set(clinicId, (ch) => !floorFrom || ch.createdAt >= floorFrom || lateForWorkbook(cov, ch));
  }
  return out;
}

export type ClinicLedger = {
  cfg: ClinicShareConfig;
  lines: LedgerLine[];
  balance: ClinicBalance;
  payouts: { id: string; amountCents: number; paidOn: Date; note: string | null; runId: string | null }[];
  invoicePayments: { id: string; invoiceId: string; invoiceNumber: string; amountCents: number; paidOn: Date }[];
};

const range = (field: string, w: LedgerWindow) =>
  w.from || w.to ? { [field]: { ...(w.from ? { gte: w.from } : {}), ...(w.to ? { lt: w.to } : {}) } } : {};

/** The lines plus what settled them in the same window, and the balance. */
export async function clinicLedger(clinicId: string, window: LedgerWindow, now: Date = new Date(), shared: LedgerShared = {}): Promise<ClinicLedger> {
  const [{ cfg, lines }, payouts, invoicePayments] = await Promise.all([
    clinicLines(clinicId, window, now, shared),
    prisma.clinicPayout.findMany({
      where: { clinicId, ...range("paidOn", window) },
      select: { id: true, amountCents: true, paidOn: true, note: true, payoutRun: { select: { id: true } } },
      orderBy: { paidOn: "asc" },
    }),
    prisma.clinicInvoicePayment.findMany({
      where: { invoice: { clinicId, status: { not: "void" } }, ...range("paidOn", window) },
      select: { id: true, invoiceId: true, amountCents: true, paidOn: true, invoice: { select: { number: true } } },
      orderBy: { paidOn: "asc" },
    }),
  ]);
  const payoutsCents = payouts.reduce((s, p) => s + p.amountCents, 0);
  const invoicePaidCents = invoicePayments.reduce((s, p) => s + p.amountCents, 0);
  return {
    cfg,
    lines,
    balance: clinicBalance(lines, payoutsCents, invoicePaidCents),
    payouts: payouts.map((p) => ({ id: p.id, amountCents: p.amountCents, paidOn: p.paidOn, note: p.note, runId: p.payoutRun?.id ?? null })),
    invoicePayments: invoicePayments.map((p) => ({ id: p.id, invoiceId: p.invoiceId, invoiceNumber: p.invoice.number, amountCents: p.amountCents, paidOn: p.paidOn })),
  };
}
