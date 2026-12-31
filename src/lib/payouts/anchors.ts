/**
 * Each patient's one commission-bearing payment (rules.ts pickSaleAnchors),
 * read from all their sale payments ever: RevOS charges that aren't
 * renewals, Care Credit and sales paid at the clinic.
 */
import { prisma } from "../prisma";
import { netChargeAmountCents } from "../reporting";
import { pickSaleAnchors, RENEWAL_RE, type SalePayment } from "./rules";
import { chargebackTimelines } from "./sources";
import { chargedBackBefore, effectiveRefunded } from "../disputes/chargeback-math";

const CHUNK = 1000;
const chunks = <T,>(xs: T[]) => Array.from({ length: Math.ceil(xs.length / CHUNK) }, (_, i) => xs.slice(i * CHUNK, (i + 1) * CHUNK));

export const NOT_RENEWAL = { OR: [{ description: null }, { NOT: { description: { contains: "subscription renewal", mode: "insensitive" as const } } }] };

/**
 * Every sale payment of these patients, each marked whether money is still
 * collected. A charge the bank took back counts like a refund (JB, Dec 2026):
 * fully charged back, it's no longer the sale, so its commission comes back
 * the way a full refund's does.
 */
export async function salePaymentsOf(customerIds: string[]): Promise<(SalePayment & { imported: boolean })[]> {
  const ids = [...new Set(customerIds)];
  const out: (SalePayment & { imported: boolean })[] = [];
  for (const part of chunks(ids)) {
    const [charges, careCredits, outside] = await Promise.all([
      prisma.charge.findMany({
        where: { customerId: { in: part }, status: { in: ["paid", "refunded"] }, ...NOT_RENEWAL },
        select: { id: true, customerId: true, createdAt: true, amountCents: true, refundedCents: true, description: true },
      }),
      prisma.careCredit.findMany({ where: { customerId: { in: part }, amountCents: { gt: 0 } }, select: { id: true, customerId: true, collectedOn: true, importBatchId: true } }),
      prisma.outsidePayment.findMany({ where: { customerId: { in: part }, amountCents: { gt: 0 } }, select: { id: true, customerId: true, collectedOn: true, importBatchId: true } }),
    ]);
    const sales = charges.filter((c) => !RENEWAL_RE.test(c.description ?? ""));
    const chargebacks = await chargebackTimelines(sales);
    for (const c of sales) {
      // As it stands now (like refundedCents): every change RevOS knows of.
      const gone = effectiveRefunded(c.refundedCents, chargedBackBefore(chargebacks.get(c.id), new Date(8.64e15)));
      out.push({ customerId: c.customerId, source: "charge", id: c.id, at: c.createdAt, collected: netChargeAmountCents(c.amountCents, gone) > 0, imported: false });
    }
    for (const c of careCredits) out.push({ customerId: c.customerId, source: "carecredit", id: c.id, at: c.collectedOn, collected: true, imported: !!c.importBatchId });
    for (const o of outside) out.push({ customerId: o.customerId, source: "outside", id: o.id, at: o.collectedOn, collected: true, imported: !!o.importBatchId });
  }
  return out;
}

/** Each patient's sale anchor (or none when they have no sale payment with money collected). */
export async function saleAnchorsFor(customerIds: string[]): Promise<Map<string, SalePayment & { imported: boolean }>> {
  const payments = await salePaymentsOf(customerIds);
  return pickSaleAnchors(payments) as Map<string, SalePayment & { imported: boolean }>;
}
