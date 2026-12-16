import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { requireSuperAdminClinicApi } from "@/lib/api-guard";
import { logAudit } from "@/lib/audit";
import { hasUnsettledAttempt } from "@/lib/billing";

/**
 * Push an active subscription's next charge / renewal date to a new date.
 *
 * RevOS keeps the schedule, so this is a simple repoint — no charge happens
 * now, the billing cron just charges on the new date instead.
 */
const Body = z.object({
  // Plain YYYY-MM-DD from a <input type="date">.
  nextPaymentOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Invalid date"),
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

  // Reject dates in the past: the billing cron would charge it right away.
  const target = new Date(`${parsed.data.nextPaymentOn}T00:00:00Z`);
  const todayStart = new Date();
  todayStart.setUTCHours(0, 0, 0, 0);
  if (target.getTime() < todayStart.getTime()) {
    return NextResponse.json(
      { error: "Pick a date today or later." },
      { status: 400 },
    );
  }

  const sub = await prisma.subscription.findFirst({ where: { id, clinicId } });
  if (!sub) {
    return NextResponse.json({ error: "Subscription not found" }, { status: 404 });
  }
  if (sub.status !== "active") {
    return NextResponse.json(
      { error: "Only active subscriptions can be rescheduled." },
      { status: 400 },
    );
  }
  if (sub.processor !== "fortis") {
    // From before Dec 2026 and never moved: nobody bills it. Recorded like
    // swap-card's refusal.
    await logAudit({
      actorId: session.user.id,
      actorRole: session.user.originalRole,
      clinicId,
      action: "subscription.reschedule.failed",
      targetType: "Subscription",
      targetId: sub.id,
      metadata: { stage: "not_billed_by_revos", processor: sub.processor },
    });
    return NextResponse.json(
      { error: "RevOS doesn't bill this subscription (it never moved to RevOS billing). Cancel it, then restart it on a card." },
      { status: 409 },
    );
  }
  // A charge for this subscription that Fortis hasn't confirmed may have gone
  // through: moving the date now could charge the same month twice.
  if (await hasUnsettledAttempt("subscription", sub.id)) {
    return NextResponse.json(
      { error: "A charge for this subscription is waiting to be confirmed in Fortis. Resolve it on Admin → Fortis billing first." },
      { status: 409 },
    );
  }

  try {
    const nextPaymentOn = target;
    // The new date is the billing day from now on (billing keeps a 31st on
    // the 31st after a short month, and a chosen 30th on the 30th).
    const updated = await prisma.subscription.update({
      where: { id: sub.id },
      data: { nextPaymentOn, billingAnchorOn: nextPaymentOn },
    });

    await logAudit({
      actorId: session.user.id,
      actorRole: session.user.originalRole,
      clinicId,
      action: "subscription.reschedule",
      targetType: "Subscription",
      targetId: sub.id,
      metadata: {
        oldNextPaymentOn: sub.nextPaymentOn?.toISOString() ?? null,
        newNextPaymentOn: nextPaymentOn.toISOString(),
      },
    });

    return NextResponse.json({ data: { id: updated.id } });
  } catch (e) {
    const status = 500;
    const msg = e instanceof Error ? e.message : "Failed to reschedule.";
    return NextResponse.json({ error: msg }, { status });
  }
}
