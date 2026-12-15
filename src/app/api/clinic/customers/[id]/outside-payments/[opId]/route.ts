import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireSuperAdminClinicApi } from "@/lib/api-guard";
import { logAudit } from "@/lib/audit";
import { requireStringParams } from "@/lib/route-params";

/** Remove a logged outside payment, unless a settled payout run already counted it. */
export async function DELETE(_req: Request, ctx: { params: Promise<{ id: string; opId: string }> }) {
  const guard = await requireSuperAdminClinicApi();
  if ("error" in guard) return guard.error;
  const { session, clinicId } = guard;
  const params = await requireStringParams(ctx.params, ["id", "opId"] as const);
  if (!params.ok) return params.response;
  const op = await prisma.outsidePayment.findFirst({
    where: { id: params.value.opId, customerId: params.value.id, clinicId },
    select: { id: true, amountCents: true, method: true },
  });
  if (!op) return NextResponse.json({ error: "Not found" }, { status: 404 });
  const settled = await prisma.payoutLine.count({ where: { outsidePaymentId: op.id, run: { status: { not: "draft" } } } });
  if (settled > 0) {
    return NextResponse.json({ error: "A settled payout run already counted this payment. Reopen the run first." }, { status: 409 });
  }
  await prisma.outsidePayment.delete({ where: { id: op.id } });
  await logAudit({
    actorId: session.user.id,
    actorRole: session.user.originalRole,
    clinicId,
    action: "outside_payment.delete",
    targetType: "OutsidePayment",
    targetId: op.id,
    metadata: { customerId: params.value.id, amountCents: op.amountCents, method: op.method },
  });
  return NextResponse.json({ data: { ok: true } });
}
