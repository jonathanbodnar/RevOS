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
 * time), and every state change is conditional on the row as read (status
 * and try count), so a double click or two admins can't both charge it. A
 * charge whose answer never came back ("unknown"), or one left "charging",
 * is looked up in Fortis by its reference before anything else is tried.
 *
 * Which marks make a fee: the patient's no-show (marked once the appointment
 * time has come), or the patient's cancel recorded inside the late-cancel
 * window before the appointment. A "Clinic: cancelled" mark never does.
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
import { afterResponse, safely } from "./send";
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

/** A fee left "charging" this long has no request still waiting on it: it can be checked in Fortis. */
export const STUCK_CHARGING_MS = 5 * 60_000;

/** May "check in Fortis" run on this fee now? (An unconfirmed try, or a charge that never finished.) */
export function canCheckFee(fee: { status: string; updatedAt: Date }, now: Date = new Date()): boolean {
  return fee.status === "unknown" || (fee.status === "charging" && now.getTime() - fee.updatedAt.getTime() > STUCK_CHARGING_MS);
}

/**
 * A super admin's decision on a fee:
 *   - approve: charge the card on file once (an unconfirmed earlier try is
 *     looked up in Fortis first);
 *   - check: look an unconfirmed or stuck try up in Fortis (charged → record
 *     it; not there → "declined", ready to approve again); charges nothing;
 *   - waive: nothing is charged.
 *
 * Every change is conditional on the row as it was read (status and try
 * count), so two admins, two tabs or a double click can never both move it:
 * the second finds the row changed and gets a 409. The charge itself only
 * happens after this request won pending/declined → charging.
 */
export async function decideFee(input: { feeId: string; action: "approve" | "waive" | "check"; userId: string; role: string | null; now?: Date }): Promise<FeeDecision> {
  const now = input.now ?? new Date();
  const fee = await prisma.noShowFee.findUnique({ where: { id: input.feeId } });
  if (!fee) return { ok: false, status: 404, error: "Fee not found." };
  const audit = (action: string, metadata: Record<string, unknown> = {}) =>
    logAudit({ actorId: input.userId, actorRole: input.role, clinicId: fee.clinicId, action, targetType: "NoShowFee", targetId: fee.id, metadata: { kind: fee.kind, amountCents: fee.amountCents, ...metadata } });
  const changed = { ok: false as const, status: 409, error: "Someone else changed this fee just now. Reload to see where it is." };

  if (input.action === "waive") {
    if (fee.status !== "pending" && fee.status !== "declined") {
      return { ok: false, status: 409, error: `This fee is ${FEE_STATUS_LABEL[fee.status]?.toLowerCase() ?? fee.status}; it can't be waived now.` };
    }
    const r = await prisma.noShowFee.updateMany({
      where: { id: fee.id, status: fee.status, attempts: fee.attempts },
      data: { status: "waived", decidedById: input.userId, decidedAt: now },
    });
    if (!r.count) return changed;
    await audit("noshow_fee.waive");
    return { ok: true, status: "waived", message: "Fee waived. Nothing was charged." };
  }

  // An unconfirmed or stuck try: look it up in Fortis before anything else.
  let status = fee.status;
  if (fee.status === "unknown" || fee.status === "charging") {
    if (!canCheckFee(fee, now)) return { ok: false, status: 409, error: "This fee is being charged right now. Check it again in a few minutes." };
    const found = await payments.findCharge(feeReference(fee.id, fee.attempts)).catch(() => undefined);
    if (found === undefined) return { ok: false, status: 502, error: "Couldn't reach Fortis to check the earlier try. Try again in a minute." };
    if (found) {
      // Fortis has the money for this try: the fee is charged, whatever a
      // check that ran at the same time concluded.
      const won = await prisma.noShowFee.updateMany({
        where: { id: fee.id, attempts: fee.attempts, status: { not: "charged" } },
        data: { status: "charged", fortisTransactionId: found.id, error: null },
      });
      if (!won.count) {
        const latest = await prisma.noShowFee.findUnique({ where: { id: fee.id }, select: { fortisTransactionId: true } });
        // Another check already recorded this same charge.
        if (latest?.fortisTransactionId === found.id) return changed;
        await markChargedAnyway(fee.id, found.id, audit, fee.attempts);
      }
      return recordCharged({ ...fee }, found, input.userId, audit, "found");
    }
    const r = await prisma.noShowFee.updateMany({
      where: { id: fee.id, status: fee.status, attempts: fee.attempts },
      data: { status: "declined", error: "The earlier try wasn't charged (checked in Fortis)." },
    });
    if (!r.count) return changed;
    await audit("noshow_fee.checked", { found: false, attempt: fee.attempts });
    status = "declined";
    if (input.action === "check") return { ok: true, status: "declined", message: "Not charged in Fortis. Approve it again to charge the card." };
  } else if (input.action === "check") {
    return { ok: false, status: 409, error: "There's nothing to check on this fee." };
  }

  if (status !== "pending" && status !== "declined") {
    return { ok: false, status: 409, error: `This fee is ${FEE_STATUS_LABEL[status]?.toLowerCase() ?? status}.` };
  }
  const card = fee.customerId
    ? await prisma.paymentMethod.findFirst({
        // Never a card the bank has a dispute on (docs/disputes.md).
        where: { customerId: fee.customerId, isActive: true, fortisAccountVaultId: { not: null }, blockedAt: null },
        orderBy: [{ isDefault: "desc" }, { createdAt: "desc" }],
      })
    : null;
  if (!card?.fortisAccountVaultId) return { ok: false, status: 409, error: "There's no card on file to charge. Send them a save-card link first." };

  // pending/declined → charging, once, and only from the row as read: a
  // second click or a second admin finds it taken.
  const attempt = fee.attempts + 1;
  const claimed = await prisma.noShowFee.updateMany({
    where: { id: fee.id, status, attempts: fee.attempts },
    data: { status: "charging", attempts: attempt, decidedById: input.userId, decidedAt: now, paymentMethodId: card.id, error: null },
  });
  if (!claimed.count) return { ok: false, status: 409, error: "This fee is already being charged or was decided." };
  const mine = { id: fee.id, status: "charging", attempts: attempt };

  const clinic = await prisma.clinic.findUnique({ where: { id: fee.clinicId }, select: { name: true } });
  try {
    const res = await payments.charge({
      accountVaultId: card.fortisAccountVaultId,
      amount: fee.amountCents,
      description: `[${clinic?.name ?? "RevOS"}] ${FEE_KIND_LABEL[fee.kind] ?? "No-show"} fee`,
      kind: "one_off",
      reference: feeReference(fee.id, attempt),
    });
    const won = await prisma.noShowFee.updateMany({ where: mine, data: { status: "charged", fortisTransactionId: res.data.id, error: null } });
    // Someone checked it as stuck while this charge was in flight: the money
    // moved, so it's charged (never left "declined" with a charge on it).
    if (!won.count) await markChargedAnyway(fee.id, res.data.id, audit, attempt);
    return recordCharged({ ...fee, paymentMethodId: card.id }, res.data, input.userId, audit, "charged");
  } catch (e) {
    const err = e instanceof PaymentError ? e : null;
    const message = (e instanceof Error ? e.message : "The charge failed.").slice(0, 300);
    if (err?.kind === "unknown") {
      await prisma.noShowFee.updateMany({ where: mine, data: { status: "unknown", error: message } });
      await audit("noshow_fee.unknown", { attempt, reference: feeReference(fee.id, attempt) });
      return { ok: false, status: 502, error: `${message} "Check in Fortis" looks it up before anything else.` };
    }
    // Declined, or Fortis refused it: nothing was charged.
    await prisma.noShowFee.updateMany({ where: mine, data: { status: err?.kind === "declined" ? "declined" : "pending", error: message } });
    await audit(err?.kind === "declined" ? "noshow_fee.declined" : "noshow_fee.failed", { attempt, error: message.slice(0, 120) });
    return { ok: false, status: err?.status && err.status < 500 ? 402 : 502, error: message };
  }
}

/**
 * A charge went through in Fortis but the fee's row had moved on meanwhile
 * (a check ran at the same time). Unless it's already "charged", it is now,
 * with this transaction. Returns false when it was already charged (nothing
 * left to record here).
 */
async function markChargedAnyway(
  feeId: string,
  fortisTransactionId: string,
  audit: (action: string, metadata?: Record<string, unknown>) => Promise<void>,
  attempt: number,
): Promise<boolean> {
  const r = await prisma.noShowFee.updateMany({
    where: { id: feeId, status: { not: "charged" } },
    data: { status: "charged", fortisTransactionId, error: null },
  });
  console.error(`[flows] no-show fee ${feeId}: charged (Fortis ${fortisTransactionId}) after its row changed`);
  await audit("noshow_fee.charged_row_changed", { fortisTransactionId, attempt, alreadyCharged: !r.count });
  return r.count > 0;
}

/** The fee is "charged" (this request moved it): record the Charge, log it, and the receipt goes after the response. */
async function recordCharged(
  fee: { id: string; clinicId: string; customerId: string | null; kind: string; amountCents: number; paymentMethodId: string | null },
  txn: { id: string; amount: number; status: string; paymentMethod: string },
  userId: string,
  audit: (action: string, metadata?: Record<string, unknown>) => Promise<void>,
  how: "charged" | "found",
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
    await prisma.noShowFee.updateMany({ where: { id: fee.id, fortisTransactionId: txn.id }, data: { chargeId } });
  } catch (e) {
    console.error(`[flows] no-show fee ${fee.id}: Fortis ${txn.id} charged but not saved`, e);
  }
  await audit("noshow_fee.charged", { fortisTransactionId: txn.id, chargeId, decidedById: userId, how });
  if (fee.customerId) {
    const paid = { customerId: fee.customerId, clinicId: fee.clinicId, chargeId: chargeId ?? txn.id, amountCents: txn.amount };
    await afterResponse("fee receipt", () => paymentTexts({ ...paid, source: "fee" }));
  }
  const lead = how === "found" ? "Found in Fortis: it was charged" : "Charged";
  return { ok: true, status: "charged", message: `${lead} ${money(txn.amount)}.${chargeId ? "" : " Saving the charge failed: add it by hand (Fortis " + txn.id + ")."}` };
}
