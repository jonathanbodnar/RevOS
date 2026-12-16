import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { requireSuperAdminClinicApi } from "@/lib/api-guard";
import { hasUnsettledAttempt, newScheduleItems, parseScheduleItems } from "@/lib/billing";
import { logAudit } from "@/lib/audit";

/**
 * Change the date(s) of the upcoming payments on an installment schedule
 * (including a deferred down payment, which is itself a one-payment schedule).
 *
 * The still-pending payments are replaced by the new list (new dates and
 * amounts). Payments already collected or declined stay as history (the
 * money is already in, or it's with collections).
 */
const Body = z.object({
  payments: z
    .array(
      z.object({
        amount: z.number().int().min(50),
        date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Invalid date"),
      }),
    )
    .min(1),
});

export async function POST(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
) {
  const guard = await requireSuperAdminClinicApi();
  if ("error" in guard) return guard.error;
  const { session, clinicId } = guard;
  const { id } = await ctx.params;

  const parsed = Body.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message || "Invalid input" },
      { status: 400 },
    );
  }

  const todayStr = new Date().toISOString().slice(0, 10);
  if (parsed.data.payments.some((p) => p.date < todayStr)) {
    return NextResponse.json(
      { error: "Payment dates can't be in the past." },
      { status: 400 },
    );
  }

  const schedule = await prisma.paymentSchedule.findFirst({
    where: { id, clinicId },
  });
  if (!schedule) {
    return NextResponse.json({ error: "Schedule not found" }, { status: 404 });
  }
  if (schedule.status !== "active") {
    return NextResponse.json(
      { error: "Only active schedules can be rescheduled." },
      { status: 400 },
    );
  }
  if (schedule.processor !== "fortis") {
    // From before Dec 2026 and never moved: nobody bills it. Recorded like
    // swap-card's refusal.
    await logAudit({
      actorId: session.user.id,
      actorRole: session.user.originalRole,
      clinicId,
      action: "installment_schedule.reschedule.failed",
      targetType: "PaymentSchedule",
      targetId: schedule.id,
      metadata: { stage: "not_billed_by_revos", processor: schedule.processor },
    });
    return NextResponse.json(
      { error: "RevOS doesn't bill this plan (it never moved to RevOS billing), so there is nothing to reschedule." },
      { status: 409 },
    );
  }
  if (!schedule.paymentMethodId) {
    return NextResponse.json(
      { error: "Schedule has no payment method." },
      { status: 400 },
    );
  }
  if (await hasUnsettledAttempt("installment", schedule.id)) {
    return NextResponse.json(
      { error: "A payment on this plan is waiting to be confirmed in Fortis. Resolve it on Admin → Fortis billing first." },
      { status: 409 },
    );
  }

  try {
    const kept = parseScheduleItems(schedule.paymentsJson).filter(
      (p) => p.status === "paid" || p.status === "failed",
    );
    const items = [...kept, ...newScheduleItems(parsed.data.payments, kept)];
    const updated = await prisma.paymentSchedule.update({
      where: { id: schedule.id },
      data: {
        paymentsJson: JSON.stringify(items),
        totalAmountCents: items.reduce((sum, p) => sum + p.amount, 0),
      },
    });

    await logAudit({
      actorId: session.user.id,
      actorRole: session.user.originalRole,
      clinicId,
      action: "installment_schedule.reschedule",
      targetType: "PaymentSchedule",
      targetId: schedule.id,
      metadata: { payments: parsed.data.payments, keptItems: kept.length },
    });

    return NextResponse.json({ ok: true, data: { id: updated.id } });
  } catch (e) {
    const status = 500;
    const msg = e instanceof Error ? e.message : "Failed to reschedule.";
    return NextResponse.json({ error: msg }, { status });
  }
}
