import { NextResponse } from "next/server";
import { BLOCKED_CARD_MESSAGE } from "@/lib/disputes/blocked";
import { logChargeRefused } from "@/lib/disputes/refused";
import { prisma } from "@/lib/prisma";
import { requireClinicApi, requireSuperAdminClinicApi } from "@/lib/api-guard";
import { customerScopeWhere } from "@/lib/roles";
import { requireStringParams } from "@/lib/route-params";
import { payments, PaymentError } from "@/lib/payments";
import { logAudit } from "@/lib/audit";

export async function PATCH(
  _req: Request,
  ctx: { params: Promise<{ id: string; pmId: string }> },
) {
  const guard = await requireClinicApi();
  if ("error" in guard) return guard.error;
  const { session, clinicId } = guard;

  const params = await requireStringParams(ctx.params, ["id", "pmId"] as const);
  if (!params.ok) return params.response;
  const { id, pmId } = params.value;

  const customer = await prisma.customer.findFirst({
    where: { id, ...customerScopeWhere(session.user, clinicId) },
  });
  if (!customer) {
    return NextResponse.json({ error: "Customer not found" }, { status: 404 });
  }
  const pm = await prisma.paymentMethod.findFirst({
    where: { id: pmId, customerId: customer.id, isActive: true },
  });
  if (!pm) {
    return NextResponse.json({ error: "Payment method not found" }, { status: 404 });
  }
  if (pm.blockedAt) {
    await logChargeRefused({ where: "set_default", paymentMethodId: pm.id, actor: { id: session.user.id, role: session.user.originalRole } });
    return NextResponse.json({ error: BLOCKED_CARD_MESSAGE, code: "card_disputed" }, { status: 409 });
  }

  // Clear current default then set the new one.
  await prisma.paymentMethod.updateMany({
    where: { customerId: customer.id, isDefault: true },
    data: { isDefault: false },
  });
  await prisma.paymentMethod.update({
    where: { id: pm.id },
    data: { isDefault: true },
  });

  await logAudit({
    actorId: session.user.id,
    actorRole: session.user.originalRole,
    clinicId,
    action: "payment_method.set_default",
    targetType: "PaymentMethod",
    targetId: pm.id,
  });

  return NextResponse.json({ ok: true });
}

export async function DELETE(
  _req: Request,
  ctx: { params: Promise<{ id: string; pmId: string }> },
) {
  const guard = await requireSuperAdminClinicApi();
  if ("error" in guard) return guard.error;
  const { session, clinicId } = guard;

  const params = await requireStringParams(ctx.params, ["id", "pmId"] as const);
  if (!params.ok) return params.response;
  const { id, pmId } = params.value;

  const customer = await prisma.customer.findFirst({
    where: { id, clinicId },
  });
  if (!customer) {
    return NextResponse.json({ error: "Customer not found" }, { status: 404 });
  }
  const pm = await prisma.paymentMethod.findFirst({
    where: { id: pmId, customerId: customer.id },
  });
  if (!pm) {
    return NextResponse.json({ error: "Payment method not found" }, { status: 404 });
  }

  // Delete the card's Fortis vault so it can't be charged again. A vault
  // Fortis no longer has is already gone; any other failure stops here, since
  // marking a card removed while it stays chargeable would be worse.
  let detached: "deleted" | "already-gone" | "unlinked" = "deleted";
  if (pm.fortisAccountVaultId) {
    try {
      await payments.deleteCard(pm.fortisAccountVaultId);
    } catch (e) {
      if (e instanceof PaymentError && e.status === 404) {
        detached = "already-gone";
      } else {
        const status = e instanceof PaymentError ? e.status : 500;
        const msg = e instanceof Error ? e.message : "Failed to remove.";
        return NextResponse.json({ error: msg }, { status });
      }
    }
  } else {
    detached = "unlinked";
  }

  await prisma.paymentMethod.update({
    where: { id: pm.id },
    data: { isActive: false, isDefault: false },
  });

  await logAudit({
    actorId: session.user.id,
    actorRole: session.user.originalRole,
    clinicId,
    action: "payment_method.delete",
    targetType: "PaymentMethod",
    targetId: pm.id,
    metadata: { detached, fortisLinked: !!pm.fortisAccountVaultId },
  });

  return NextResponse.json({ ok: true, data: { detached } });
}
