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
 *    refunds on the same card token that refund them (each marked sale's
 *    amount covers refunds once; an unmarked sale in between stops the match).
 *  - Made outside RevOS: a Fortis transaction that didn't come through an API
 *    integration or Elements (trx_source_code other than 12 integration,
 *    13 Fortis recurring, 17 Elements), e.g. the portal's virtual terminal.
 *
 * Payments recorded by hand in RevOS (cash, Care Credit, other outside
 * payments) are OutsidePayment rows, not charges, so they never show here.
 *
 * Matching: by Fortis transaction id first. A row from LunarPay days is
 * linkable only on proof: same amount, a day either side, the patient's own
 * card (its Fortis token, or both last fours), and no other pairing possible
 * either way. A refund matches the RevOS charge of a sale it could have
 * refunded (same card token, sale before it) whose recorded refunds still
 * cover it; to fix one, only the newest such sale counts (anything else goes
 * to a person). Fortis gives no link from a refund to its sale, so the token
 * is the tie.
 */
import { prisma } from "@/lib/prisma";
import { fortis, type FortisTransaction } from "@/lib/fortis";

const IN_REVOS_SOURCES = new Set([12, 13, 17]);
export const PAID_CODES = new Set([101, 102, 191]);
/** Sales that moved money (102 is only a hold). */
export const SALE_CODES = new Set([101, 191]);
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
    .filter((s) => SALE_CODES.has(fortisStatus(s)) && s.reason_code_id === 1000 && (s.created_ts ?? 0) <= at && cents(s) >= cents(refund))
    .sort((a, b) => (b.created_ts ?? 0) - (a.created_ts ?? 0));
}

/**
 * Whether a Fortis sale was on this patient's card: a saved card with its
 * token must be theirs, and when both sides know the last four they must be
 * the same (a patient can pay two plans from two cards). With neither, no.
 */
export function isSameCard(tokenOwner: string | undefined, customerId: string, fortisLastFour?: string | null, chargeLastFour?: string | null): boolean {
  if (tokenOwner && tokenOwner !== customerId) return false;
  if (fortisLastFour && chargeLastFour) return fortisLastFour === chargeLastFour;
  return !!tokenOwner;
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
      status: { in: ["paid", "refunded", "pending", "authorized"] },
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

  // Rows from LunarPay days (no Fortis id): linkable only on proof, and only
  // when the pairing is the one possible both ways.
  const loose = charges.filter((c) => !usedCharges.has(c.id) && !c.fortisTransactionId && (c.status === "paid" || c.status === "refunded"));
  const tokens = Array.from(new Set(unmatchedTxns.map((t) => t.token_id).filter((x): x is string => !!x)));
  const cardOwner = new Map(
    tokens.length
      ? (
          await prisma.paymentMethod.findMany({ where: { fortisAccountVaultId: { in: tokens } }, select: { fortisAccountVaultId: true, customerId: true } })
        ).map((p) => [p.fortisAccountVaultId!, p.customerId])
      : [],
  );
  const pairs: { t: FortisTransaction; c: (typeof loose)[number] }[] = [];
  for (const t of unmatchedTxns) {
    if (!SALE_CODES.has(fortisStatus(t))) continue;
    const at = (t.created_ts ?? 0) * 1000;
    for (const c of loose) {
      if (c.amountCents !== cents(t) || Math.abs(c.createdAt.getTime() - at) > 2 * 86_400_000) continue;
      if (isSameCard(cardOwner.get(t.token_id ?? ""), c.customerId, t.last_four, c.paymentMethod?.lastDigits)) pairs.push({ t, c });
    }
  }
  const perTxn = new Map<string, number>();
  const perCharge = new Map<string, number>();
  for (const p of pairs) {
    perTxn.set(String(p.t.id), (perTxn.get(String(p.t.id)) ?? 0) + 1);
    perCharge.set(p.c.id, (perCharge.get(p.c.id) ?? 0) + 1);
  }
  const linked = new Set<string>();
  for (const { t, c } of pairs) {
    if (perTxn.get(String(t.id)) !== 1 || perCharge.get(c.id) !== 1) continue;
    usedCharges.add(c.id);
    linked.add(String(t.id));
    result.matchedByAmountCardDay += 1;
    result.linkable.push({
      chargeId: c.id,
      customerId: c.customerId,
      fortisTransactionId: String(t.id),
      amountCents: c.amountCents,
      day: day(c.createdAt),
      lastFour: t.last_four ?? null,
      kind: c.lunarpayChargeId?.startsWith("recon:") ? "backfilled placeholder" : "no Fortis id",
      fix: "link",
      ref: String(t.id),
    });
  }
  for (const t of unmatchedTxns) {
    if (linked.has(String(t.id))) continue;
    const several = (perTxn.get(String(t.id)) ?? 0) > 1;
    const hold = fortisStatus(t) === 102;
    result.inFortisNotRevos.push({
      fortisTransactionId: String(t.id),
      amountCents: cents(t),
      day: tsDay(t.created_ts),
      lastFour: t.last_four ?? null,
      kind: hold ? "hold (auth-only)" : several ? "sale (more than one RevOS row could be it)" : "sale",
      source: source(t),
      fix: hold ? undefined : "record_or_explain",
    });
  }

  // Refunds. Matched by the card token to a sale it could have refunded, then
  // to that sale's RevOS charge, whose recorded refunds must still cover it. A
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
    // Each card's history once, a few at a time.
    const histories = new Map<string, FortisTransaction[]>();
    const refundTokens = Array.from(new Set(refunds.map((t) => t.token_id).filter((x): x is string => !!x)));
    for (let i = 0; i < refundTokens.length; i += 5) {
      const batch = refundTokens.slice(i, i + 5);
      const got = await Promise.all(batch.map((tok) => fortis.listByToken(tok)));
      batch.forEach((tok, j) => histories.set(tok, got[j]));
    }

    // Ones RevOS recorded first, so they use up their charge's refunds before a guess does.
    const unresolved: { t: FortisTransaction; candidates: FortisTransaction[] }[] = [];
    for (const t of [...refunds].sort((a, b) => Number(recorded.has(String(b.id))) - Number(recorded.has(String(a.id))))) {
      const amount = cents(t);
      const candidates = t.token_id ? salesARefundCouldBe(histories.get(t.token_id) ?? [], t) : [];
      const viaToken = candidates.map((s) => refundedByFortisId.get(String(s.id))).find((c) => c && (left.get(c.id) ?? 0) >= amount);
      if (viaToken && take(viaToken.id, amount)) continue;
      if (recorded.has(String(t.id))) continue;
      unresolved.push({ t, candidates });
    }

    const newest = Array.from(new Set(unresolved.map((u) => u.candidates[0]).filter(Boolean).map((s) => String(s.id))));
    const saleCharges = newest.length
      ? await prisma.charge.findMany({
          where: { fortisTransactionId: { in: newest } },
          select: { id: true, customerId: true, amountCents: true, refundedCents: true, status: true, fortisTransactionId: true },
        })
      : [];
    const chargeOfSale = new Map(saleCharges.map((c) => [c.fortisTransactionId!, c]));
    // A marked sale covers refunds up to its own amount.
    const explainedLeft = new Map<string, number>();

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
      const sale = candidates[0];
      // Explained: the newest marked sale on the card with room for it, walking
      // back only through marked sales (an unmarked one could be the real match,
      // so the walk stops there and a person decides).
      let marked: FortisTransaction | null = null;
      for (const c of candidates) {
        if (!notes.has(String(c.id))) break;
        if ((explainedLeft.get(String(c.id)) ?? cents(c)) >= amount) {
          marked = c;
          break;
        }
      }
      if (marked) {
        explainedLeft.set(String(marked.id), (explainedLeft.get(String(marked.id)) ?? cents(marked)) - amount);
        result.explained.push({ ...row, reason: `refund of ${marked.id}: ${notes.get(String(marked.id))}` });
        continue;
      }
      // Only the newest sale it could refund: RevOS has it, it's a payment, and it has room.
      const charge = sale ? chargeOfSale.get(String(sale.id)) : undefined;
      if (charge && (charge.status === "paid" || charge.status === "refunded") && charge.amountCents - charge.refundedCents >= amount) {
        result.refundsNotInRevos.push({ ...row, chargeId: charge.id, customerId: charge.customerId, fix: "record_refund", ref: charge.id });
      } else {
        result.refundsNotInRevos.push({
          ...row,
          kind: !sale ? "refund (no sale on that card)" : !charge ? "refund (its sale isn't in RevOS)" : "refund (needs a person)",
        });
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
  const claimed = await claimedRealCharges();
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

/** Real charges already paired with a removed placeholder (fortis_scan.remove_duplicate), so none stands behind two. */
export async function claimedRealCharges(): Promise<Set<string>> {
  const rows = await prisma.auditLog.findMany({ where: { action: "fortis_scan.remove_duplicate" }, select: { metadata: true } });
  const out = new Set<string>();
  for (const r of rows) {
    try {
      const m = JSON.parse(r.metadata ?? "{}") as { duplicateOf?: unknown };
      if (typeof m.duplicateOf === "string") out.add(m.duplicateOf);
    } catch {
      // not JSON
    }
  }
  return out;
}

/**
 * The real charge a `recon:` placeholder from the old LunarPay reconciler
 * repeats, or null. The real one must be Fortis-backed, paid and never
 * refunded (a refunded one may be the duplicate, and the placeholder the
 * payment that was kept), and not already behind another placeholder:
 *  - an installment (`recon:schedule:<plan>:<item>`): the charge that plan
 *    (LunarPay plan id <plan>) names for that item, same amount;
 *  - a renewal (`recon:sub:...`): a charge of the same patient and amount
 *    within 3 days (a monthly cycle never repeats that close).
 * removeDuplicate also checks Fortis before deleting (payment-fix.ts).
 */
export async function findDuplicateOf(p: Placeholder, claimed: Set<string> = new Set()): Promise<{ id: string; fortisTransactionId: string | null } | null> {
  const isReal = (r: { id: string; status: string; refundedCents: number; customerId: string; amountCents: number }) =>
    r.id !== p.id && r.status === "paid" && r.refundedCents === 0 && r.customerId === p.customerId && r.amountCents === p.amountCents && !claimed.has(r.id);
  const sched = /^recon:schedule:(\d+):(\d+)$/.exec(p.lunarpayChargeId ?? "");
  if (sched) {
    const plan = await prisma.paymentSchedule.findFirst({
      where: { customerId: p.customerId, lunarpayScheduleId: Number(sched[1]) },
      select: { paymentsJson: true },
    });
    let items: { id?: unknown; fortisTransactionId?: unknown; status?: unknown }[] = [];
    try {
      const parsed = JSON.parse(plan?.paymentsJson ?? "[]");
      if (Array.isArray(parsed)) items = parsed;
    } catch {
      return null;
    }
    const it = items.find((x) => String(x.id) === sched[2] && x.status === "paid" && typeof x.fortisTransactionId === "string");
    if (!it) return null;
    const real = await prisma.charge.findUnique({
      where: { fortisTransactionId: it.fortisTransactionId as string },
      select: { id: true, customerId: true, amountCents: true, status: true, refundedCents: true, fortisTransactionId: true },
    });
    return real && isReal(real) ? real : null;
  }
  if (!p.lunarpayChargeId?.startsWith("recon:sub:")) return null;
  const near = await prisma.charge.findMany({
    where: {
      customerId: p.customerId,
      amountCents: p.amountCents,
      fortisTransactionId: { not: null },
      status: "paid",
      refundedCents: 0,
      createdAt: { gte: new Date(p.createdAt.getTime() - DUPLICATE_WINDOW_MS), lte: new Date(p.createdAt.getTime() + DUPLICATE_WINDOW_MS) },
      id: { not: p.id },
    },
    select: { id: true, customerId: true, amountCents: true, status: true, refundedCents: true, createdAt: true, fortisTransactionId: true },
  });
  return (
    near
      .filter(isReal)
      .sort((a, b) => Math.abs(a.createdAt.getTime() - p.createdAt.getTime()) - Math.abs(b.createdAt.getTime() - p.createdAt.getTime()))[0] ?? null
  );
}
