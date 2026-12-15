/**
 * A clinic's money, line by line, straight from the source rows: RevOS
 * charges, Care Credit, outside payments and the Automations tier fee, plus
 * the payouts and invoice payments that settle them. Clinic earnings, the
 * clinic API and payout runs all read it, so they agree with each other and
 * with the admin reports (same math: rules.ts).
 */
import { prisma } from "../prisma";
import type { ClinicShareConfig } from "../reporting";
import {
  automationsFeeDays,
  automationsLine,
  centralDay,
  chargeLine,
  clinicBalance,
  isOutsideMethod,
  outsideLine,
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

/**
 * Every line for a clinic in the window, each charge at its current refunds.
 * `now` caps the Automations fee (a month is taken on its day, not before).
 */
export async function clinicLines(clinicId: string, window: LedgerWindow, now: Date = new Date()): Promise<{ cfg: ClinicShareConfig; lines: LedgerLine[] }> {
  const cfg = await shareConfigFor(clinicId);
  const [charges, careCredits, outside, periods] = await Promise.all([
    prisma.charge.findMany({
      where: { clinicId, status: { in: ["paid", "refunded"] }, ...range("createdAt", window) },
      select: { id: true, customerId: true, amountCents: true, refundedCents: true, description: true, createdAt: true, customer: { select: CUSTOMER_SELECT } },
      orderBy: { createdAt: "asc" },
    }),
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

  const lines: LedgerLine[] = [];
  for (const ch of charges) {
    const imp = ch.customer.implementor;
    const line = chargeLine(ch, cfg, commissionOf(imp));
    if (line.grossCents === 0 && line.netCents === 0) continue; // fully refunded: nothing left
    lines.push({ ...line, customerName: personName(ch.customer), implementorName: line.implementorId ? imp?.name ?? null : null, description: ch.description });
  }
  for (const cc of careCredits) {
    const imp = cc.customer.implementor;
    const line = outsideLine({ id: cc.id, customerId: cc.customerId, amountCents: cc.amountCents, collectedOn: cc.collectedOn, method: "care_credit" }, cfg, commissionOf(imp));
    lines.push({ ...line, customerName: personName(cc.customer), implementorName: line.implementorId ? imp?.name ?? null : null, description: cc.note });
  }
  for (const op of outside) {
    if (!isOutsideMethod(op.method)) continue;
    const imp = op.implementor;
    const line = outsideLine({ id: op.id, customerId: op.customerId, amountCents: op.amountCents, collectedOn: op.collectedOn, method: op.method }, cfg, commissionOf(imp));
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
