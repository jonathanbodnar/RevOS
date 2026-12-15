/**
 * Money checks for the anomaly queue (index.ts rules: one item per kind per
 * patient, absolute dates and amounts, no patient names; the queue shows and
 * opens the patient).
 */
import { prisma } from "../prisma";
import { formatMoneyCents } from "../format";
import { METHOD_LABEL, centralDay, isOutsideMethod } from "../payouts/rules";
import { loggedAfterWorkbook, workbookCoverage, type WorkbookCoverage } from "../payouts/sources";
import type { AnomalyCheck, AnomalyItem } from "./types";

const DAY_MS = 86_400_000;
/** An outside payment gets this long to reach a payout run or an invoice. */
export const OUTSIDE_GRACE_DAYS = 7;
/** Without any payout run yet, only look this far back (older ones were settled in the workbook). */
export const OUTSIDE_LOOKBACK_DAYS = 60;

const patientHref = (customerId: string) => `/clinic/customers/${customerId}`;

/**
 * Money the clinic collected itself (Care Credit, cash, Cherry, PatientNow)
 * that hasn't been settled: no paid, invoiced or closed payout run holds it a
 * week later, so RevOS's share was never invoiced or deducted. One item per
 * patient, listing each payment.
 */
const outsideNotInvoiced: AnomalyCheck = {
  kind: "outside_payment_not_invoiced",
  label: "Paid at the clinic, not invoiced",
  async run(now) {
    const before = new Date(now.getTime() - OUTSIDE_GRACE_DAYS * DAY_MS);
    const lookback = new Date(now.getTime() - OUTSIDE_LOOKBACK_DAYS * DAY_MS);
    const [firstRuns, paidThrough] = await Promise.all([
      prisma.payoutRun.groupBy({ by: ["clinicId"], _min: { periodStart: true } }),
      prisma.clinic.findMany({ where: { payoutsPaidThrough: { not: null } }, select: { id: true, payoutsPaidThrough: true } }),
    ]);
    const since = new Map(firstRuns.map((r) => [r.clinicId, r._min.periodStart ?? lookback]));
    // Days the revenue workbook already paid out are settled there, except
    // what was logged after its import (the next payout run takes that).
    const coverage = new Map<string, WorkbookCoverage>();
    for (const c of paidThrough) {
      const after = new Date(c.payoutsPaidThrough!.getTime() + DAY_MS);
      if (after > (since.get(c.id) ?? lookback)) since.set(c.id, after);
      coverage.set(c.id, await workbookCoverage(c.id));
    }
    const settled = { run: { status: { in: ["paid", "invoiced", "closed"] } } };
    const [outside, careCredits, onRuns] = await Promise.all([
      // Rows a workbook import created were invoiced or paid in the workbook.
      prisma.outsidePayment.findMany({
        where: { collectedOn: { lt: before, gte: lookback }, importBatchId: null },
        select: { id: true, clinicId: true, customerId: true, amountCents: true, collectedOn: true, createdAt: true, method: true },
      }),
      prisma.careCredit.findMany({
        // Saved with no clinic: the patient's (as payout runs count it).
        where: { collectedOn: { lt: before, gte: lookback }, importBatchId: null },
        select: { id: true, clinicId: true, customerId: true, amountCents: true, collectedOn: true, createdAt: true, customer: { select: { clinicId: true } } },
      }),
      prisma.payoutLine.findMany({
        where: { ...settled, OR: [{ outsidePaymentId: { not: null } }, { careCreditId: { not: null } }], occurredOn: { gte: lookback } },
        select: { outsidePaymentId: true, careCreditId: true },
      }),
    ]);
    const done = new Set(onRuns.flatMap((l) => [l.outsidePaymentId, l.careCreditId].filter((x): x is string => !!x)));
    const byPatient = new Map<string, { clinicId: string; payments: { cents: number; on: Date; method: string }[] }>();
    const add = (id: string, clinicId: string, customerId: string, cents: number, on: Date, method: string, createdAt: Date) => {
      if (done.has(id)) return;
      const cov = coverage.get(clinicId);
      if (on < (since.get(clinicId) ?? lookback) && !(cov && loggedAfterWorkbook(cov, { collectedOn: on, createdAt }))) return;
      const p = byPatient.get(customerId) ?? { clinicId, payments: [] };
      p.payments.push({ cents, on, method });
      byPatient.set(customerId, p);
    };
    for (const op of outside) add(op.id, op.clinicId, op.customerId, op.amountCents, op.collectedOn, isOutsideMethod(op.method) ? METHOD_LABEL[op.method] : op.method, op.createdAt);
    for (const cc of careCredits) {
      const clinicId = cc.clinicId ?? cc.customer.clinicId;
      if (clinicId) add(cc.id, clinicId, cc.customerId, cc.amountCents, cc.collectedOn, METHOD_LABEL.care_credit, cc.createdAt);
    }
    const items: AnomalyItem[] = [];
    for (const [customerId, p] of byPatient) {
      const payments = p.payments.sort((a, b) => a.on.getTime() - b.on.getTime());
      items.push({
        kind: "outside_payment_not_invoiced",
        clinicId: p.clinicId,
        customerId,
        title: "Paid at the clinic, not invoiced",
        detail: `${payments.map((x) => `${formatMoneyCents(x.cents)} ${x.method} on ${centralDay(x.on)}`).join("; ")}: RevOS's share and the implementor fee aren't on a settled payout run yet (Admin → Payouts).`,
        since: payments[0].on,
        href: patientHref(customerId),
      });
    }
    return items.sort((a, b) => a.since.getTime() - b.since.getTime());
  },
};

/** A plan that's billing for a patient no implementor is credited with. One item per patient. */
const planWithoutImplementor: AnomalyCheck = {
  kind: "plan_without_implementor",
  label: "Plan billing with no implementor",
  async run() {
    const subs = await prisma.subscription.findMany({
      where: { status: "active", customer: { implementorId: null } },
      select: { clinicId: true, customerId: true, amountCents: true, frequency: true, createdAt: true },
      orderBy: { createdAt: "asc" },
    });
    const first = new Map<string, (typeof subs)[number]>();
    for (const s of subs) if (!first.has(s.customerId)) first.set(s.customerId, s);
    return [...first.values()].map((s) => ({
      kind: "plan_without_implementor",
      clinicId: s.clinicId,
      customerId: s.customerId,
      title: "Plan billing with no implementor",
      detail: `${formatMoneyCents(s.amountCents)} ${s.frequency} plan with no implementor credited, so no commission is counted for the sale.`,
      since: s.createdAt,
      href: patientHref(s.customerId),
    }));
  },
};

export const moneyChecks: AnomalyCheck[] = [outsideNotInvoiced, planWithoutImplementor];
