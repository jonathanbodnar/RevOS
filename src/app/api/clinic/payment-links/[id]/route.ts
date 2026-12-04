import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireClinicAdminApi } from "@/lib/api-guard";
import { requireStringParams } from "@/lib/route-params";
import { logAudit } from "@/lib/audit";

/**
 * Delete a payment link.
 *
 * Payment links are reusable templates — deleting one stops accepting new
 * payments through the URL (the page 404s) but does NOT touch existing
 * charges, subscriptions, or customers that were created through the link.
 * Their `paymentLinkId` is set to null via the FK's `onDelete: SetNull`.
 */
export async function DELETE(
  _req: Request,
  ctx: { params: Promise<{ id: string }> },
) {
  // Clinic-wide links are a clinic admin tool; providers send links from a patient's profile.
  const guard = await requireClinicAdminApi();
  if ("error" in guard) return guard.error;
  const { session, clinicId } = guard;

  const params = await requireStringParams(ctx.params, ["id"] as const);
  if (!params.ok) return params.response;
  const { id } = params.value;

  // Allow deleting global links (clinicId = null) as well as clinic-owned
  // ones — both are visible in the payment links table.
  const cs = await prisma.checkoutSession.findFirst({
    where: { id, OR: [{ clinicId }, { clinicId: null }] },
    include: {
      _count: { select: { charges: true, subscriptions: true } },
    },
  });
  if (!cs) {
    return NextResponse.json({ error: "Payment link not found" }, { status: 404 });
  }

  await prisma.checkoutSession.delete({ where: { id: cs.id } });

  await logAudit({
    actorId: session.user.id,
    actorRole: session.user.originalRole,
    clinicId,
    action: "payment_link.delete",
    targetType: "CheckoutSession",
    targetId: cs.id,
    metadata: {
      mode: cs.mode,
      amountCents: cs.amountCents,
      chargeCount: cs._count.charges,
      subscriptionCount: cs._count.subscriptions,
    },
  });

  return NextResponse.json({ ok: true });
}
