/**
 * A clinic's money, line by line, straight from the source rows: RevOS
 * charges, Care Credit, outside payments and the Automations tier fee, plus
 * the payouts and invoice payments that settle them. Clinic earnings, the
 * clinic API and payout runs all read it, so they agree with each other and
 * with the admin reports (same math: rules.ts).
 */
import { prisma } from "../prisma";
import type { ClinicShareConfig } from "../reporting";
import { saleAnchorsFor } from "./anchors";
import {
  automationsFeeDays,
  automationsLine,
  centralDay,
  chargeLine,
  clinicBalance,
  isAnchor,
  isOutsideMethod,
  outsideLine,
  refundLine,
  type ClinicBalance,
  type Commission,
  type PayoutLineDraft,
} from "./rules";

/** [from, to); null on a side means unbounded. */
export type LedgerWindow = { from: Date | null; to: Date | null };

/** A line plus the labels pages show (never sent to Slack or logs). */
export type LedgerLine = PayoutLineDraft & {
  customerName: string | null;
  implementorName: string | null;
  description: string | null;
};

export const SHARE_SELECT = {
  revosDownPaymentSharePct: true,
  implementorFeeCents: true,
  revosRecurringShareCents: true,
} as const;

const DEFAULT_SHARE: ClinicShareConfig = { revosDownPaymentSharePct: 50, implementorFeeCents: 14_000, revosRecurringShareCents: 7_500 };

export async function shareConfigFor(clinicId: string): Promise<ClinicShareConfig> {
  const c = await prisma.clinic.findUnique({ where: { id: clinicId }, select: SHARE_SELECT });
  return c ?? DEFAULT_SHARE;
}

export const personName = (c: { firstName: string | null; lastName: string | null; email?: string | null } | null | undefined): string | null =>
  c ? [c.firstName, c.lastName].filter(Boolean).join(" ").trim() || c.email || null : null;

type Implementorish = { id: string; name: string; commissionCents: number } | null | undefined;
export const commissionOf = (imp: Implementorish): Commission => (imp ? { implementorId: imp.id, cents: imp.commissionCents } : null);

const range = (field: string, w: LedgerWindow) =>
  w.from || w.to ? { [field]: { ...(w.from ? { gte: w.from } : {}), ...(w.to ? { lt: w.to } : {}) } } : {};

const CUSTOMER_SELECT = {
  id: true,
  firstName: true,
  lastName: true,
  email: true,
  implementor: { select: { id: true, name: true, commissionCents: true } },
} as const;

/** A charge's refunds as steps (from → to cents refunded, when): one per refund logged by RevOS. */
export type RefundStep = { from: number; to: number; at: Date };

/**
 * Refund steps from the `charge.refund` audit rows (each carries the new
 * total). Refunds RevOS didn't log itself (seen by a webhook or the
 * reconciler) are dated at the charge, the only date there is.
 */
export function refundSteps(charge: { refundedCents: number; createdAt: Date }, logged: { at: Date; totalRefundedCents: number | null; refundedAmount: number | null }[]): RefundStep[] {
  const steps: RefundStep[] = [];
  let prev = 0;
  for (const e of [...logged].sort((a, b) => a.at.getTime() - b.at.getTime())) {
    const total = Math.min(charge.refundedCents, e.totalRefundedCents ?? prev + (e.refundedAmount ?? 0));
    if (total > prev) {
      steps.push({ from: prev, to: total, at: e.at });
      prev = total;
    }
  }
  if (charge.refundedCents > prev) steps.push({ from: prev, to: charge.refundedCents, at: charge.createdAt });
  return steps;
}

/**
 * Every line for a clinic in the window. A charge counts in full in its own
 * month and each refund in the refund's month (as payout runs do: a refund
 * after a run paid comes back on a later run). The commission is on each
 * patient's sale anchor only. `now` caps the Automations fee (a month is
 * taken on its day, not before).
 */
export async function clinicLines(clinicId: string, window: LedgerWindow, now: Date = new Date()): Promise<{ cfg: ClinicShareConfig; lines: LedgerLine[] }> {
  const cfg = await shareConfigFor(clinicId);
  const chargeSelect = { id: true, customerId: true, amountCents: true, refundedCents: true, description: true, createdAt: true, customer: { select: CUSTOMER_SELECT } } as const;
  const [charges, refunded, careCredits, outside, periods] = await Promise.all([
    prisma.charge.findMany({
      where: { clinicId, status: { in: ["paid", "refunded"] }, ...range("createdAt", window) },
      select: chargeSelect,
      orderBy: { createdAt: "asc" },
    }),
    prisma.charge.findMany({ where: { clinicId, status: { in: ["paid", "refunded"] }, refundedCents: { gt: 0 } }, select: chargeSelect }),
    prisma.careCredit.findMany({
      where: { clinicId, ...range("collectedOn", window) },
      select: { id: true, customerId: true, amountCents: true, collectedOn: true, note: true, customer: { select: CUSTOMER_SELECT } },
      orderBy: { collectedOn: "asc" },
    }),
    prisma.outsidePayment.findMany({
      where: { clinicId, ...range("collectedOn", window) },
      select: {
        id: true, customerId: true, amountCents: true, collectedOn: true, method: true, note: true,
        implementor: { select: { id: true, name: true, commissionCents: true } },
        customer: { select: CUSTOMER_SELECT },
      },
      orderBy: { collectedOn: "asc" },
    }),
    prisma.clinicAutomationsPeriod.findMany({ where: { clinicId }, orderBy: { startOn: "asc" } }),
  ]);

  const anchors = await saleAnchorsFor([...charges, ...refunded, ...careCredits, ...outside].map((x) => x.customerId));
  const commissionFor = (customerId: string, source: "charge" | "carecredit" | "outside", id: string, imp: Parameters<typeof commissionOf>[0]) =>
    isAnchor(anchors, customerId, source, id) ? commissionOf(imp) : null;
  const inWindow = (d: Date) => (!window.from || d >= window.from) && (!window.to || d < window.to);
  const logged = refunded.length
    ? await prisma.auditLog.findMany({
        where: { action: "charge.refund", targetType: "Charge", targetId: { in: refunded.map((c) => c.id) } },
        select: { targetId: true, createdAt: true, metadata: true },
      })
    : [];
  const loggedBy = new Map<string, { at: Date; totalRefundedCents: number | null; refundedAmount: number | null }[]>();
  for (const a of logged) {
    if (!a.targetId) continue;
    const m = (() => { try { return JSON.parse(a.metadata ?? "{}") as Record<string, unknown>; } catch { return {}; } })();
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
    loggedBy.set(a.targetId, [...(loggedBy.get(a.targetId) ?? []), { at: a.createdAt, totalRefundedCents: num(m.totalRefundedCents), refundedAmount: num(m.refundedAmount) }]);
  }

  const lines: LedgerLine[] = [];
  for (const ch of charges) {
    const imp = ch.customer.implementor;
    const line = chargeLine(ch, cfg, commissionFor(ch.customerId, "charge", ch.id, imp), 0);
    lines.push({ ...line, customerName: personName(ch.customer), implementorName: line.implementorId ? imp?.name ?? null : null, description: ch.description });
  }
  for (const ch of refunded) {
    const imp = ch.customer.implementor;
    const commission = commissionFor(ch.customerId, "charge", ch.id, imp);
    for (const s of refundSteps(ch, loggedBy.get(ch.id) ?? [])) {
      if (!inWindow(s.at)) continue;
      const line = refundLine(ch, cfg, commission, chargeLine(ch, cfg, commission, s.from), s.at, s.to);
      if (line) lines.push({ ...line, customerName: personName(ch.customer), implementorName: line.implementorId ? imp?.name ?? null : null, description: "Refund" });
    }
  }
  for (const cc of careCredits) {
    const imp = cc.customer.implementor;
    const line = outsideLine({ id: cc.id, customerId: cc.customerId, amountCents: cc.amountCents, collectedOn: cc.collectedOn, method: "care_credit" }, cfg, commissionFor(cc.customerId, "carecredit", cc.id, imp));
    lines.push({ ...line, customerName: personName(cc.customer), implementorName: line.implementorId ? imp?.name ?? null : null, description: cc.note });
  }
  for (const op of outside) {
    if (!isOutsideMethod(op.method)) continue;
    const imp = op.implementor;
    const line = outsideLine({ id: op.id, customerId: op.customerId, amountCents: op.amountCents, collectedOn: op.collectedOn, method: op.method }, cfg, commissionFor(op.customerId, "outside", op.id, imp));
    lines.push({ ...line, customerName: personName(op.customer), implementorName: line.implementorId ? imp?.name ?? null : null, description: op.note });
  }
  // The Automations fee for each month it was on, inside the window.
  const today = centralDay(now);
  const fromDay = window.from ? centralDay(window.from) : null;
  const lastDay = window.to ? centralDay(new Date(window.to.getTime() - 1)) : null;
  const through = lastDay && lastDay < today ? lastDay : today;
  for (const p of periods) {
    for (const day of automationsFeeDays(p, through)) {
      if (fromDay && day < fromDay) continue;
      lines.push({ ...automationsLine(p, day), customerName: null, implementorName: null, description: "RevOS Automations" });
    }
  }
  lines.sort((a, b) => a.occurredOn.getTime() - b.occurredOn.getTime());
  return { cfg, lines };
}

export type ClinicLedger = {
  cfg: ClinicShareConfig;
  lines: LedgerLine[];
  balance: ClinicBalance;
  payouts: { id: string; amountCents: number; paidOn: Date; note: string | null }[];
  invoicePayments: { id: string; invoiceId: string; invoiceNumber: string; amountCents: number; paidOn: Date }[];
};

/** The lines plus what settled them in the same window, and the balance. */
export async function clinicLedger(clinicId: string, window: LedgerWindow, now: Date = new Date()): Promise<ClinicLedger> {
  const [{ cfg, lines }, payouts, invoicePayments] = await Promise.all([
    clinicLines(clinicId, window, now),
    prisma.clinicPayout.findMany({
      where: { clinicId, ...range("paidOn", window) },
      select: { id: true, amountCents: true, paidOn: true, note: true },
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
    payouts,
    invoicePayments: invoicePayments.map((p) => ({ id: p.id, invoiceId: p.invoiceId, invoiceNumber: p.invoice.number, amountCents: p.amountCents, paidOn: p.paidOn })),
  };
}
