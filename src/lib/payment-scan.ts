/**
 * Unmatched payments: Fortis (where the money actually moves) against RevOS's
 * Charge rows, both ways, for a date range. Read-only.
 *
 *  - In Fortis, not in RevOS: an approved charge or refund RevOS never
 *    recorded (a webhook lost before Dec 2026, a charge made in the Fortis portal).
 *  - In RevOS, not in Fortis: a "paid" row with no money behind it.
 *  - Made outside RevOS: a Fortis transaction that didn't come through an API
 *    integration or Elements (trx_source_code other than 12 integration,
 *    13 Fortis recurring, 17 Elements), e.g. the portal's virtual terminal.
 *    After the Dec 2026 processor leak, these are the ones to look at first.
 *
 * Matching: by Fortis transaction id first. Rows from before Dec 2026 may
 * still have only the old processor's id (lunarpayChargeId), so the rest
 * match on amount, card last four and day (one day either side for time
 * zones), each Fortis transaction used once.
 */
import { prisma } from "@/lib/prisma";
import { fortis, type FortisTransaction } from "@/lib/fortis";

const IN_REVOS_SOURCES = new Set([12, 13, 17]);
const PAID_CODES = new Set([101, 102, 191]);
const REFUND_CODE = 111;
const VOID_CODE = 201;
const DECLINED_CODE = 301;

export type ScanRow = {
  fortisTransactionId?: string;
  chargeId?: string;
  customerId?: string | null;
  amountCents: number;
  day: string;
  lastFour?: string | null;
  kind: string;
  source?: number | null;
};

export type ScanResult = {
  from: string;
  to: string;
  fortis: { total: number; approvedSales: number; refunds: number; voids: number; declines: number };
  revos: { paidRows: number; refundedRows: number };
  matchedById: number;
  matchedByAmountCardDay: number;
  inFortisNotRevos: ScanRow[];
  inRevosNotFortis: ScanRow[];
  madeOutsideRevos: ScanRow[];
  refundsNotInRevos: ScanRow[];
};

const day = (d: Date) => d.toISOString().slice(0, 10);
const tsDay = (ts?: number) => (ts ? day(new Date(ts * 1000)) : "");
const status = (t: FortisTransaction) => t.status_code ?? t.status_id ?? 0;
const source = (t: FortisTransaction & { trx_source_code?: number | null; trx_source_id?: number | null }) =>
  t.trx_source_code ?? t.trx_source_id ?? null;

export async function scanUnmatchedPayments(opts: { from: Date; to: Date }): Promise<ScanResult> {
  const fromTs = Math.floor(opts.from.getTime() / 1000);
  const toTs = Math.floor(opts.to.getTime() / 1000);
  const txns: FortisTransaction[] = [];
  for (let page = 1; page < 500; page++) {
    const r = await fortis.listTransactions({ fromTs, toTs, page });
    txns.push(...r.list);
    if (!r.more || r.list.length === 0) break;
  }

  // RevOS rows a day either side, so time-zone edges still match.
  const charges = await prisma.charge.findMany({
    where: {
      createdAt: { gte: new Date(opts.from.getTime() - 86_400_000), lte: new Date(opts.to.getTime() + 86_400_000) },
      status: { in: ["paid", "refunded", "pending"] },
    },
    select: {
      id: true,
      customerId: true,
      amountCents: true,
      refundedCents: true,
      status: true,
      createdAt: true,
      fortisTransactionId: true,
      lunarpayChargeId: true,
      paymentMethod: { select: { lastDigits: true } },
    },
  });

  const sales = txns.filter((t) => PAID_CODES.has(status(t)) || status(t) === REFUND_CODE);
  const result: ScanResult = {
    from: day(opts.from),
    to: day(opts.to),
    fortis: {
      total: txns.length,
      approvedSales: txns.filter((t) => PAID_CODES.has(status(t))).length,
      refunds: txns.filter((t) => status(t) === REFUND_CODE).length,
      voids: txns.filter((t) => status(t) === VOID_CODE).length,
      declines: txns.filter((t) => status(t) === DECLINED_CODE).length,
    },
    revos: { paidRows: charges.length, refundedRows: charges.filter((c) => c.refundedCents > 0).length },
    matchedById: 0,
    matchedByAmountCardDay: 0,
    inFortisNotRevos: [],
    inRevosNotFortis: [],
    madeOutsideRevos: [],
    refundsNotInRevos: [],
  };

  for (const t of txns) {
    const src = source(t);
    if (src != null && !IN_REVOS_SOURCES.has(src)) {
      result.madeOutsideRevos.push({
        fortisTransactionId: String(t.id),
        amountCents: Math.round(t.transaction_amount ?? 0),
        day: tsDay(t.created_ts),
        lastFour: t.last_four ?? null,
        kind: `status ${status(t)}`,
        source: src,
      });
    }
  }

  const byId = new Map(charges.filter((c) => c.fortisTransactionId).map((c) => [c.fortisTransactionId!, c]));
  const usedCharges = new Set<string>();
  const unmatchedTxns: FortisTransaction[] = [];
  for (const t of sales.filter((s) => PAID_CODES.has(status(s)))) {
    const c = byId.get(String(t.id));
    if (c) {
      usedCharges.add(c.id);
      result.matchedById += 1;
    } else {
      unmatchedTxns.push(t);
    }
  }

  // Amount + card + day for rows that only carry the old processor's id.
  const loose = charges.filter((c) => !usedCharges.has(c.id) && !c.fortisTransactionId);
  for (const t of unmatchedTxns) {
    const amount = Math.round(t.transaction_amount ?? 0);
    const tDay = tsDay(t.created_ts);
    const near = new Set([tDay, day(new Date(Date.parse(`${tDay}T00:00:00Z`) - 86_400_000)), day(new Date(Date.parse(`${tDay}T00:00:00Z`) + 86_400_000))]);
    const hit = loose.find(
      (c) =>
        !usedCharges.has(c.id) &&
        c.amountCents === amount &&
        near.has(day(c.createdAt)) &&
        (!t.last_four || !c.paymentMethod?.lastDigits || c.paymentMethod.lastDigits === t.last_four),
    );
    if (hit) {
      usedCharges.add(hit.id);
      result.matchedByAmountCardDay += 1;
    } else {
      result.inFortisNotRevos.push({
        fortisTransactionId: String(t.id),
        amountCents: amount,
        day: tDay,
        lastFour: t.last_four ?? null,
        kind: status(t) === 102 ? "auth-only" : "sale",
        source: source(t),
      });
    }
  }

  // Refunds Fortis made that RevOS doesn't show: matched to a refunded RevOS
  // charge (any date) by the original transaction when Fortis gives it, else
  // by card last four and an amount the charge's refunds cover.
  const refunded = await prisma.charge.findMany({
    where: { refundedCents: { gt: 0 } },
    select: { id: true, refundedCents: true, fortisTransactionId: true, paymentMethod: { select: { lastDigits: true } } },
  });
  const usedRefunds = new Set<string>();
  for (const t of sales.filter((s) => status(s) === REFUND_CODE)) {
    const amount = Math.round(t.transaction_amount ?? 0);
    const prev = (t as { previous_transaction_id?: string | null }).previous_transaction_id ?? null;
    const hit =
      (prev && refunded.find((c) => c.fortisTransactionId === prev && !usedRefunds.has(c.id))) ||
      refunded.find(
        (c) =>
          !usedRefunds.has(c.id) &&
          c.refundedCents >= amount &&
          !!t.last_four &&
          c.paymentMethod?.lastDigits === t.last_four,
      );
    if (hit) {
      usedRefunds.add(hit.id);
      continue;
    }
    result.refundsNotInRevos.push({
      fortisTransactionId: String(t.id),
      amountCents: amount,
      day: tsDay(t.created_ts),
      lastFour: t.last_four ?? null,
      kind: "refund",
      source: source(t),
    });
  }

  // RevOS "paid" rows inside the range that nothing in Fortis backs.
  for (const c of charges) {
    if (usedCharges.has(c.id)) continue;
    if (c.createdAt < opts.from || c.createdAt > opts.to) continue;
    if (c.status === "refunded" && c.refundedCents >= c.amountCents && !c.fortisTransactionId) continue;
    result.inRevosNotFortis.push({
      chargeId: c.id,
      customerId: c.customerId,
      fortisTransactionId: c.fortisTransactionId ?? undefined,
      amountCents: c.amountCents,
      day: day(c.createdAt),
      lastFour: c.paymentMethod?.lastDigits ?? null,
      kind: c.lunarpayChargeId?.startsWith("recon:") ? "backfilled placeholder" : c.status,
    });
  }
  return result;
}
