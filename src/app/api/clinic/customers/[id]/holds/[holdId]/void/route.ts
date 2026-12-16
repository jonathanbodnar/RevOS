import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireClinicApi, denyProvider } from "@/lib/api-guard";
import { payments, PaymentError, fortisTransactionOf } from "@/lib/payments";
import { logAudit } from "@/lib/audit";

/**
 * Void an authorized hold — release the funds without charging.
 */
export async function POST(
  _req: Request,
  ctx: { params: Promise<{ id: string; holdId: string }> },
) {
  // The front desk too: adding and running cards is their job (src/lib/roles.ts).
  const guard = await requireClinicApi({ allowFrontDesk: true });
  if ("error" in guard) return guard.error;
  const { session, clinicId } = guard;
  const denied = denyProvider(session);
  if (denied) return denied;
  const { id, holdId } = await ctx.params;

  const charge = await prisma.charge.findFirst({
    where: { id: holdId, customerId: id, clinicId, status: "authorized" },
  });
  if (!charge) {
    return NextResponse.json(
      { error: "Hold not found or already captured/voided" },
      { status: 404 },
    );
  }

  try {
    await payments.void(fortisTransactionOf(charge));

    const updated = await prisma.charge.update({
      where: { id: holdId },
      data: { status: "voided" },
    });

    await logAudit({
      actorId: session.user.id,
      actorRole: session.user.originalRole,
      clinicId,
      action: "hold.void",
      targetType: "Charge",
      targetId: holdId,
      metadata: { amountCents: charge.amountCents },
    });

    return NextResponse.json({ id: updated.id, status: updated.status });
  } catch (e) {
    const status = e instanceof PaymentError ? e.status : 500;
    const msg = e instanceof Error ? e.message : "Void failed";
    return NextResponse.json({ error: msg }, { status });
  }
}
