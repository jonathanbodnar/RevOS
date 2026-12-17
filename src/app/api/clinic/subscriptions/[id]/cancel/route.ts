import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireSuperAdminClinicApi } from "@/lib/api-guard";
import { logAudit } from "@/lib/audit";
import { cancelSubscriptionBilling } from "@/lib/deactivate-billing";
import { markInactiveIfPlansEnded } from "@/lib/churn/inactive";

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
    // RevOS is the only biller: cancelling the row stops the billing cron for
    // it. A row from before Dec 2026 that never moved (processor in the audit
    // row) is billed by nobody and is cancelled the same way.
    await cancelSubscriptionBilling(sub);
    await logAudit({
      actorId: session.user.id,
      actorRole: session.user.originalRole,
      clinicId,
      action: "subscription.cancel",
      targetType: "Subscription",
      targetId: sub.id,
      metadata: { processor: sub.processor },
    });
    // Their last plan ended: the patient goes inactive (src/lib/churn/inactive).
    // Billing has already stopped, so a failure here never fails the cancel;
    // the nightly pass picks it up.
    let inactive: string;
    try {
      inactive = await markInactiveIfPlansEnded(sub.customerId, {
        trigger: "subscription.cancel",
        actor: { id: session.user.id, role: session.user.originalRole },
      });
    } catch (e) {
      console.error("[churn] marking inactive after a cancel failed", e);
      inactive = "error";
    }
    return NextResponse.json({ ok: true, inactive });
  } catch (e) {
    const status = 500;
    const msg = e instanceof Error ? e.message : "Cancel failed.";
    return NextResponse.json({ error: msg }, { status });
  }
}
