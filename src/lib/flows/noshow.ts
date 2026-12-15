/**
 * Late-cancel and no-show fees.
 *
 * The desk creates one when a booked consult is marked a no-show, or is
 * cancelled less than the clinic's late-cancel window before it (default 24
 * hours). A fee is only a request: nothing is charged until a super admin
 * approves it on Admin → Flows. Then the card on file is charged once
 * (Fortis kind one_off, M101), the Charge is recorded, and the patient gets
 * a receipt if they agreed to account texts.
 *
 * Never twice for one appointment: the fee is unique on (lead, appointment
 * time), and approving moves it pending → charging in one conditional
 * update, so a double click or two admins can't both charge it. A charge
 * whose answer never came back is "unknown" and is looked up in Fortis by
 * its reference before anything else is tried.
 */
import { Prisma } from "@prisma/client";
import { prisma } from "../prisma";
import { logAudit } from "../audit";
import { recordProcessorCharge } from "../charge-record";
import { payments, PaymentError } from "../payments";
import { loadRules } from "../call-center/access";
import { dayInTz } from "../call-center/time";
import { flowSettingsCache } from "./config";
import { paymentTexts } from "./billing-texts";
import { feeKind, money } from "./rules";
import { safely } from "./send";
import { isPaused } from "./settings";

export const FEE_KIND_LABEL: Record<string, string> = { no_show: "No-show", late_cancel: "Late cancel" };
export const FEE_STATUS_LABEL: Record<string, string> = {
  pending: "Waiting for approval",
  charging: "Charging",
  charged: "Charged",
  declined: "Card declined",
  unknown: "Not confirmed: check Fortis",
  waived: "Waived",
};

/** The Fortis reference for a fee's nth charge try (looked up if the answer is lost). */
export const feeReference = (feeId: string, attempt: number) => `nsf-${feeId}-${attempt}`;

/**
 * After the desk saves a no-show or a cancel. Creates the pending fee when it
 * applies; returns words for the desk's message. Never throws.
 */
export async function feeAfterDesk(input: {
  clinicId: string;
  leadId: string;
  userId: string;
  action: "noshow" | "cancel";
  apptBefore: Date | null;
  now: Date;
}): Promise<{ created: boolean; message?: string }> {
  const r = await safely("no-show fee", async () => {
    const settings = await flowSettingsCache()(input.clinicId);
    if (isPaused(settings, "noshow_fee")) return { created: false };
    const kind = feeKind({ action: input.action, apptAt: input.apptBefore, at: input.now, hours: settings.lateCancelHours });
    if (!kind || !input.apptBefore || settings.noShowFeeCents <= 0) return { created: false };
    const lead = await prisma.lead.findFirst({ where: { id: input.leadId, clinicId: input.clinicId }, select: { id: true, customerId: true } });
    if (!lead) return { created: false };
    if (await prisma.noShowFee.findUnique({ where: { leadId_apptAt: { leadId: lead.id, apptAt: input.apptBefore } }, select: { id: true } })) {
      return { created: false };
    }
    let feeId: string;
    try {
      const fee = await prisma.noShowFee.create({
        data: {
          clinicId: input.clinicId,
          leadId: lead.id,
          customerId: lead.customerId,
          apptAt: input.apptBefore,
          kind,
          amountCents: settings.noShowFeeCents,
          markedById: input.userId,
        },
      });
      feeId = fee.id;
    } catch (e) {
      // Already a fee for this appointment.
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") return { created: false };
      throw e;
    }
    const tz = (await loadRules(input.clinicId)).timezone;
    await prisma.leadActivity.create({
      data: { leadId: lead.id, clinicId: input.clinicId, userId: input.userId, day: dayInTz(input.now, tz), at: input.now, kind: "mark", outcome: "fee_pending", scheduledAt: input.apptBefore },
    });
    await logAudit({
      actorId: input.userId,
      actorRole: null,
      clinicId: input.clinicId,
      action: "noshow_fee.create",
      targetType: "NoShowFee",
      targetId: feeId,
      metadata: { kind, amountCents: settings.noShowFeeCents, leadId: lead.id, customerId: lead.customerId },
    });
    const what = kind === "no_show" ? "no-show" : "late-cancel";
    return {
      created: true,
      message: `A ${money(settings.noShowFeeCents)} ${what} fee is waiting for a super admin to approve.${lead.customerId ? "" : " They aren't a patient yet, so there's no card to charge."}`,
    };
  });
  return r ?? { created: false };
}

export type FeeDecision = { ok: true; status: string; message: string } | { ok: false; status: number; error: string };

/** A super admin's decision: approve (charge the card on file) or waive. */
export async function decideFee(input: { feeId: string; action: "approve" | "waive"; userId: string; role: string | null }): Promise<FeeDecision> {
  const fee = await prisma.noShowFee.findUnique({ where: { id: input.feeId } });
  if (!fee) return { ok: false, status: 404, error: "Fee not found." };
  const audit = (action: string, metadata: Record<string, unknown> = {}) =>
    logAudit({ actorId: input.userId, actorRole: input.role, clinicId: fee.clinicId, action, targetType: "NoShowFee", targetId: fee.id, metadata: { kind: fee.kind, amountCents: fee.amountCents, ...metadata } });

  if (input.action === "waive") {
    const r = await prisma.noShowFee.updateMany({
      where: { id: fee.id, status: { in: ["pending", "declined"] } },
      data: { status: "waived", decidedById: input.userId, decidedAt: new Date() },
    });
    if (!r.count) return { ok: false, status: 409, error: `This fee is ${FEE_STATUS_LABEL[fee.status]?.toLowerCase() ?? fee.status}; it can't be waived now.` };
    await audit("noshow_fee.waive");
    return { ok: true, status: "waived", message: "Fee waived. Nothing was charged." };
  }

  // An earlier try whose answer never came: look it up before charging again.
  if (fee.status === "unknown") {
    const found = await payments.findCharge(feeReference(fee.id, fee.attempts)).catch(() => undefined);
    if (found === undefined) return { ok: false, status: 502, error: "Couldn't reach Fortis to check the earlier try. Try again in a minute." };
    if (found) return settleCharged(fee, found, input.userId, audit);
    await prisma.noShowFee.update({ where: { id: fee.id }, data: { status: "declined", error: "The earlier try wasn't charged (checked in Fortis)." } });
    fee.status = "declined";
  }

  const card = fee.customerId
    ? await prisma.paymentMethod.findFirst({
        where: { customerId: fee.customerId, isActive: true, fortisAccountVaultId: { not: null } },
        orderBy: [{ isDefault: "desc" }, { createdAt: "desc" }],
      })
    : null;
  if (!card?.fortisAccountVaultId) return { ok: false, status: 409, error: "There's no card on file to charge. Send them a save-card link first." };

  // pending/declined → charging, once: a second click finds it taken.
  const attempt = fee.attempts + 1;
  const claimed = await prisma.noShowFee.updateMany({
    where: { id: fee.id, status: { in: ["pending", "declined"] } },
    data: { status: "charging", attempts: attempt, decidedById: input.userId, decidedAt: new Date(), paymentMethodId: card.id, error: null },
  });
  if (!claimed.count) return { ok: false, status: 409, error: "This fee is already being charged or was decided." };

  const clinic = await prisma.clinic.findUnique({ where: { id: fee.clinicId }, select: { name: true } });
  try {
    const res = await payments.charge({
      accountVaultId: card.fortisAccountVaultId,
      amount: fee.amountCents,
      description: `[${clinic?.name ?? "RevOS"}] ${FEE_KIND_LABEL[fee.kind] ?? "No-show"} fee`,
      kind: "one_off",
      reference: feeReference(fee.id, attempt),
    });
    return settleCharged({ ...fee, paymentMethodId: card.id }, res.data, input.userId, audit);
  } catch (e) {
    const err = e instanceof PaymentError ? e : null;
    const message = (e instanceof Error ? e.message : "The charge failed.").slice(0, 300);
    if (err?.kind === "unknown") {
      await prisma.noShowFee.update({ where: { id: fee.id }, data: { status: "unknown", error: message } });
      await audit("noshow_fee.unknown", { attempt, reference: feeReference(fee.id, attempt) });
      return { ok: false, status: 502, error: `${message} Approving again checks Fortis first.` };
    }
    // Declined, or Fortis refused it: nothing was charged.
    await prisma.noShowFee.update({ where: { id: fee.id }, data: { status: err?.kind === "declined" ? "declined" : "pending", error: message } });
    await audit(err?.kind === "declined" ? "noshow_fee.declined" : "noshow_fee.failed", { attempt, error: message.slice(0, 120) });
    return { ok: false, status: err?.status && err.status < 500 ? 402 : 502, error: message };
  }
}

async function settleCharged(
  fee: { id: string; clinicId: string; customerId: string | null; kind: string; amountCents: number; paymentMethodId: string | null },
  txn: { id: string; amount: number; status: string; paymentMethod: string },
  userId: string,
  audit: (action: string, metadata?: Record<string, unknown>) => Promise<void>,
): Promise<FeeDecision> {
  let chargeId: string | null = null;
  try {
    const charge = await recordProcessorCharge({
      clinicId: fee.clinicId,
      customerId: fee.customerId!,
      paymentMethodId: fee.paymentMethodId,
      fortisTransactionId: txn.id,
      amountCents: txn.amount,
      status: txn.status === "paid" ? "paid" : "pending",
      paymentMethodType: txn.paymentMethod,
      description: `${FEE_KIND_LABEL[fee.kind] ?? "No-show"} fee`,
    });
    chargeId = charge.id;
  } catch (e) {
    console.error(`[flows] no-show fee ${fee.id}: Fortis ${txn.id} charged but not saved`, e);
  }
  await prisma.noShowFee.update({ where: { id: fee.id }, data: { status: "charged", chargeId, fortisTransactionId: txn.id, error: null } });
  await audit("noshow_fee.charged", { fortisTransactionId: txn.id, chargeId, decidedById: userId });
  if (fee.customerId) {
    await paymentTexts({ customerId: fee.customerId, clinicId: fee.clinicId, source: "fee", chargeId: chargeId ?? txn.id, amountCents: txn.amount });
  }
  return { ok: true, status: "charged", message: `Charged ${money(txn.amount)}.${chargeId ? "" : " Saving the charge failed: add it by hand (Fortis " + txn.id + ")."}` };
}
