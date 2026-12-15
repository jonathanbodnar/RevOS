/**
 * Each patient's commission state (rules.ts CommissionState): their sale's
 * first payment, who earns the commission now, what payout runs already took
 * for it and whether payroll already paid it. Payout runs, payroll, the clinic
 * ledger (earnings, the clinic API) and the admin reports all decide from
 * this, so they never disagree about a patient.
 */
import { prisma } from "../prisma";
import { saleAnchorsFor } from "./anchors";
import { chunks, commissionOf } from "./sources";
import type { CommissionState } from "./rules";

const IMPLEMENTOR = { select: { id: true, name: true, commissionCents: true } } as const;

export type CommissionStateOptions = {
  /** Payout runs whose lines don't count (the run being worked out, or a clinic's drafts). */
  excludeRunIds?: Iterable<string>;
  /** The payroll run being worked out (its own lines don't count as paid). */
  excludePayrollRunId?: string | null;
};

export async function commissionStates(customerIds: Iterable<string>, opts: CommissionStateOptions = {}): Promise<Map<string, CommissionState>> {
  const ids = [...new Set(customerIds)].filter(Boolean);
  const out = new Map<string, CommissionState>();
  if (!ids.length) return out;
  const excluded = new Set(opts.excludeRunIds ?? []);
  const anchors = await saleAnchorsFor(ids);
  const outsideAnchors = [...anchors.values()].filter((a) => a.source === "outside").map((a) => a.id);

  const customers: { id: string; implementor: { id: string; name: string; commissionCents: number } | null }[] = [];
  const lines: {
    runId: string;
    customerId: string | null;
    kind: string;
    lineKey: string;
    chargeId: string | null;
    careCreditId: string | null;
    outsidePaymentId: string | null;
    implementorId: string | null;
    implementorFeeCents: number;
    run: { clinicId: string; periodEnd: Date };
  }[] = [];
  const paid = new Set<string>();
  for (const part of chunks(ids)) {
    const [cs, ls, pls] = await Promise.all([
      prisma.customer.findMany({ where: { id: { in: part } }, select: { id: true, implementor: IMPLEMENTOR } }),
      prisma.payoutLine.findMany({
        where: { customerId: { in: part } },
        select: {
          runId: true,
          customerId: true,
          kind: true,
          lineKey: true,
          chargeId: true,
          careCreditId: true,
          outsidePaymentId: true,
          implementorId: true,
          implementorFeeCents: true,
          run: { select: { clinicId: true, periodEnd: true } },
        },
      }),
      prisma.payrollLine.findMany({ where: { kind: "commission", customerId: { in: part } }, select: { runId: true, customerId: true } }),
    ]);
    customers.push(...cs);
    lines.push(...ls.filter((l) => !excluded.has(l.runId)));
    for (const p of pls) if (p.customerId && p.runId !== opts.excludePayrollRunId) paid.add(p.customerId);
  }
  const outsideImp = new Map<string, ReturnType<typeof commissionOf>>();
  for (const part of chunks(outsideAnchors)) {
    for (const o of await prisma.outsidePayment.findMany({ where: { id: { in: part } }, select: { id: true, implementor: IMPLEMENTOR } })) {
      outsideImp.set(o.id, commissionOf(o.implementor));
    }
  }
  const customerImp = new Map(customers.map((c) => [c.id, commissionOf(c.implementor)]));
  const linesOf = new Map<string, typeof lines>();
  for (const l of lines) if (l.customerId) linesOf.set(l.customerId, [...(linesOf.get(l.customerId) ?? []), l]);

  for (const id of ids) {
    const anchor = anchors.get(id) ?? null;
    // A sale paid at the clinic logged with its own implementor earns them; logged with none, the patient's.
    const imp = (anchor?.source === "outside" ? outsideImp.get(anchor.id) : null) ?? customerImp.get(id) ?? null;
    const mine = (linesOf.get(id) ?? []).sort((a, b) => a.run.periodEnd.getTime() - b.run.periodEnd.getTime());
    const docked = mine.reduce((s, l) => s + l.implementorFeeCents, 0);
    const lastDock = [...mine].reverse().find((l) => l.implementorFeeCents > 0) ?? null;
    const paidAnchor = anchor
      ? mine.find(
          (l) =>
            (l.kind === "sale" || l.kind === "outside") &&
            ((anchor.source === "charge" && l.chargeId === anchor.id) ||
              (anchor.source === "carecredit" && l.careCreditId === anchor.id) ||
              (anchor.source === "outside" && l.outsidePaymentId === anchor.id)),
        )
      : undefined;
    const seq = mine.reduce((m, l) => {
      const n = l.kind === "commission" ? Number(l.lineKey.split(":").pop()) : 0;
      return Number.isFinite(n) && n > m ? n : m;
    }, 0);
    out.set(id, {
      customerId: id,
      anchor,
      implementor: anchor ? imp : null,
      owed: anchor && !anchor.imported && imp && imp.cents > 0 ? imp : null,
      dockedCents: docked,
      dockedImplementorId: lastDock?.implementorId ?? null,
      dockedClinicId: lastDock?.run.clinicId ?? null,
      anchorPaidByClinicId: paidAnchor?.run.clinicId ?? null,
      payrollPaid: paid.has(id),
      commissionSeq: seq,
    });
  }
  return out;
}
