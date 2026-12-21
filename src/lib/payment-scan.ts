/**
 * Unmatched payments: Fortis (where the money actually moves) against RevOS's
 * Charge rows, both ways, for a date range. Read-only; each row says which fix
 * applies (src/lib/payment-fix.ts, Admin → Fortis billing).
 *
 *  - In Fortis, not in RevOS: an approved sale RevOS never recorded (a webhook
 *    lost before Dec 2026, a charge made in the Fortis portal, a patient
 *    deleted after paying). Fix: record it on the patient, or explain it
 *    (not a patient payment, e.g. a company-card test).
 *  - Linkable: a RevOS row with no Fortis id (LunarPay days) that matches one
 *    Fortis sale on amount, card last four and day. Fix: link it.
 *  - Duplicate placeholders: a `recon:` row the old LunarPay reconciler made
 *    for a cycle a real, Fortis-backed charge of the same amount already
 *    covers (within 3 days). No money behind it. Fix: remove it.
 *  - In RevOS, not in Fortis: any other "paid" row with no money behind it.
 *  - Refunds not in RevOS: a Fortis refund no RevOS charge shows. Fix: record
 *    the refund on the charge for the sale it refunded (same card token).
 *  - Explained: sales a super admin marked as not a patient payment, and the
 *    refunds on the same card token that refund them.
 *  - Made outside RevOS: a Fortis transaction that didn't come through an API
 *    integration or Elements (trx_source_code other than 12 integration,
 *    13 Fortis recurring, 17 Elements), e.g. the portal's virtual terminal.
 *
 * Payments recorded by hand in RevOS (cash, Care Credit, other outside
 * payments) are OutsidePayment rows, not charges, so they never show here.
 *
 * Matching: by Fortis transaction id first. A refund matches the RevOS charge
 * of the sale it refunded: same card token, sale before the refund, the
 * charge's recorded refunds covering it. Fortis gives no link from a refund to
 * its sale, so the token is the tie.
 */
import { prisma } from "@/lib/prisma";
import { fortis, type FortisTransaction } from "@/lib/fortis";

const IN_REVOS_SOURCES = new Set([12, 13, 17]);
export const PAID_CODES = new Set([101, 102, 191]);
export const REFUND_CODE = 111;
const VOID_CODE = 201;
const DECLINED_CODE = 301;
/** A `recon:` row this close to a real charge of the same amount is a duplicate. */
export const DUPLICATE_WINDOW_MS = 3 * 86_400_000;

export type ScanFix = "record_or_explain" | "link" | "remove_duplicate" | "record_refund";

export type ScanRow = {
  fortisTransactionId?: string;
  chargeId?: string;
  customerId?: string | null;
  amountCents: number;
  day: string;
  lastFour?: string | null;
  kind: string;
  source?: number | null;
  /** The action that fixes this row, if one does. */
  fix?: ScanFix;
  /** link: the Fortis sale. remove_duplicate: the real charge it repeats. record_refund: the charge refunded. */
  ref?: string;
  /** explained rows: why. */
  reason?: string;
};

export type ScanResult = {
  from: string;
  to: string;
  fortis: { total: number; approvedSales: number; refunds: number; voids: number; declines: number };
  revos: { paidRows: number; refundedRows: number };
  matchedById: number;
  matchedByAmountCardDay: number;
  inFortisNotRevos: ScanRow[];
  linkable: ScanRow[];
  duplicatePlaceholders: ScanRow[];
  inRevosNotFortis: ScanRow[];
  refundsNotInRevos: ScanRow[];
  explained: ScanRow[];
  madeOutsideRevos: ScanRow[];
};

const day = (d: Date) => d.toISOString().slice(0, 10);
const tsDay = (ts?: number) => (ts ? day(new Date(ts * 1000)) : "");
export const fortisStatus = (t: FortisTransaction) => t.status_code ?? t.status_id ?? 0;
const source = (t: FortisTransaction & { trx_source_code?: number | null; trx_source_id?: number | null }) =>
  t.trx_source_code ?? t.trx_source_id ?? null;
const cents = (t: FortisTransaction) => Math.round(t.transaction_amount ?? 0);

/**
 * The sales on a card token that a refund could have refunded: approved, made
 * at or before the refund, for at least its amount. Newest first.
 */
export function salesARefundCouldBe(history: FortisTransaction[], refund: FortisTransaction): FortisTransaction[] {
  const at = refund.created_ts ?? Number.MAX_SAFE_INTEGER;
  return history
    .filter((s) => PAID_CODES.has(fortisStatus(s)) && (s.created_ts ?? 0) <= at && cents(s) >= cents(refund))
    .sort((a, b) => (b.created_ts ?? 0) - (a.created_ts ?? 0));
}

/** Fortis refund ids RevOS already recorded (a refund from RevOS, or one recorded from this scan). */
async function recordedRefundIds(): Promise<Set<string>> {
  const rows = await prisma.auditLog.findMany({
    where: { action: { in: ["charge.refund", "fortis_scan.record_refund", "fortis_scan.record"] } },
    select: { action: true, metadata: true },
  });
  const ids = new Set<string>();
  for (const r of rows) {
    try {
      const m = JSON.parse(r.metadata ?? "{}") as { fortisTransactionId?: unknown; refundTransactionId?: unknown; refundIds?: unknown };
      // fortis_scan.record names the sale in fortisTransactionId; only its refundIds are refunds.
      const named = r.action === "fortis_scan.record" ? [] : [m.fortisTransactionId, m.refundTransactionId];
      for (const v of [...named, ...(Array.isArray(m.refundIds) ? m.refundIds : [])]) if (typeof v === "string" && v) ids.add(v);
    } catch {
      // not JSON: nothing to read
    }
  }
  return ids;
}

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
  const notes = new Map(
    (await prisma.fortisTxnNote.findMany({ select: { fortisTransactionId: true, reason: true } })).map((n) => [n.fortisTransactionId, n.reason]),
  );

  const result: ScanResult = {
    from: day(opts.from),
    to: day(opts.to),
    fortis: {
      total: txns.length,
      approvedSales: txns.filter((t) => PAID_CODES.has(fortisStatus(t))).length,
      refunds: txns.filter((t) => fortisStatus(t) === REFUND_CODE).length,
      voids: txns.filter((t) => fortisStatus(t) === VOID_CODE).length,
      declines: txns.filter((t) => fortisStatus(t) === DECLINED_CODE).length,
    },
    revos: { paidRows: charges.length, refundedRows: charges.filter((c) => c.refundedCents > 0).length },
    matchedById: 0,
    matchedByAmountCardDay: 0,
    inFortisNotRevos: [],
    linkable: [],
    duplicatePlaceholders: [],
    inRevosNotFortis: [],
    refundsNotInRevos: [],
    explained: [],
    madeOutsideRevos: [],
  };

  for (const t of txns) {
    const src = source(t);
    if (src != null && !IN_REVOS_SOURCES.has(src)) {
      result.madeOutsideRevos.push({
        fortisTransactionId: String(t.id),
        amountCents: cents(t),
        day: tsDay(t.created_ts),
        lastFour: t.last_four ?? null,
        kind: `status ${fortisStatus(t)}`,
        source: src,
      });
    }
  }

  const byId = new Map(charges.filter((c) => c.fortisTransactionId).map((c) => [c.fortisTransactionId!, c]));
  const usedCharges = new Set<string>();
  const unmatchedTxns: FortisTransaction[] = [];
  for (const t of txns.filter((s) => PAID_CODES.has(fortisStatus(s)))) {
    const c = byId.get(String(t.id));
    if (c) {
      usedCharges.add(c.id);
      result.matchedById += 1;
    } else if (notes.has(String(t.id))) {
      result.explained.push({
        fortisTransactionId: String(t.id),
        amountCents: cents(t),
        day: tsDay(t.created_ts),
        lastFour: t.last_four ?? null,
        kind: "sale",
        source: source(t),
        reason: notes.get(String(t.id)),
      });
    } else {
      unmatchedTxns.push(t);
    }
  }

  // Amount + card + day for rows that only carry the old processor's id.
  const loose = charges.filter((c) => !usedCharges.has(c.id) && !c.fortisTransactionId);
  for (const t of unmatchedTxns) {
    const amount = cents(t);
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
      result.linkable.push({
        chargeId: hit.id,
        customerId: hit.customerId,
        fortisTransactionId: String(t.id),
        amountCents: amount,
        day: day(hit.createdAt),
        lastFour: t.last_four ?? null,
        kind: hit.lunarpayChargeId?.startsWith("recon:") ? "backfilled placeholder" : "no Fortis id",
        fix: "link",
        ref: String(t.id),
      });
    } else {
      result.inFortisNotRevos.push({
        fortisTransactionId: String(t.id),
        amountCents: amount,
        day: tDay,
        lastFour: t.last_four ?? null,
        kind: fortisStatus(t) === 102 ? "auth-only" : "sale",
        source: source(t),
        fix: "record_or_explain",
      });
    }
  }

  // Refunds. Matched by the card token to the sale they refunded, then to that
  // sale's RevOS charge, whose recorded refunds must still cover this one. A
  // refund RevOS recorded itself (its audit row names the Fortis refund id)
  // always matches.
  const refunds = txns.filter((s) => fortisStatus(s) === REFUND_CODE);
  if (refunds.length > 0) {
    const recorded = await recordedRefundIds();
    const refunded = await prisma.charge.findMany({
      where: { refundedCents: { gt: 0 } },
      select: { id: true, refundedCents: true, fortisTransactionId: true, paymentMethod: { select: { lastDigits: true } } },
    });
    const refundedByFortisId = new Map(refunded.filter((c) => c.fortisTransactionId).map((c) => [c.fortisTransactionId!, c]));
    const left = new Map(refunded.map((c) => [c.id, c.refundedCents]));
    const take = (chargeId: string, amount: number) => {
      const l = left.get(chargeId) ?? 0;
      if (l < amount) return false;
      left.set(chargeId, l - amount);
      return true;
    };
    const histories = new Map<string, FortisTransaction[]>();
    const history = async (token: string) => {
      if (!histories.has(token)) histories.set(token, await fortis.listByToken(token));
      return histories.get(token)!;
    };

    // Ones RevOS recorded first, so they use up their charge's refunds before a guess does.
    const unresolved: { t: FortisTransaction; candidates: FortisTransaction[] }[] = [];
    for (const t of [...refunds].sort((a, b) => Number(recorded.has(String(b.id))) - Number(recorded.has(String(a.id))))) {
      const amount = cents(t);
      const candidates = t.token_id ? salesARefundCouldBe(await history(t.token_id), t) : [];
      const viaToken = candidates.map((s) => refundedByFortisId.get(String(s.id))).find((c) => c && (left.get(c.id) ?? 0) >= amount);
      if (viaToken && take(viaToken.id, amount)) continue;
      if (recorded.has(String(t.id))) continue;
      unresolved.push({ t, candidates });
    }

    const saleIds = Array.from(new Set(unresolved.flatMap((u) => u.candidates.map((s) => String(s.id)))));
    const saleCharges = saleIds.length
      ? await prisma.charge.findMany({
          where: { fortisTransactionId: { in: saleIds } },
          select: { id: true, customerId: true, amountCents: true, refundedCents: true, fortisTransactionId: true },
        })
      : [];
    const chargeOfSale = new Map(saleCharges.map((c) => [c.fortisTransactionId!, c]));

    for (const { t, candidates } of unresolved) {
      const amount = cents(t);
      // Charges from LunarPay days may have no Fortis id; last four and amount.
      const legacy = refunded.find(
        (c) => !c.fortisTransactionId && (left.get(c.id) ?? 0) >= amount && !!t.last_four && c.paymentMethod?.lastDigits === t.last_four,
      );
      if (legacy && take(legacy.id, amount)) continue;

      const row: ScanRow = {
        fortisTransactionId: String(t.id),
        amountCents: amount,
        day: tsDay(t.created_ts),
        lastFour: t.last_four ?? null,
        kind: "refund",
        source: source(t),
      };
      const explainedSale = candidates.find((s) => notes.has(String(s.id)));
      if (explainedSale) {
        result.explained.push({ ...row, reason: `refund of ${explainedSale.id}: ${notes.get(String(explainedSale.id))}` });
        continue;
      }
      // The newest sale it could refund that RevOS has, with room for it.
      const charge = candidates
        .map((s) => chargeOfSale.get(String(s.id)))
        .find((c) => c && c.amountCents - c.refundedCents >= amount);
      if (charge) {
        result.refundsNotInRevos.push({ ...row, chargeId: charge.id, customerId: charge.customerId, fix: "record_refund", ref: charge.id });
      } else {
        result.refundsNotInRevos.push({ ...row, kind: candidates.length ? "refund (its sale isn't in RevOS)" : "refund (no sale on that card)" });
      }
    }
  }

  // RevOS "paid" rows inside the range that nothing in Fortis backs.
  const unbacked = charges.filter(
    (c) =>
      !usedCharges.has(c.id) &&
      c.createdAt >= opts.from &&
      c.createdAt <= opts.to &&
      !(c.status === "refunded" && c.refundedCents >= c.amountCents && !c.fortisTransactionId),
  );
  const claimed = new Set<string>();
  for (const c of unbacked) {
    const row: ScanRow = {
      chargeId: c.id,
      customerId: c.customerId,
      fortisTransactionId: c.fortisTransactionId ?? undefined,
      amountCents: c.amountCents,
      day: day(c.createdAt),
      lastFour: c.paymentMethod?.lastDigits ?? null,
      kind: c.lunarpayChargeId?.startsWith("recon:") ? "backfilled placeholder" : c.status,
    };
    const real = c.lunarpayChargeId?.startsWith("recon:") && !c.fortisTransactionId ? await findDuplicateOf(c, claimed) : null;
    if (real) {
      claimed.add(real.id);
      result.duplicatePlaceholders.push({ ...row, kind: "duplicate placeholder", fix: "remove_duplicate", ref: real.id });
    } else {
      result.inRevosNotFortis.push(row);
    }
  }
  return result;
}

type Placeholder = { id: string; customerId: string; amountCents: number; createdAt: Date; lunarpayChargeId: string | null };

/**
 * The real, Fortis-backed charge a `recon:` placeholder from the old LunarPay
 * reconciler repeats, or null:
 *  - an installment (`recon:schedule:<plan>:<item>`): the charge the patient's
 *    plan itself names for that item (its fortisTransactionId), same amount;
 *  - a renewal (`recon:sub:...`): a charge of the same patient and amount
 *    within 3 days (a monthly cycle never repeats that close).
 * `claimed` holds real charges already paired with a placeholder, so one real
 * charge never stands behind two.
 */
export async function findDuplicateOf(p: Placeholder, claimed: Set<string> = new Set()): Promise<{ id: string; fortisTransactionId: string | null } | null> {
  const item = /^recon:schedule:\d+:(\d+)$/.exec(p.lunarpayChargeId ?? "")?.[1];
  if (item) {
    const plans = await prisma.paymentSchedule.findMany({ where: { customerId: p.customerId }, select: { paymentsJson: true } });
    for (const plan of plans) {
      let items: { id?: unknown; fortisTransactionId?: unknown; status?: unknown }[] = [];
      try {
        const parsed = JSON.parse(plan.paymentsJson ?? "[]");
        if (Array.isArray(parsed)) items = parsed;
      } catch {
        continue;
      }
      const it = items.find((x) => String(x.id) === item && x.status === "paid" && typeof x.fortisTransactionId === "string");
      if (!it) continue;
      const real = await prisma.charge.findUnique({
        where: { fortisTransactionId: it.fortisTransactionId as string },
        select: { id: true, customerId: true, amountCents: true, fortisTransactionId: true },
      });
      if (real && real.id !== p.id && real.customerId === p.customerId && real.amountCents === p.amountCents && !claimed.has(real.id)) return real;
    }
    return null;
  }
  if (!p.lunarpayChargeId?.startsWith("recon:sub:")) return null;
  const near = await prisma.charge.findMany({
    where: {
      customerId: p.customerId,
      amountCents: p.amountCents,
      fortisTransactionId: { not: null },
      status: { in: ["paid", "refunded"] },
      createdAt: { gte: new Date(p.createdAt.getTime() - DUPLICATE_WINDOW_MS), lte: new Date(p.createdAt.getTime() + DUPLICATE_WINDOW_MS) },
      id: { not: p.id },
    },
    select: { id: true, createdAt: true, fortisTransactionId: true },
  });
  return (
    near
      .filter((r) => !claimed.has(r.id))
      .sort((a, b) => Math.abs(a.createdAt.getTime() - p.createdAt.getTime()) - Math.abs(b.createdAt.getTime() - p.createdAt.getTime()))[0] ?? null
  );
}
