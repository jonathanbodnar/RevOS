import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireSuperAdminClinicApi } from "@/lib/api-guard";
import { logAudit } from "@/lib/audit";
import { cancelScheduleBilling } from "@/lib/deactivate-billing";
import { markInactiveIfPlansEnded } from "@/lib/churn/inactive";

/**
 * Cancel a customer's installment schedule.
 *
 * Same guard as subscription cancel: only super admins (or the impersonating
 * super admin acting as a clinic) can perform this. Clinic admins / team
 * members cannot.
 *
 * This cancels future payments only. Refunding any payments that have
 * already been collected is done from the customer's Transactions tab,
 * where each paid installment shows up as an individual Charge with its
 * own refund button.
 */
export async function POST(
  _req: Request,
  ctx: { params: Promise<{ id: string }> },
) {
  const guard = await requireSuperAdminClinicApi();
  if ("error" in guard) return guard.error;
  const { session, clinicId } = guard;
  const { id } = await ctx.params;

  const schedule = await prisma.paymentSchedule.findFirst({
    where: { id, clinicId },
  });
  if (!schedule) {
    return NextResponse.json(
      { error: "Installment schedule not found" },
      { status: 404 },
    );
  }
  if (schedule.status === "cancelled") {
    return NextResponse.json({ ok: true, alreadyCancelled: true });
  }
  try {
    // RevOS is the only biller: cancelling the row stops the billing cron for
    // its items. A plan from before Dec 2026 that never moved (processor in
    // the audit row) is billed by nobody and is cancelled the same way.
    await cancelScheduleBilling(schedule);
    await logAudit({
      actorId: session.user.id,
      actorRole: session.user.originalRole,
      clinicId,
      action: "installment_schedule.cancel",
      targetType: "PaymentSchedule",
      targetId: schedule.id,
      metadata: {
        totalAmountCents: schedule.totalAmountCents,
        paidAmountCents: schedule.paidAmountCents,
        processor: schedule.processor,
      },
    });
    // Their last plan ended: the patient goes inactive (src/lib/churn/inactive).
    // Billing has already stopped, so a failure here never fails the cancel;
    // the nightly pass picks it up.
    let inactive: string;
    try {
      inactive = await markInactiveIfPlansEnded(schedule.customerId, {
        trigger: "installment_schedule.cancel",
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
