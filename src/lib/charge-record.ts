import { Prisma, type Charge } from "@prisma/client";
import { prisma } from "@/lib/prisma";

/** True for Prisma's unique-constraint violation (P2002). */
export function isUniqueViolation(e: unknown): boolean {
  return e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002";
}

/**
 * Record a charge that our own Fortis call just approved.
 *
 * Keyed on the Fortis transaction id (unique), so recording the same
 * transaction twice (a retried request, a repair) updates the one row instead
 * of failing after the card was charged. On a repeat, nulls never overwrite
 * what was already recorded.
 *
 * Only for ids returned by our own Fortis call. Never pass an id a client
 * supplied: on conflict this re-points the existing row.
 */
export async function recordProcessorCharge(
  data: Prisma.ChargeUncheckedCreateInput & { fortisTransactionId: string },
): Promise<Charge> {
  try {
    return await prisma.charge.create({ data });
  } catch (e) {
    // Charge.id is a generated cuid, so a conflict can only be the Fortis id.
    if (!isUniqueViolation(e)) throw e;
  }
  return prisma.charge.update({
    where: { fortisTransactionId: data.fortisTransactionId },
    data: {
      clinicId: data.clinicId ?? undefined,
      customerId: data.customerId,
      paymentMethodId: data.paymentMethodId ?? undefined,
      paymentLinkId: data.paymentLinkId ?? undefined,
      paymentMethodType: data.paymentMethodType ?? undefined,
      description: data.description ?? undefined,
    },
  });
}
