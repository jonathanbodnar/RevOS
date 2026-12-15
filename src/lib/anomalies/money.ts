/**
 * Money checks for the anomaly queue. No patient names in titles or details:
 * the item carries the patient's id and the link opens them.
 */
import { prisma } from "../prisma";
import { formatMoneyCents } from "../format";
import { METHOD_LABEL, centralDay, isOutsideMethod } from "../payouts/rules";
import type { AnomalyCheck, AnomalyItem } from "./types";

const DAY_MS = 86_400_000;
/** An outside payment gets this long to reach a payout run or an invoice. */
export const OUTSIDE_GRACE_DAYS = 7;
/** Without any payout run yet, only look this far back (older ones were settled in the workbook). */
export const OUTSIDE_LOOKBACK_DAYS = 60;

export const openPatientHref = (clinicId: string | null, customerId: string) =>
  `/admin/open-patient?customerId=${encodeURIComponent(customerId)}${clinicId ? `&clinicId=${encodeURIComponent(clinicId)}` : ""}`;

/**
 * Money the clinic collected itself (Care Credit, cash, Cherry, PatientNow)
 * that hasn't been settled: no paid, invoiced or closed payout run holds it a
 * week later, so RevOS's share was never invoiced or deducted.
 */
const outsideNotInvoiced: AnomalyCheck = {
  kind: "outside_payment_not_invoiced",
  label: "Paid at the clinic, not invoiced",
  async run(now) {
    const before = new Date(now.getTime() - OUTSIDE_GRACE_DAYS * DAY_MS);
    const lookback = new Date(now.getTime() - OUTSIDE_LOOKBACK_DAYS * DAY_MS);
    const firstRuns = await prisma.payoutRun.groupBy({ by: ["clinicId"], _min: { periodStart: true } });
    const since = new Map(firstRuns.map((r) => [r.clinicId, r._min.periodStart ?? lookback]));
    const settled = { run: { status: { in: ["paid", "invoiced", "closed"] } } };
    const [outside, careCredits, onRuns] = await Promise.all([
      prisma.outsidePayment.findMany({
        where: { collectedOn: { lt: before, gte: lookback } },
        select: { id: true, clinicId: true, customerId: true, amountCents: true, collectedOn: true, method: true },
      }),
      prisma.careCredit.findMany({
        where: { collectedOn: { lt: before, gte: lookback }, clinicId: { not: null } },
        select: { id: true, clinicId: true, customerId: true, amountCents: true, collectedOn: true },
      }),
      prisma.payoutLine.findMany({
        where: { ...settled, OR: [{ outsidePaymentId: { not: null } }, { careCreditId: { not: null } }], occurredOn: { gte: lookback } },
        select: { outsidePaymentId: true, careCreditId: true },
      }),
    ]);
    const done = new Set(onRuns.flatMap((l) => [l.outsidePaymentId, l.careCreditId].filter((x): x is string => !!x)));
    const items: AnomalyItem[] = [];
    const push = (id: string, clinicId: string, customerId: string, cents: number, on: Date, method: string) => {
      if (done.has(id) || on < (since.get(clinicId) ?? lookback)) return;
      items.push({
        kind: "outside_payment_not_invoiced",
        clinicId,
        customerId,
        title: "Paid at the clinic, not invoiced",
        detail: `${formatMoneyCents(cents)} ${method} on ${centralDay(on)}: RevOS's share and the implementor fee aren't on a settled payout run or invoice.`,
        since: on,
        href: `/admin/payouts?clinicId=${encodeURIComponent(clinicId)}`,
      });
    };
    for (const op of outside) push(op.id, op.clinicId, op.customerId, op.amountCents, op.collectedOn, isOutsideMethod(op.method) ? METHOD_LABEL[op.method] : op.method);
    for (const cc of careCredits) if (cc.clinicId) push(cc.id, cc.clinicId, cc.customerId, cc.amountCents, cc.collectedOn, METHOD_LABEL.care_credit);
    return items.sort((a, b) => a.since.getTime() - b.since.getTime());
  },
};

/** A plan that's billing for a patient no implementor is credited with. */
const planWithoutImplementor: AnomalyCheck = {
  kind: "plan_without_implementor",
  label: "Plan billing with no implementor",
  async run() {
    const subs = await prisma.subscription.findMany({
      where: { status: "active", customer: { implementorId: null } },
      select: { id: true, clinicId: true, customerId: true, amountCents: true, frequency: true, createdAt: true },
      orderBy: { createdAt: "asc" },
    });
    return subs.map((s) => ({
      kind: "plan_without_implementor",
      clinicId: s.clinicId,
      customerId: s.customerId,
      title: "Plan billing with no implementor",
      detail: `${formatMoneyCents(s.amountCents)} ${s.frequency} plan with no implementor credited, so no commission is counted for the sale.`,
      since: s.createdAt,
      href: openPatientHref(s.clinicId, s.customerId),
    }));
  },
};

export const moneyChecks: AnomalyCheck[] = [outsideNotInvoiced, planWithoutImplementor];
