/**
 * A record each time RevOS refuses to charge a card because the bank has a
 * dispute on it (`dispute.charge_refused`): where it was refused and which
 * card. Never throws.
 */
import { prisma } from "../prisma";
import { logAudit } from "../audit";

export async function logChargeRefused(input: {
  /** Where: payments.charge, payments.capture, clinic.charge, pay_link, save_card, … */
  where: string;
  paymentMethodId?: string | null;
  accountVaultId?: string | null;
  actor?: { id: string; role: string } | null;
}): Promise<void> {
  try {
    const card = input.paymentMethodId
      ? await prisma.paymentMethod.findUnique({ where: { id: input.paymentMethodId }, select: { id: true, customer: { select: { clinicId: true } } } })
      : input.accountVaultId
        ? await prisma.paymentMethod.findFirst({ where: { fortisAccountVaultId: input.accountVaultId }, select: { id: true, customer: { select: { clinicId: true } } } })
        : null;
    await logAudit({
      actorId: input.actor?.id ?? null,
      actorRole: input.actor?.role ?? "SYSTEM",
      clinicId: card?.customer?.clinicId ?? null,
      action: "dispute.charge_refused",
      targetType: "PaymentMethod",
      targetId: card?.id ?? input.paymentMethodId ?? null,
      metadata: { where: input.where },
    });
  } catch {
    // A record must never stop the refusal itself.
  }
}
