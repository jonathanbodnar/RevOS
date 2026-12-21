/**
 * Fixes for the unmatched-payments scan (src/lib/payment-scan.ts). Fortis is
 * the truth: each fix checks the transaction there first, refuses anything
 * that doesn't fit or could fit more than one way, and writes its change and
 * one fortis_scan.* audit row together (one transaction: the guarded write
 * first, and the audit row only if it changed what was read), so any fix can
 * be undone exactly and two people can't both apply it.
 * Super admins run them from Admin → Fortis billing; the clean-up workflow
 * (/api/cron/fix-unmatched) runs link, remove duplicate and explain.
 *
 *  - link:             give a RevOS row from LunarPay days its Fortis sale id.
 *  - removeDuplicate:  delete a `recon:` placeholder that repeats a real charge.
 *  - recordSale:       record a Fortis sale RevOS never did on a patient.
 *  - recordRefund:     record a Fortis refund on the charge it refunded.
 *  - explain / unexplain: mark a Fortis sale as not a patient payment.
 */
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { fortis, FORTIS_ID, type FortisTransaction } from "@/lib/fortis";
import { INSTALLMENT_DESCRIPTION, RENEWAL_DESCRIPTION } from "@/lib/billing";
import {
  claimedRealCharges,
  DUPLICATE_WINDOW_MS,
  findDuplicateOf,
  fortisStatus,
  isSameCard,
  REFUND_CODE,
  SALE_CODES,
  salesARefundCouldBe,
} from "@/lib/payment-scan";

export class FixError extends Error {
  status: number;
  constructor(message: string, status = 409) {
    super(message);
    this.status = status;
  }
}

export type FixActor = { id: string | null; role: string | null };

const APPROVED = 1000;
const DAY_MS = 86_400_000;
const cents = (t: FortisTransaction) => Math.round(t.transaction_amount ?? 0);
const fortisAt = (t: FortisTransaction) => (t.created_ts ? new Date(t.created_ts * 1000) : null);

type Tx = Prisma.TransactionClient;

/** The fix's audit row, written inside its transaction (after the guarded write succeeded). */
function audit(tx: Tx, actor: FixActor, clinicId: string | null, action: string, targetType: string, targetId: string, metadata: Record<string, unknown>) {
  return tx.auditLog.create({
    data: { actorId: actor.id, actorRole: actor.role, clinicId, action, targetType, targetId, metadata: JSON.stringify(metadata) },
  });
}

async function approved(id: string, kind: "sale" | "refund"): Promise<FortisTransaction> {
  if (!FORTIS_ID.test(id)) throw new FixError("That isn't a Fortis transaction id.", 400);
  const t = await fortis.getTransaction(id);
  const s = fortisStatus(t);
  if (kind === "sale" && s === 102) throw new FixError(`Fortis ${id} is a hold (authorization), not a payment.`);
  const ok = kind === "sale" ? SALE_CODES.has(s) : s === REFUND_CODE;
  if (!ok || t.reason_code_id !== APPROVED) {
    throw new FixError(`Fortis ${id} isn't an approved ${kind} (status ${s}, code ${t.reason_code_id}).`);
  }
  return t;
}

async function notRecorded(fortisTransactionId: string) {
  const c = await prisma.charge.findUnique({ where: { fortisTransactionId }, select: { id: true } });
  if (c) throw new FixError(`Fortis ${fortisTransactionId} is already on charge ${c.id}.`);
}

async function notExplained(fortisTransactionId: string) {
  if (await prisma.fortisTxnNote.findUnique({ where: { fortisTransactionId } })) {
    throw new FixError("That sale is marked as not a patient payment; remove the note first.");
  }
}

/** The sale was on the patient's card (payment-scan.ts isSameCard). */
export async function sameCard(customerId: string, t: FortisTransaction, chargeLastFour: string | null | undefined): Promise<boolean> {
  const card = t.token_id ? await prisma.paymentMethod.findUnique({ where: { fortisAccountVaultId: t.token_id }, select: { customerId: true } }) : null;
  return isSameCard(card?.customerId, customerId, t.last_four, chargeLastFour);
}

/**
 * Give a charge with no Fortis id the Fortis sale it is: same amount, a day
 * either side, the patient's card. The scan offers it only when that pairing
 * is the only one possible both ways.
 */
export async function linkCharge(input: { chargeId: string; fortisTransactionId: string }, actor: FixActor, dryRun = false) {
  const c = await prisma.charge.findUnique({ where: { id: input.chargeId }, include: { paymentMethod: { select: { lastDigits: true } } } });
  if (!c) throw new FixError("No such charge.", 404);
  if (c.fortisTransactionId) throw new FixError(`Charge ${c.id} already has Fortis ${c.fortisTransactionId}.`);
  if (c.status !== "paid" && c.status !== "refunded") throw new FixError(`Charge ${c.id} is ${c.status}, not a payment.`);
  const t = await approved(input.fortisTransactionId, "sale");
  if (cents(t) !== c.amountCents) throw new FixError(`Fortis ${t.id} is ${cents(t)} cents; the charge is ${c.amountCents}.`);
  const at = fortisAt(t);
  if (!at || Math.abs(at.getTime() - c.createdAt.getTime()) > 2 * DAY_MS) throw new FixError(`Fortis ${t.id} isn't from the charge's day.`);
  if (!(await sameCard(c.customerId, t, c.paymentMethod?.lastDigits))) throw new FixError(`Fortis ${t.id} isn't on this patient's card.`);
  await notRecorded(t.id);
  await notExplained(t.id);
  if (dryRun) return { chargeId: c.id, fortisTransactionId: t.id };
  await prisma.$transaction(async (tx) => {
    const written = await tx.charge.updateMany({ where: { id: c.id, fortisTransactionId: null }, data: { fortisTransactionId: t.id } });
    if (written.count !== 1) throw new FixError("Someone changed that charge just now; scan again.");
    await audit(tx, actor, c.clinicId, "fortis_scan.link", "Charge", c.id, { fortisTransactionId: t.id, amountCents: c.amountCents, lunarpayChargeId: c.lunarpayChargeId });
  });
  return { chargeId: c.id, fortisTransactionId: t.id };
}

/**
 * Delete a `recon:` placeholder the old LunarPay reconciler made for a payment
 * a real charge already records (findDuplicateOf), after checking Fortis: it
 * must have no sale of that amount within 3 days that RevOS hasn't recorded,
 * so the placeholder can't be the only record of a payment. Only an untouched
 * row: paid, never refunded, on no payout, payroll, billing or fee row. The
 * audit row keeps every field, so it can be put back.
 */
export async function removeDuplicate(input: { chargeId: string }, actor: FixActor, dryRun = false) {
  const c = await prisma.charge.findUnique({ where: { id: input.chargeId } });
  if (!c) throw new FixError("No such charge.", 404);
  if (!c.lunarpayChargeId?.startsWith("recon:") || c.fortisTransactionId) {
    throw new FixError("Only a reconciler placeholder with no Fortis id can be removed.");
  }
  if (c.status !== "paid" || c.refundedCents > 0) throw new FixError("That placeholder isn't a plain paid row; check it by hand.");
  const real = await findDuplicateOf(c, await claimedRealCharges());
  if (!real) throw new FixError("No real charge records this payment; it may be the only record of one.");
  const [payout, payroll, attempts, fees] = await Promise.all([
    prisma.payoutLine.count({ where: { chargeId: c.id } }),
    prisma.payrollLine.count({ where: { chargeId: c.id } }),
    prisma.billingAttempt.count({ where: { chargeId: c.id } }),
    prisma.noShowFee.count({ where: { chargeId: c.id } }),
  ]);
  if (payout + payroll + attempts + fees > 0) throw new FixError("That placeholder is on a payout, payroll, billing or fee row; check it by hand.");
  const loose = await unrecordedSalesNear(c.amountCents, c.createdAt);
  if (loose.length) throw new FixError(`Fortis has a sale of that amount near then that RevOS hasn't recorded (${loose.join(", ")}); link that instead.`);
  if (dryRun) return { chargeId: c.id, duplicateOf: real.id };
  const removed = { ...c, createdAt: c.createdAt.toISOString(), followUpAt: c.followUpAt?.toISOString() ?? null };
  await prisma.$transaction(async (tx) => {
    const gone = await tx.charge.deleteMany({ where: { id: c.id, fortisTransactionId: null, status: "paid", refundedCents: 0 } });
    if (gone.count !== 1) throw new FixError("Someone changed that charge just now; scan again.");
    await audit(tx, actor, c.clinicId, "fortis_scan.remove_duplicate", "Charge", c.id, { duplicateOf: real.id, duplicateOfFortisId: real.fortisTransactionId, removed });
  });
  return { chargeId: c.id, duplicateOf: real.id };
}

/** Approved Fortis sales of this amount within 3 days of `at` that no charge records. */
async function unrecordedSalesNear(amountCents: number, at: Date): Promise<string[]> {
  const fromTs = Math.floor((at.getTime() - DUPLICATE_WINDOW_MS) / 1000);
  const toTs = Math.floor((at.getTime() + DUPLICATE_WINDOW_MS) / 1000);
  const sales: FortisTransaction[] = [];
  for (let page = 1; page < 50; page++) {
    const r = await fortis.listTransactions({ fromTs, toTs, page });
    sales.push(...r.list.filter((t) => SALE_CODES.has(fortisStatus(t)) && t.reason_code_id === APPROVED && cents(t) === amountCents));
    if (!r.more || r.list.length === 0) break;
  }
  if (!sales.length) return [];
  const ids = sales.map((t) => String(t.id));
  const [recorded, notes] = await Promise.all([
    prisma.charge.findMany({ where: { fortisTransactionId: { in: ids } }, select: { fortisTransactionId: true } }),
    prisma.fortisTxnNote.findMany({ where: { fortisTransactionId: { in: ids } }, select: { fortisTransactionId: true } }),
  ]);
  const known = new Set([...recorded.map((r) => r.fortisTransactionId), ...notes.map((n) => n.fortisTransactionId)]);
  return ids.filter((id) => !known.has(id));
}

export const RECORD_KINDS = ["sale", "renewal", "installment"] as const;
export type RecordKind = (typeof RECORD_KINDS)[number];
const RECORD_DESCRIPTION: Record<RecordKind, string> = {
  sale: "Recorded from Fortis (unmatched payments)",
  // The same words billing uses, so payouts split it as a renewal or an installment.
  renewal: `${RENEWAL_DESCRIPTION} (recorded from Fortis)`,
  installment: `${INSTALLMENT_DESCRIPTION} (recorded from Fortis)`,
};

/**
 * Record a Fortis sale RevOS never did, on the patient it belongs to, dated
 * when Fortis made it, as a sale, a renewal or an installment. Its refunds
 * are recorded separately afterwards (the scan lists them), each once.
 */
export async function recordSale(input: { fortisTransactionId: string; customerId: string; kind: RecordKind }, actor: FixActor) {
  const t = await approved(input.fortisTransactionId, "sale");
  await notRecorded(t.id);
  await notExplained(t.id);
  const customer = await prisma.customer.findUnique({ where: { id: input.customerId }, select: { id: true, clinicId: true } });
  if (!customer) throw new FixError("No such patient.", 404);
  const card = t.token_id
    ? await prisma.paymentMethod.findUnique({ where: { fortisAccountVaultId: t.token_id }, select: { id: true, customerId: true } })
    : null;
  if (card && card.customerId !== customer.id) throw new FixError("That card is saved on a different patient; record it there.");
  const amountCents = cents(t);
  const charge = await prisma.$transaction(async (tx) => {
    const created = await tx.charge.create({
      data: {
        customerId: customer.id,
        clinicId: customer.clinicId,
        paymentMethodId: card?.id ?? null,
        fortisTransactionId: t.id,
        amountCents,
        status: "paid",
        paymentMethodType: t.payment_method === "ach" ? "ach" : "cc",
        description: RECORD_DESCRIPTION[input.kind],
        createdAt: fortisAt(t) ?? new Date(),
      },
    });
    await audit(tx, actor, customer.clinicId, "fortis_scan.record", "Charge", created.id, { fortisTransactionId: t.id, customerId: customer.id, amountCents, kind: input.kind });
    return created;
  });
  return { chargeId: charge.id };
}

/**
 * Record a Fortis refund on the charge of the sale it refunded: the newest
 * sale on that card before it, for at least its amount. If that sale isn't in
 * RevOS, or its charge has no room, a person decides (nothing is guessed).
 * `expectChargeId`: the charge the scan showed; refuses if it's changed since.
 */
export async function recordRefund(input: { fortisTransactionId: string; expectChargeId?: string }, actor: FixActor, dryRun = false) {
  const r = await approved(input.fortisTransactionId, "refund");
  const done = await prisma.auditLog.findFirst({
    where: { action: { in: ["charge.refund", "fortis_scan.record_refund"] }, metadata: { contains: r.id } },
    select: { id: true },
  });
  if (done) throw new FixError(`Fortis refund ${r.id} is already recorded.`);
  if (!r.token_id) throw new FixError("Fortis shows no card on that refund; record it by hand.");
  const amount = cents(r);
  const [sale] = salesARefundCouldBe(await fortis.listByToken(r.token_id), r);
  if (!sale) throw new FixError("Fortis shows no sale on that card before this refund.");
  const charge = await prisma.charge.findUnique({ where: { fortisTransactionId: String(sale.id) } });
  if (!charge) throw new FixError(`The sale it refunds (${sale.id}) isn't in RevOS. Record the sale first.`);
  if (charge.status !== "paid" && charge.status !== "refunded") throw new FixError(`Charge ${charge.id} is ${charge.status}, not a payment.`);
  if (charge.amountCents - charge.refundedCents < amount) throw new FixError(`Charge ${charge.id} has no room for this refund; check it by hand.`);
  if (input.expectChargeId && input.expectChargeId !== charge.id) throw new FixError("The charge this refund goes on has changed since the scan; scan again.");
  if (dryRun) return { chargeId: charge.id, refundedCents: charge.refundedCents + amount };
  const refundedCents = charge.refundedCents + amount;
  const status = refundedCents >= charge.amountCents ? "refunded" : charge.status;
  await prisma.$transaction(async (tx) => {
    const written = await tx.charge.updateMany({ where: { id: charge.id, refundedCents: charge.refundedCents }, data: { refundedCents, status } });
    // Before the audit row: a refund whose cents didn't land must not read as recorded.
    if (written.count !== 1) throw new FixError("Someone changed that charge just now; scan again.");
    await audit(tx, actor, charge.clinicId, "fortis_scan.record_refund", "Charge", charge.id, {
      refundTransactionId: r.id,
      refundedAt: fortisAt(r)?.toISOString() ?? null,
      refundedAmount: amount,
      totalRefundedCents: refundedCents,
      chargeAmountCents: charge.amountCents,
      before: { refundedCents: charge.refundedCents, status: charge.status },
    });
  });
  return { chargeId: charge.id, refundedCents };
}

/** Mark a Fortis sale as not a patient payment; its refunds on the same card follow it. */
export async function explainSale(input: { fortisTransactionId: string; reason: string }, actor: FixActor, dryRun = false) {
  const reason = input.reason.trim();
  if (reason.length < 3 || reason.length > 300) throw new FixError("Say why in 3 to 300 characters.", 400);
  const t = await approved(input.fortisTransactionId, "sale");
  await notRecorded(t.id);
  if (dryRun) return { fortisTransactionId: t.id };
  const before = await prisma.fortisTxnNote.findUnique({ where: { fortisTransactionId: t.id } });
  await prisma.$transaction(async (tx) => {
    await tx.fortisTxnNote.upsert({
      where: { fortisTransactionId: t.id },
      create: { fortisTransactionId: t.id, reason, actorId: actor.id },
      update: { reason, actorId: actor.id },
    });
    await audit(tx, actor, null, "fortis_scan.explain", "FortisTxnNote", t.id, { fortisTransactionId: t.id, amountCents: cents(t), reason, previousReason: before?.reason ?? null });
  });
  return { fortisTransactionId: t.id };
}

export async function unexplainSale(input: { fortisTransactionId: string }, actor: FixActor) {
  const note = await prisma.fortisTxnNote.findUnique({ where: { fortisTransactionId: input.fortisTransactionId } });
  if (!note) throw new FixError("That sale has no note.", 404);
  await prisma.$transaction(async (tx) => {
    const gone = await tx.fortisTxnNote.deleteMany({ where: { id: note.id } });
    if (gone.count !== 1) throw new FixError("Someone removed that note just now.");
    await audit(tx, actor, null, "fortis_scan.unexplain", "FortisTxnNote", note.fortisTransactionId, { fortisTransactionId: note.fortisTransactionId, reason: note.reason });
  });
  return { fortisTransactionId: note.fortisTransactionId };
}
