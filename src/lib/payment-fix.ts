/**
 * Fixes for the unmatched-payments scan (src/lib/payment-scan.ts). Each one
 * checks the transaction at Fortis first, refuses anything that doesn't fit,
 * and writes one fortis_scan.* audit row naming what it changed, so any fix
 * can be undone exactly. Super admins run them from Admin → Fortis billing;
 * the one-time clean-up (/api/cron/fix-unmatched) runs the same functions.
 *
 *  - link:             give a RevOS row from LunarPay days its Fortis sale id.
 *  - removeDuplicate:  delete a `recon:` placeholder that repeats a real charge.
 *  - recordSale:       record a Fortis sale RevOS never did on a patient.
 *  - recordRefund:     record a Fortis refund on the charge it refunded.
 *  - explain / unexplain: mark a Fortis sale as not a patient payment.
 */
import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import { fortis, FORTIS_ID, type FortisTransaction } from "@/lib/fortis";
import { findDuplicateOf, fortisStatus, PAID_CODES, REFUND_CODE, salesARefundCouldBe } from "@/lib/payment-scan";

export class FixError extends Error {
  status: number;
  constructor(message: string, status = 409) {
    super(message);
    this.status = status;
  }
}

export type FixActor = { id: string | null; role: string | null };

const APPROVED = 1000;
const cents = (t: FortisTransaction) => Math.round(t.transaction_amount ?? 0);

async function approved(id: string, kind: "sale" | "refund"): Promise<FortisTransaction> {
  if (!FORTIS_ID.test(id)) throw new FixError("That isn't a Fortis transaction id.", 400);
  const t = await fortis.getTransaction(id);
  const ok = kind === "sale" ? PAID_CODES.has(fortisStatus(t)) : fortisStatus(t) === REFUND_CODE;
  if (!ok || t.reason_code_id !== APPROVED) {
    throw new FixError(`Fortis ${id} isn't an approved ${kind} (status ${fortisStatus(t)}, code ${t.reason_code_id}).`);
  }
  return t;
}

async function notRecorded(fortisTransactionId: string) {
  const c = await prisma.charge.findUnique({ where: { fortisTransactionId }, select: { id: true } });
  if (c) throw new FixError(`Fortis ${fortisTransactionId} is already on charge ${c.id}.`);
}

/** Give a charge with no Fortis id the Fortis sale it is (same amount). */
export async function linkCharge(input: { chargeId: string; fortisTransactionId: string }, actor: FixActor, dryRun = false) {
  const c = await prisma.charge.findUnique({ where: { id: input.chargeId } });
  if (!c) throw new FixError("No such charge.", 404);
  if (c.fortisTransactionId) throw new FixError(`Charge ${c.id} already has Fortis ${c.fortisTransactionId}.`);
  const t = await approved(input.fortisTransactionId, "sale");
  if (cents(t) !== c.amountCents) throw new FixError(`Fortis ${t.id} is ${cents(t)} cents; the charge is ${c.amountCents}.`);
  await notRecorded(t.id);
  if (dryRun) return { chargeId: c.id, fortisTransactionId: t.id };
  await prisma.charge.update({ where: { id: c.id }, data: { fortisTransactionId: t.id } });
  await logAudit({
    actorId: actor.id,
    actorRole: actor.role,
    clinicId: c.clinicId,
    action: "fortis_scan.link",
    targetType: "Charge",
    targetId: c.id,
    metadata: { fortisTransactionId: t.id, amountCents: c.amountCents, lunarpayChargeId: c.lunarpayChargeId },
  });
  return { chargeId: c.id, fortisTransactionId: t.id };
}

/**
 * Delete a `recon:` placeholder the old LunarPay reconciler made for a payment
 * a real, Fortis-backed charge already records (findDuplicateOf: the plan
 * names that charge for the installment, or a renewal of the same amount
 * within 3 days). Only an untouched one: paid, never refunded, on no payout,
 * payroll or billing row. The audit row keeps every field, so it can be put back.
 */
export async function removeDuplicate(input: { chargeId: string }, actor: FixActor, dryRun = false) {
  const c = await prisma.charge.findUnique({ where: { id: input.chargeId } });
  if (!c) throw new FixError("No such charge.", 404);
  if (!c.lunarpayChargeId?.startsWith("recon:") || c.fortisTransactionId) {
    throw new FixError("Only a reconciler placeholder with no Fortis id can be removed.");
  }
  if (c.status !== "paid" || c.refundedCents > 0) throw new FixError("That placeholder isn't a plain paid row; check it by hand.");
  const real = await findDuplicateOf(c);
  if (!real) throw new FixError("No real charge records this payment; it may be the only record of one.");
  const [payout, payroll, attempts] = await Promise.all([
    prisma.payoutLine.count({ where: { chargeId: c.id } }),
    prisma.payrollLine.count({ where: { chargeId: c.id } }),
    prisma.billingAttempt.count({ where: { chargeId: c.id } }),
  ]);
  if (payout + payroll + attempts > 0) throw new FixError("That placeholder is on a payout, payroll or billing row; check it by hand.");
  const snapshot = { ...c, createdAt: c.createdAt.toISOString(), followUpAt: c.followUpAt?.toISOString() ?? null };
  if (dryRun) return { chargeId: c.id, duplicateOf: real.id };
  await prisma.charge.delete({ where: { id: c.id } });
  await logAudit({
    actorId: actor.id,
    actorRole: actor.role,
    clinicId: c.clinicId,
    action: "fortis_scan.remove_duplicate",
    targetType: "Charge",
    targetId: c.id,
    metadata: { duplicateOf: real.id, duplicateOfFortisId: real.fortisTransactionId, removed: snapshot },
  });
  return { chargeId: c.id, duplicateOf: real.id };
}

/**
 * Record a Fortis sale RevOS never did, on the patient it belongs to, dated
 * when Fortis made it. Refunds on the same card after it (and before that
 * card's next sale) are recorded with it, up to its amount.
 */
export async function recordSale(input: { fortisTransactionId: string; customerId: string }, actor: FixActor) {
  const t = await approved(input.fortisTransactionId, "sale");
  await notRecorded(t.id);
  const customer = await prisma.customer.findUnique({ where: { id: input.customerId }, select: { id: true, clinicId: true } });
  if (!customer) throw new FixError("No such patient.", 404);
  if (await prisma.fortisTxnNote.findUnique({ where: { fortisTransactionId: t.id } })) {
    throw new FixError("That sale is marked as not a patient payment; remove the note first.");
  }
  const card = t.token_id
    ? await prisma.paymentMethod.findUnique({ where: { fortisAccountVaultId: t.token_id }, select: { id: true, customerId: true } })
    : null;
  if (card && card.customerId !== customer.id) throw new FixError("That card is saved on a different patient; record it there.");

  let refundedCents = 0;
  const refundIds: string[] = [];
  if (t.token_id) {
    const history = await fortis.listByToken(t.token_id);
    const next = history.find((s) => PAID_CODES.has(fortisStatus(s)) && (s.created_ts ?? 0) > (t.created_ts ?? 0) && s.id !== t.id);
    for (const r of history) {
      if (fortisStatus(r) !== REFUND_CODE || r.reason_code_id !== APPROVED) continue;
      if ((r.created_ts ?? 0) < (t.created_ts ?? 0) || (next && (r.created_ts ?? 0) >= (next.created_ts ?? 0))) continue;
      if (refundedCents + cents(r) > cents(t)) continue;
      refundedCents += cents(r);
      refundIds.push(String(r.id));
    }
  }
  const amountCents = cents(t);
  const charge = await prisma.charge.create({
    data: {
      customerId: customer.id,
      clinicId: customer.clinicId,
      paymentMethodId: card?.id ?? null,
      fortisTransactionId: t.id,
      amountCents,
      refundedCents,
      status: refundedCents >= amountCents ? "refunded" : "paid",
      paymentMethodType: t.payment_method === "ach" ? "ach" : "cc",
      description: "Recorded from Fortis (unmatched payments)",
      createdAt: t.created_ts ? new Date(t.created_ts * 1000) : new Date(),
    },
  });
  await logAudit({
    actorId: actor.id,
    actorRole: actor.role,
    clinicId: customer.clinicId,
    action: "fortis_scan.record",
    targetType: "Charge",
    targetId: charge.id,
    metadata: { fortisTransactionId: t.id, customerId: customer.id, amountCents, refundedCents, refundIds },
  });
  return { chargeId: charge.id, refundedCents };
}

/** Record a Fortis refund on the RevOS charge for the sale it refunded (same card token). */
export async function recordRefund(input: { fortisTransactionId: string }, actor: FixActor) {
  const r = await approved(input.fortisTransactionId, "refund");
  const done = await prisma.auditLog.findFirst({
    where: { action: { in: ["charge.refund", "fortis_scan.record_refund", "fortis_scan.record"] }, metadata: { contains: r.id } },
    select: { id: true },
  });
  if (done) throw new FixError(`Fortis refund ${r.id} is already recorded.`);
  if (!r.token_id) throw new FixError("Fortis shows no card on that refund; record it by hand.");
  const amount = cents(r);
  const sales = salesARefundCouldBe(await fortis.listByToken(r.token_id), r);
  const charges = await prisma.charge.findMany({ where: { fortisTransactionId: { in: sales.map((s) => String(s.id)) } } });
  const charge = sales
    .map((s) => charges.find((c) => c.fortisTransactionId === String(s.id)))
    .find((c) => c && c.amountCents - c.refundedCents >= amount);
  if (!charge) throw new FixError("No RevOS charge for a sale on that card has room for this refund. Record the sale first.");
  const refundedCents = charge.refundedCents + amount;
  await prisma.charge.update({
    where: { id: charge.id },
    data: { refundedCents, status: refundedCents >= charge.amountCents ? "refunded" : charge.status },
  });
  await logAudit({
    actorId: actor.id,
    actorRole: actor.role,
    clinicId: charge.clinicId,
    action: "fortis_scan.record_refund",
    targetType: "Charge",
    targetId: charge.id,
    metadata: { refundTransactionId: r.id, refundedAmount: amount, totalRefundedCents: refundedCents, chargeAmountCents: charge.amountCents },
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
  await prisma.fortisTxnNote.upsert({
    where: { fortisTransactionId: t.id },
    create: { fortisTransactionId: t.id, reason, actorId: actor.id },
    update: { reason, actorId: actor.id },
  });
  await logAudit({
    actorId: actor.id,
    actorRole: actor.role,
    clinicId: null,
    action: "fortis_scan.explain",
    targetType: "FortisTxnNote",
    targetId: t.id,
    metadata: { fortisTransactionId: t.id, amountCents: cents(t), reason },
  });
  return { fortisTransactionId: t.id };
}

export async function unexplainSale(input: { fortisTransactionId: string }, actor: FixActor) {
  const note = await prisma.fortisTxnNote.findUnique({ where: { fortisTransactionId: input.fortisTransactionId } });
  if (!note) throw new FixError("That sale has no note.", 404);
  await prisma.fortisTxnNote.delete({ where: { id: note.id } });
  await logAudit({
    actorId: actor.id,
    actorRole: actor.role,
    clinicId: null,
    action: "fortis_scan.unexplain",
    targetType: "FortisTxnNote",
    targetId: note.fortisTransactionId,
    metadata: { fortisTransactionId: note.fortisTransactionId, reason: note.reason },
  });
  return { fortisTransactionId: note.fortisTransactionId };
}
