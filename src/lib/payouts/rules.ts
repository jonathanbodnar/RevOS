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
 * Which payments carry a commission: every sale (any RevOS charge that isn't
 * a subscription renewal, as the reports always counted, plus Care Credit and
 * outside payments) when the patient has an implementor, at that
 * implementor's commissionCents. Renewals never do.
 */

import {
  downPaymentEconomics,
  netChargeAmountCents,
  recurringEconomics,
  type ClinicShareConfig,
} from "../reporting";
import { addDays, dayInTz, zonedTimeToUtc, type Day } from "../call-center/time";

/** Payout periods are Central calendar days (RevOS bills at 8 PM Central). */
export const PAYOUT_TZ = "America/Chicago";

/** The marker every recurring charge carries (webhook, reconciler, billing). */
export const RENEWAL_RE = /subscription renewal/i;

export const OUTSIDE_METHODS = ["cash", "cherry", "patientnow", "other"] as const;
export type OutsideMethod = (typeof OUTSIDE_METHODS)[number];

export type PayoutMethod = "revos" | "care_credit" | OutsideMethod | "automations";
export type LineKind = "sale" | "renewal" | "refund" | "outside" | "automations";

export const METHOD_LABEL: Record<PayoutMethod, string> = {
  revos: "RevOS",
  care_credit: "Care Credit",
  cash: "Cash",
  cherry: "Cherry",
  patientnow: "PatientNow",
  other: "Other",
  automations: "Automations tier",
};

export const KIND_LABEL: Record<LineKind, string> = {
  sale: "Sale",
  renewal: "Renewal",
  refund: "Refund",
  outside: "Paid at clinic",
  automations: "Automations tier",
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

/**
 * A refund after the charge was already on a payout run: the change between
 * the charge as it was (`fromRefundedCents`) and as it is now. Null when
 * nothing changed. A full refund of a $1,500 sale takes back the $610.
 */
export function refundLine(
  ch: ChargeIn,
  cfg: ClinicShareConfig,
  commission: Commission,
  fromRefundedCents: number,
  occurredOn: Date,
): PayoutLineDraft | null {
  if (ch.refundedCents <= fromRefundedCents) return null;
  const before = chargeLine(ch, cfg, commission, fromRefundedCents);
  const after = chargeLine(ch, cfg, commission, ch.refundedCents);
  return blank({
    lineKey: after.lineKey,
    kind: "refund",
    chargeId: ch.id,
    customerId: ch.customerId,
    implementorId: before.implementorId,
    occurredOn,
    method: "revos",
    grossCents: after.grossCents - before.grossCents,
    baseCents: after.baseCents - before.baseCents,
    clinicShareCents: after.clinicShareCents - before.clinicShareCents,
    revosShareCents: after.revosShareCents - before.revosShareCents,
    implementorFeeCents: after.implementorFeeCents - before.implementorFeeCents,
    netCents: after.netCents - before.netCents,
    refundedCentsSnapshot: ch.refundedCents,
  });
}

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

/** A stored date-only value (UTC midnight) as a calendar day. */
export const dayOf = (d: Date): Day => d.toISOString().slice(0, 10);
export const dayToDate = (day: Day): Date => new Date(`${day}T00:00:00.000Z`);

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
  /** Implementor commissions taken from the clinic's due. */
  implementorFeesCents: number;
  /** RevOS's share of money the clinic collected itself. */
  outsideOwedCents: number;
  /** The Automations tier fee. */
  automationsCents: number;
  payoutsCents: number;
  /** Payments the clinic made on invoices (they raise the balance back). */
  invoicePaymentsCents: number;
  /** Negative: the clinic owes RevOS. */
  balanceCents: number;
};

export function clinicBalance(
  lines: Pick<PayoutLineDraft, "method" | "clinicShareCents" | "implementorFeeCents" | "collectedByClinicCents" | "deductionCents" | "netCents">[],
  payoutsCents: number,
  invoicePaymentsCents: number,
): ClinicBalance {
  let collectedShare = 0;
  let fees = 0;
  let outsideOwed = 0;
  let automations = 0;
  let net = 0;
  for (const l of lines) {
    if (l.method === "revos") collectedShare += l.clinicShareCents;
    else if (l.method !== "automations") outsideOwed += l.collectedByClinicCents - l.clinicShareCents;
    fees += l.implementorFeeCents;
    automations += l.deductionCents;
    net += l.netCents;
  }
  return {
    collectedShareCents: collectedShare,
    implementorFeesCents: fees,
    outsideOwedCents: outsideOwed,
    automationsCents: automations,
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
