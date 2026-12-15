import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireSuperAdminClinicApi } from "@/lib/api-guard";
import { logAudit } from "@/lib/audit";
import { cancelAtLunarPay } from "@/lib/fortis-migration";

export async function POST(
  _req: Request,
  ctx: { params: Promise<{ id: string }> },
) {
  const guard = await requireSuperAdminClinicApi();
  if ("error" in guard) return guard.error;
  const { session, clinicId } = guard;
  const { id } = await ctx.params;

  const sub = await prisma.subscription.findFirst({
    where: { id, clinicId },
  });
  if (!sub) {
    return NextResponse.json({ error: "Subscription not found" }, { status: 404 });
  }
  try {
    if (sub.processor === "fortis") {
      // RevOS bills it, so cancelling is just stopping the billing cron for it.
      await prisma.subscription.update({
        where: { id: sub.id },
        data: {
          status: "cancelled",
          cancelledAt: new Date(),
          cancelReason: "manual",
        },
      });
    } else {
      // Still at LunarPay (or mid-move): cancel it there and confirm.
      await cancelAtLunarPay("subscription", sub.id);
    }
    await logAudit({
      actorId: session.user.id,
      actorRole: session.user.originalRole,
      clinicId,
      action: "subscription.cancel",
      targetType: "Subscription",
      targetId: sub.id,
      metadata: { processor: sub.processor },
    });
    return NextResponse.json({ ok: true });
  } catch (e) {
    const status = 500;
    const msg = e instanceof Error ? e.message : "Cancel failed.";
    return NextResponse.json({ error: msg }, { status });
  }
}
