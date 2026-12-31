/**
 * Payout math: what each payment adds to, or takes from, what RevOS owes a
 * clinic. Pure (no database), so it's unit-tested and shared by payout runs,
 * the admin reports' clinic balance, clinic earnings and the clinic API.
 *
 * JB, Dec 15 2026: a sale's implementor commission is always taken out of
 * what's due to the clinic. A $1,500 sale is $750 for the clinic and $750 for
 * RevOS; the clinic is due $750 − $140 = $610 (Lisa's check). So the base
 * always splits into clinic due + RevOS share + commission. The Automations
 * tier fee ($300 a month while it's on) is a deduction from the clinic's due
 * too. Money the clinic collected itself (Care Credit, cash, Cherry,
 * PatientNow) is a negative line: the clinic owes RevOS its share plus the
 * commission ($1,500 cash sale → the clinic owes $890).
 *
 * Which payment carries the commission: exactly one per patient, never per
 * payment. It goes on the sale's first payment (pickSaleAnchors): the
 * patient's earliest payment that isn't a renewal and still has money
 * collected, whether a RevOS charge (the down payment, or the first
 * installment), Care Credit or a sale paid at the clinic. Installments 2..n,
 * add-on charges and renewals carry none, and a sale paid partly by Care
 * Credit and partly by card is docked once. At the patient's implementor's
 * commissionCents (an outside payment's own implementor when it has one).
 *
 * Whether a run docks it is decided per patient (commissionMove), from what
 * runs already took: once docked it stays docked, even when a backdated Care
 * Credit or a hold captured later becomes the first payment, or the first
 * installment is refunded while another is still paid. It comes back only
 * when no sale money is left at all. Someone credited after the run that paid
 * the sale settled is docked on the clinic's next run.
 */

import {
  downPaymentEconomics,
  netChargeAmountCents,
  recurringEconomics,
  type ClinicShareConfig,
} from "../reporting";
import { addDays, dayInTz, zonedTimeToUtc, type Day } from "../call-center/time";
import { chargedBackBefore, effectiveRefunded, type ChargebackTimeline } from "../disputes/chargeback-math";

/** Payout periods are Central calendar days (RevOS bills at 8 PM Central). */
export const PAYOUT_TZ = "America/Chicago";

/** The marker every recurring charge carries (webhook, reconciler, billing). */
export const RENEWAL_RE = /subscription renewal/i;

export const OUTSIDE_METHODS = ["cash", "cherry", "patientnow", "other"] as const;
export type OutsideMethod = (typeof OUTSIDE_METHODS)[number];

export type PayoutMethod = "revos" | "care_credit" | OutsideMethod | "automations" | "adjustment";
export type LineKind = "sale" | "renewal" | "refund" | "chargeback" | "outside" | "automations" | "commission" | "adjustment";

export const METHOD_LABEL: Record<PayoutMethod, string> = {
  revos: "RevOS",
  care_credit: "Care Credit",
  cash: "Cash",
  cherry: "Cherry",
  patientnow: "PatientNow",
  other: "Other",
  automations: "Automations tier",
  adjustment: "Sheet",
};

export const KIND_LABEL: Record<LineKind, string> = {
  sale: "Sale",
  renewal: "Renewal",
  refund: "Refund",
  chargeback: "Chargeback",
  outside: "Paid at clinic",
  automations: "Automations tier",
  commission: "Commission",
  adjustment: "Adjustment",
};

export function isOutsideMethod(v: unknown): v is OutsideMethod {
  return typeof v === "string" && (OUTSIDE_METHODS as readonly string[]).includes(v);
}

/** One payout line before it's saved (mirrors the PayoutLine model). */
export type PayoutLineDraft = {
  lineKey: string;
  kind: LineKind;
  chargeId: string | null;
  outsidePaymentId: string | null;
  careCreditId: string | null;
  automationsPeriodId: string | null;
  customerId: string | null;
  implementorId: string | null;
  occurredOn: Date;
  method: PayoutMethod;
  grossCents: number;
  baseCents: number;
  clinicShareCents: number;
  revosShareCents: number;
  implementorFeeCents: number;
  collectedByClinicCents: number;
  deductionCents: number;
  netCents: number;
  refundedCentsSnapshot: number;
};

const blank = (over: Partial<PayoutLineDraft> & Pick<PayoutLineDraft, "lineKey" | "kind" | "occurredOn" | "method">): PayoutLineDraft => ({
  chargeId: null,
  outsidePaymentId: null,
  careCreditId: null,
  automationsPeriodId: null,
  customerId: null,
  implementorId: null,
  grossCents: 0,
  baseCents: 0,
  clinicShareCents: 0,
  revosShareCents: 0,
  implementorFeeCents: 0,
  collectedByClinicCents: 0,
  deductionCents: 0,
  netCents: 0,
  refundedCentsSnapshot: 0,
  ...over,
});

export type ChargeIn = {
  id: string;
  customerId: string;
  amountCents: number;
  refundedCents: number;
  description: string | null;
  createdAt: Date;
};

export type Commission = { implementorId: string; cents: number } | null;

/**
 * A RevOS-collected charge, as it stands with `refundedCents` refunded.
 * Renewals split at the clinic's recurring share; anything else is a sale
 * (down payment or installment), split at the down-payment % with the
 * commission taken from the clinic's half while money remains collected.
 */
export function chargeLine(
  ch: ChargeIn,
  cfg: ClinicShareConfig,
  commission: Commission,
  refundedCents: number = ch.refundedCents,
): PayoutLineDraft {
  const net = netChargeAmountCents(ch.amountCents, refundedCents);
  const base = {
    lineKey: `charge:${ch.id}:${Math.max(0, refundedCents)}`,
    chargeId: ch.id,
    customerId: ch.customerId,
    occurredOn: ch.createdAt,
    method: "revos" as const,
    refundedCentsSnapshot: Math.max(0, refundedCents),
  };
  if (RENEWAL_RE.test(ch.description ?? "")) {
    const eco = recurringEconomics(net, cfg);
    return blank({
      ...base,
      kind: "renewal",
      grossCents: eco.grossCents,
      baseCents: eco.baseCents,
      clinicShareCents: eco.clinicShareCents,
      revosShareCents: eco.revosShareCents,
      netCents: eco.clinicShareCents,
    });
  }
  const fee = net > 0 && commission ? commission.cents : 0;
  const eco = downPaymentEconomics(net, cfg, fee);
  return blank({
    ...base,
    kind: "sale",
    implementorId: fee > 0 && commission ? commission.implementorId : null,
    grossCents: eco.grossCents,
    baseCents: eco.baseCents,
    clinicShareCents: eco.clinicShareCents,
    revosShareCents: eco.revosShareCents,
    implementorFeeCents: eco.implementorCommissionCents,
    netCents: eco.clinicDueCents,
  });
}

type Amounts = Pick<PayoutLineDraft, "grossCents" | "baseCents" | "clinicShareCents" | "revosShareCents" | "implementorFeeCents" | "netCents">;

/**
 * A refund: the change in money from the charge as it was (`before`: the sum
 * of the lines already saved for it, or the charge at its earlier refunds) to
 * the charge with `refundedCents` refunded. It never moves the commission:
 * that's per patient (commissionMove), taken back only when no sale money is
 * left at all (withTakeBack puts it on this line then). Null when nothing
 * changed.
 */
export function refundLine(
  ch: ChargeIn,
  cfg: ClinicShareConfig,
  before: Amounts,
  occurredOn: Date,
  refundedCents: number = ch.refundedCents,
): PayoutLineDraft | null {
  const after = chargeLine(ch, cfg, null, refundedCents);
  const d = {
    grossCents: after.grossCents - before.grossCents,
    baseCents: after.baseCents - before.baseCents,
    clinicShareCents: after.clinicShareCents - before.clinicShareCents,
    revosShareCents: after.revosShareCents - before.revosShareCents,
  };
  if (Object.values(d).every((v) => v === 0)) return null;
  return blank({
    ...d,
    // The commission stays as it was, so the clinic's due moves with its share.
    netCents: d.clinicShareCents,
    lineKey: after.lineKey,
    kind: "refund",
    chargeId: ch.id,
    customerId: ch.customerId,
    occurredOn,
    method: "revos",
    refundedCentsSnapshot: Math.max(0, refundedCents),
  });
}

const NO_AMOUNTS: Amounts = { grossCents: 0, baseCents: 0, clinicShareCents: 0, revosShareCents: 0, implementorFeeCents: 0, netCents: 0 };

/**
 * What a chargeback takes from a charge on top of its refunds: the charge at
 * its refunds, against the charge with the charged-back money gone too (a
 * chargeback counts like a refund, JB Dec 2026). A charge both refunded and
 * charged back loses the larger, never both. Like a refund it never moves
 * the commission.
 */
export function chargebackAmounts(ch: ChargeIn, cfg: ClinicShareConfig, refundedCents: number, chargedBackCents: number): Amounts {
  const gone = effectiveRefunded(refundedCents, chargedBackCents);
  if (gone <= refundedCents) return NO_AMOUNTS;
  const a = chargeLine(ch, cfg, null, gone);
  const b = chargeLine(ch, cfg, null, refundedCents);
  return {
    grossCents: a.grossCents - b.grossCents,
    baseCents: a.baseCents - b.baseCents,
    clinicShareCents: a.clinicShareCents - b.clinicShareCents,
    revosShareCents: a.revosShareCents - b.revosShareCents,
    implementorFeeCents: 0,
    netCents: a.clinicShareCents - b.clinicShareCents,
  };
}

/** What a charge's chargebacks take as of `at`, on top of its refunds (never both): the history's state then. */
export function chargebackTargetAt(ch: ChargeIn, cfg: ClinicShareConfig, t: ChargebackTimeline | undefined, refunds: RefundStep[], at: Date): Amounts {
  return t ? chargebackAmounts(ch, cfg, refundedBefore(refunds, at), chargedBackBefore(t, at)) : NO_AMOUNTS;
}

/** The money a charge no longer has as of `at`: refunded or charged back, the larger (Reports use it, so they match payouts). */
export const chargeGoneAsOf = (refunds: RefundStep[], t: ChargebackTimeline | undefined, at: Date) => effectiveRefunded(refundedBefore(refunds, at), chargedBackBefore(t, at));

const minus = (a: Amounts, b: Amounts) => ({
  grossCents: a.grossCents - b.grossCents,
  baseCents: a.baseCents - b.baseCents,
  clinicShareCents: a.clinicShareCents - b.clinicShareCents,
  revosShareCents: a.revosShareCents - b.revosShareCents,
});

/**
 * Chargeback lines for a charge on a run ending `to`. They reconcile: what
 * the chargeback history takes as of `to` (chargebackTargetAt, net of
 * refunds) less what the charge's chargeback lines on earlier runs took
 * (`booked`), so a change recorded late (a refund dated in a past period, a
 * case listed after a reversal) is corrected on the next run. A run's line
 * is keyed `chargeback:<charge>:fix:<seq>` (`seq`: the charge's chargeback
 * lines on other runs, plus one), the same on every rerun.
 *
 * With `split` (the clinic ledger, never saved) the same total comes as a
 * catch-up line for what changed before `split.from`, then one line per
 * change on its own day (`chargeback:<case>:out|back:<n>`, or
 * `chargeback:<charge>:refund:<audit row>` for a refund while it was out);
 * changes at the same moment count as one (a case reversed at first sight
 * shows nothing).
 */
export function chargebackLines(
  ch: ChargeIn,
  cfg: ClinicShareConfig,
  t: ChargebackTimeline | undefined,
  refunds: RefundStep[],
  to: Date,
  opts: { booked: Amounts; seq: number; split?: { from: Date } },
): PayoutLineDraft[] {
  if (!t || !t.steps.length) return [];
  const line = (d: ReturnType<typeof minus>, lineKey: string, occurredOn: Date) =>
    Object.values(d).every((v) => v === 0)
      ? null
      : blank({ ...d, netCents: d.clinicShareCents, lineKey, kind: "chargeback", chargeId: ch.id, customerId: ch.customerId, occurredOn, method: "revos" });
  const fixKey = `chargeback:${ch.id}:fix:${opts.seq}`;
  const times = [...new Set([...t.steps.map((s) => s.at.getTime()), ...refunds.map((r) => r.at.getTime())])].filter((p) => p < to.getTime()).sort((a, b) => a - b);
  const target = (at: number) => chargebackTargetAt(ch, cfg, t, refunds, new Date(at + 1));
  if (!opts.split) {
    const l = line(minus(chargebackTargetAt(ch, cfg, t, refunds, to), opts.booked), fixKey, new Date(times.length ? times[times.length - 1] : to.getTime() - 1));
    return l ? [l] : [];
  }
  const from = opts.split.from.getTime();
  const out: PayoutLineDraft[] = [];
  const before = times.filter((p) => p < from);
  let prev = before.length ? target(before[before.length - 1]) : NO_AMOUNTS;
  const catchUp = line(minus(prev, opts.booked), fixKey, new Date(before.length ? before[before.length - 1] : from));
  if (catchUp) out.push(catchUp);
  for (const p of times.filter((x) => x >= from)) {
    const now = target(p);
    const step = [...t.steps].reverse().find((s) => s.at.getTime() === p);
    const refund = refunds.find((r) => r.at.getTime() === p);
    const key = step ? `chargeback:${step.key}` : `chargeback:${ch.id}:refund:${refund?.ref ?? p}`;
    const l = line(minus(now, prev), key, new Date(p));
    if (l) out.push(l);
    prev = now;
  }
  return out;
}

/** The commission docked on a line (the sale's first payment): taken from the clinic's due. */
export function withCommission(line: PayoutLineDraft, c: { implementorId: string; cents: number }): PayoutLineDraft {
  return { ...line, implementorId: c.implementorId, implementorFeeCents: line.implementorFeeCents + c.cents, netCents: line.netCents - c.cents };
}

/** The commission given back on a line (the refund that left no sale money): back into the clinic's due. */
export function withTakeBack(line: PayoutLineDraft, c: { implementorId: string | null; cents: number }): PayoutLineDraft {
  return { ...line, implementorId: c.implementorId ?? line.implementorId, implementorFeeCents: line.implementorFeeCents - c.cents, netCents: line.netCents + c.cents };
}

/**
 * A commission line of its own, when no payment on the run carries it:
 * someone credited after the sale's run settled (docked), or the last sale
 * money refunded on another clinic's run (given back). Keyed per patient.
 */
export function commissionLine(customerId: string, move: CommissionMove, occurredOn: Date, seq: number): PayoutLineDraft {
  const fee = move.kind === "dock" ? move.cents : -move.cents;
  return blank({
    lineKey: `commission:${customerId}:${seq}`,
    kind: "commission",
    customerId,
    implementorId: move.implementorId,
    occurredOn,
    method: "revos",
    implementorFeeCents: fee,
    netCents: -fee,
  });
}

/** The amounts of several lines added up (a charge's saved lines). */
export function sumAmounts(lines: Amounts[]): Amounts {
  const t = { grossCents: 0, baseCents: 0, clinicShareCents: 0, revosShareCents: 0, implementorFeeCents: 0, netCents: 0 };
  for (const l of lines) {
    t.grossCents += l.grossCents;
    t.baseCents += l.baseCents;
    t.clinicShareCents += l.clinicShareCents;
    t.revosShareCents += l.revosShareCents;
    t.implementorFeeCents += l.implementorFeeCents;
    t.netCents += l.netCents;
  }
  return t;
}

/** A sale payment a patient made: a RevOS charge (not a renewal), Care Credit or paid at the clinic. */
export type SalePayment = {
  customerId: string;
  source: "charge" | "carecredit" | "outside";
  id: string;
  at: Date;
  /** Money still collected (a fully refunded charge isn't the sale). */
  collected: boolean;
};

/**
 * Which payment carries each patient's one commission: their earliest sale
 * payment that still has money collected (main's firstSaleByCustomer notion).
 * Ties go to the lower id, so it's stable.
 */
export function pickSaleAnchors(payments: SalePayment[]): Map<string, SalePayment> {
  const out = new Map<string, SalePayment>();
  for (const p of payments) {
    if (!p.collected) continue;
    const cur = out.get(p.customerId);
    if (!cur || p.at < cur.at || (p.at.getTime() === cur.at.getTime() && p.id < cur.id)) out.set(p.customerId, p);
  }
  return out;
}

export const isAnchor = (anchors: Map<string, SalePayment>, customerId: string, source: SalePayment["source"], id: string) => {
  const a = anchors.get(customerId);
  return !!a && a.source === source && a.id === id;
};

/**
 * A patient's commission, the one source runs, payroll, earnings, the clinic
 * API and the reports read (commission.ts commissionStates fills it in).
 */
export type CommissionState = {
  customerId: string;
  /** The sale's first payment that still has money collected; null when no sale money is left. */
  anchor: (SalePayment & { imported: boolean }) | null;
  /** Who earns it and how much: the anchor outside payment's own implementor, else the patient's. */
  implementor: Commission;
  /** What runs and payroll still owe for it: `implementor`, unless it's $0 or the anchor came from a workbook import (the workbook settled it). */
  owed: Commission;
  /** What payout runs took for it so far (net of any given back), not counting the run being worked out. */
  dockedCents: number;
  dockedImplementorId: string | null;
  /** The clinic whose run took it. */
  dockedClinicId: string | null;
  /** The clinic whose run paid the anchor payment, when a run (not the one being worked out) did. */
  anchorPaidByClinicId: string | null;
  /** Payroll already has a commission line for this patient (any run but the one being worked out). */
  payrollPaid: boolean;
  /** The highest number in the patient's own commission line keys (commission:<id>:<n>). */
  commissionSeq: number;
};

export type CommissionMove =
  | { kind: "dock"; on: "anchor" | "own_line"; implementorId: string; cents: number }
  | { kind: "take_back"; implementorId: string | null; cents: number };

/**
 * What a run for `clinicId` does with a patient's commission. Docked once:
 * never again while any is docked. Given back only when no sale money is left
 * at all, by the clinic that took it. Otherwise docked on the run that pays
 * the first payment (`anchorHere`), or, when the run that paid it took none
 * (nobody was credited yet), on that clinic's next run as a line of its own.
 */
export function commissionMove(s: CommissionState, clinicId: string, anchorHere: boolean): CommissionMove | null {
  if (s.dockedCents > 0) {
    return !s.anchor && s.dockedClinicId === clinicId ? { kind: "take_back", implementorId: s.dockedImplementorId, cents: s.dockedCents } : null;
  }
  if (!s.anchor || !s.owed || s.owed.cents <= 0) return null;
  if (anchorHere) return { kind: "dock", on: "anchor", implementorId: s.owed.implementorId, cents: s.owed.cents };
  if (s.anchorPaidByClinicId === clinicId) return { kind: "dock", on: "own_line", implementorId: s.owed.implementorId, cents: s.owed.cents };
  return null;
}

/** A patient's move between clinics (the `customer.move_clinic` audit row). */
export type ClinicMove = { at: Date; fromClinicId: string | null; toClinicId: string | null };

/**
 * The clinic a payment belonged to when it was made: the one the patient left
 * on their first move after it, else where the payment is now. Moving a
 * patient re-points their charges, so a charge's clinicId is where they are
 * now, not where they paid. A patient who had no clinic and was assigned one
 * ("moved" from none) paid for that clinic. `moves` oldest first; `current`
 * is the payment's clinic, or the patient's when the payment was saved with
 * none.
 */
export function clinicAt(moves: ClinicMove[] | undefined, at: Date, current: string | null): string | null {
  for (const m of moves ?? []) if (m.at > at) return m.fromClinicId ?? m.toClinicId ?? current;
  return current;
}

/** A charge's refunds as steps (from → to cents refunded, when), oldest first. */
/** `ref`: the audit row the refund came from, when one did (stable keys for lines about it). */
export type RefundStep = { from: number; to: number; at: Date; ref?: string };

/**
 * Refund steps from the audit rows (`charge.refund` from RevOS and
 * `charge.refunded.webhook` from the processor, each with the new total).
 * What no row explains is dated at the charge, the only date there is.
 */
export function refundSteps(charge: { refundedCents: number; createdAt: Date }, logged: { at: Date; totalRefundedCents: number | null; refundedAmount: number | null; ref?: string }[]): RefundStep[] {
  const parts: { cents: number; at: Date; ref?: string }[] = [];
  let prev = 0;
  for (const e of [...logged].sort((a, b) => a.at.getTime() - b.at.getTime())) {
    const total = Math.min(charge.refundedCents, e.totalRefundedCents ?? prev + (e.refundedAmount ?? 0));
    if (total > prev) {
      parts.push({ cents: total - prev, at: e.at, ...(e.ref ? { ref: e.ref } : {}) });
      prev = total;
    }
  }
  if (charge.refundedCents > prev) parts.unshift({ cents: charge.refundedCents - prev, at: charge.createdAt });
  const steps: RefundStep[] = [];
  let from = 0;
  for (const p of parts) {
    steps.push({ from, to: from + p.cents, at: p.at, ...(p.ref ? { ref: p.ref } : {}) });
    from += p.cents;
  }
  return steps;
}

/** Cents refunded before `t`. */
export const refundedBefore = (steps: RefundStep[], t: Date): number => steps.reduce((r, s) => (s.at < t ? s.to : r), 0);

export type OutsideIn = {
  id: string;
  customerId: string;
  amountCents: number;
  collectedOn: Date;
  /** "care_credit" for a CareCredit row, else the OutsidePayment's method. */
  method: "care_credit" | OutsideMethod;
};

/**
 * A sale the clinic collected itself. No card ran, so there's no processing
 * fee: the amount splits at the down-payment %. The clinic already holds all
 * of it, so the line is negative: RevOS's share plus the commission.
 */
export function outsideLine(op: OutsideIn, cfg: ClinicShareConfig, commission: Commission): PayoutLineDraft {
  const amount = Math.max(0, op.amountCents);
  const pct = Math.min(100, Math.max(0, cfg.revosDownPaymentSharePct));
  const revosShare = Math.round((amount * pct) / 100);
  const clinicShare = amount - revosShare;
  const fee = amount > 0 && commission ? commission.cents : 0;
  const isCareCredit = op.method === "care_credit";
  return blank({
    lineKey: isCareCredit ? `carecredit:${op.id}` : `outside:${op.id}`,
    kind: "outside",
    careCreditId: isCareCredit ? op.id : null,
    outsidePaymentId: isCareCredit ? null : op.id,
    customerId: op.customerId,
    implementorId: fee > 0 && commission ? commission.implementorId : null,
    occurredOn: op.collectedOn,
    method: op.method,
    grossCents: amount,
    baseCents: amount,
    clinicShareCents: clinicShare,
    revosShareCents: revosShare,
    implementorFeeCents: fee,
    collectedByClinicCents: amount,
    netCents: clinicShare - fee - amount,
  });
}

export type AutomationsPeriodIn = {
  id: string;
  startOn: Date;
  endOn: Date | null;
  monthlyCents: number;
};

/**
 * Date-only values are stored at noon UTC, as the existing routes do
 * (care credits, clinic payouts), so they fall on the same calendar day in
 * Central time: midnight UTC on Dec 1 is still Nov 30 in Central.
 */
export const dayOf = (d: Date): Day => d.toISOString().slice(0, 10);
export const dayToDate = (day: Day): Date => new Date(`${day}T12:00:00.000Z`);

/** `day` plus n months, clamped to the month's end (Jan 31 + 1 → Feb 28). */
export function addMonthsToDay(day: Day, n: number): Day {
  const [y, m, d] = day.split("-").map(Number);
  const first = new Date(Date.UTC(y, m - 1 + n, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  first.setUTCDate(Math.min(d, last));
  return first.toISOString().slice(0, 10);
}

/**
 * The days the Automations fee is taken: the start day, then the same day each
 * month (clamped at month ends), up to and including `through`, and before the
 * day it was turned off.
 */
export function automationsFeeDays(p: Pick<AutomationsPeriodIn, "startOn" | "endOn">, through: Day): Day[] {
  const start = dayOf(p.startOn);
  const end = p.endOn ? dayOf(p.endOn) : null;
  const out: Day[] = [];
  for (let n = 0; n < 600; n++) {
    const day = addMonthsToDay(start, n);
    if (day > through || (end !== null && day >= end)) break;
    out.push(day);
  }
  return out;
}

/** One month's Automations fee: a deduction from what's due to the clinic. */
export function automationsLine(p: AutomationsPeriodIn, day: Day): PayoutLineDraft {
  const fee = Math.max(0, p.monthlyCents);
  return blank({
    lineKey: `automations:${p.id}:${day}`,
    kind: "automations",
    automationsPeriodId: p.id,
    occurredOn: dayToDate(day),
    method: "automations",
    deductionCents: fee,
    netCents: -fee,
  });
}

export type LineTotals = {
  grossCents: number;
  baseCents: number;
  clinicShareCents: number;
  revosShareCents: number;
  implementorFeeCents: number;
  collectedByClinicCents: number;
  deductionCents: number;
  netCents: number;
};

export function sumLines(lines: Pick<PayoutLineDraft, keyof LineTotals>[]): LineTotals {
  const t: LineTotals = {
    grossCents: 0,
    baseCents: 0,
    clinicShareCents: 0,
    revosShareCents: 0,
    implementorFeeCents: 0,
    collectedByClinicCents: 0,
    deductionCents: 0,
    netCents: 0,
  };
  for (const l of lines) {
    t.grossCents += l.grossCents;
    t.baseCents += l.baseCents;
    t.clinicShareCents += l.clinicShareCents;
    t.revosShareCents += l.revosShareCents;
    t.implementorFeeCents += l.implementorFeeCents;
    t.collectedByClinicCents += l.collectedByClinicCents;
    t.deductionCents += l.deductionCents;
    t.netCents += l.netCents;
  }
  return t;
}

/** What RevOS owes a clinic, and the pieces it's made of. */
export type ClinicBalance = {
  /** Clinic share of money RevOS collected (sales, renewals, refunds). */
  collectedShareCents: number;
  /** Chargebacks: the clinic's share of money the bank took back (negative), and of any it gave back after a reversal. */
  chargebacksCents: number;
  /** Implementor commissions taken from the clinic's due. */
  implementorFeesCents: number;
  /** RevOS's share of money the clinic collected itself. */
  outsideOwedCents: number;
  /** The Automations tier fee. */
  automationsCents: number;
  /** Rows and money columns on the payouts sheet: + owed to the clinic, − owed by it. */
  adjustmentsCents: number;
  payoutsCents: number;
  /** Payments the clinic made on invoices (they raise the balance back). */
  invoicePaymentsCents: number;
  /** Negative: the clinic owes RevOS. */
  balanceCents: number;
};

export function clinicBalance(
  lines: (Pick<PayoutLineDraft, "method" | "clinicShareCents" | "implementorFeeCents" | "collectedByClinicCents" | "deductionCents" | "netCents"> & { kind?: string })[],
  payoutsCents: number,
  invoicePaymentsCents: number,
): ClinicBalance {
  let collectedShare = 0;
  let fees = 0;
  let outsideOwed = 0;
  let automations = 0;
  let adjustments = 0;
  let chargebacks = 0;
  let net = 0;
  for (const l of lines) {
    net += l.netCents;
    if (l.method === "adjustment") {
      adjustments += l.netCents;
      continue;
    }
    if (l.kind === "chargeback") {
      // The share under Chargebacks; a commission given back with it under fees.
      chargebacks += l.clinicShareCents;
      fees += l.implementorFeeCents;
      continue;
    }
    if (l.method === "revos") collectedShare += l.clinicShareCents;
    else if (l.method !== "automations") outsideOwed += l.collectedByClinicCents - l.clinicShareCents;
    fees += l.implementorFeeCents;
    automations += l.deductionCents;
  }
  return {
    collectedShareCents: collectedShare,
    chargebacksCents: chargebacks,
    implementorFeesCents: fees,
    outsideOwedCents: outsideOwed,
    automationsCents: automations,
    adjustmentsCents: adjustments,
    payoutsCents,
    invoicePaymentsCents,
    balanceCents: net - payoutsCents + invoicePaymentsCents,
  };
}

// ── Periods (Central calendar days) ─────────────────────────────────────────

export const isDay = (v: unknown): v is Day => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));

/** The instants a [first, last] range of Central days covers: [from, to). */
export function periodBounds(first: Day, last: Day): { from: Date; to: Date } {
  return {
    from: zonedTimeToUtc(`${first}T00:00`, PAYOUT_TZ) as Date,
    to: zonedTimeToUtc(`${addDays(last, 1)}T00:00`, PAYOUT_TZ) as Date,
  };
}

/** The Central calendar day an instant falls on. */
export const centralDay = (d: Date): Day => dayInTz(d, PAYOUT_TZ);

/**
 * The pay date and period of the most recent implementor payroll: paid on the
 * 15th for the 1st–14th, and on the 1st for the 15th to the month's end.
 */
export function payrollPeriodFor(today: Day): { payDate: Day; first: Day; last: Day } {
  const [y, m, d] = today.split("-").map(Number);
  const pad = (n: number) => String(n).padStart(2, "0");
  if (d >= 15) return { payDate: `${y}-${pad(m)}-15`, first: `${y}-${pad(m)}-01`, last: `${y}-${pad(m)}-14` };
  const prev = new Date(Date.UTC(y, m - 2, 1));
  const py = prev.getUTCFullYear();
  const pm = prev.getUTCMonth() + 1;
  const lastDay = new Date(Date.UTC(py, pm, 0)).getUTCDate();
  return { payDate: `${y}-${pad(m)}-01`, first: `${py}-${pad(pm)}-15`, last: `${py}-${pad(pm)}-${pad(lastDay)}` };
}

/**
 * A line from the payouts sheet (sheet.ts): a row Lisa added, or a value in a
 * money column that changes the due. Positive: owed to the clinic (on its
 * share); negative: owed by it (a deduction). So the line still reads share −
 * fee − collected − deductions = net, like every other line.
 */
export function adjustmentLine(input: { lineKey: string; occurredOn: Date; cents: number; customerId?: string | null }): PayoutLineDraft {
  const amount = Math.round(input.cents);
  return blank({
    lineKey: input.lineKey,
    kind: "adjustment",
    method: "adjustment",
    occurredOn: input.occurredOn,
    customerId: input.customerId ?? null,
    clinicShareCents: Math.max(0, amount),
    deductionCents: Math.max(0, -amount),
    netCents: amount,
  });
}
