import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireSuperAdminClinicApi } from "@/lib/api-guard";
import { logAudit } from "@/lib/audit";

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
  if (sub.processor !== "fortis") {
    return NextResponse.json(
      { error: "This subscription is still being moved to Fortis. Try again in a few minutes." },
      { status: 409 },
    );
  }
  // RevOS bills it, so cancelling is just stopping the billing cron for it.
  try {
    await prisma.subscription.update({
      where: { id: sub.id },
      data: {
        status: "cancelled",
        cancelledAt: new Date(),
        cancelReason: "manual",
      },
    });
    await logAudit({
      actorId: session.user.id,
      actorRole: session.user.originalRole,
      clinicId,
      action: "subscription.cancel",
      targetType: "Subscription",
      targetId: sub.id,
    });
    return NextResponse.json({ ok: true });
  } catch (e) {
    const status = 500;
    const msg = e instanceof Error ? e.message : "Cancel failed.";
    return NextResponse.json({ error: msg }, { status });
  }
}
