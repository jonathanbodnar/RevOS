import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { requireClinicAdminApi } from "@/lib/api-guard";
import { lunarpay, LunarPayError } from "@/lib/lunarpay";
import { logAudit } from "@/lib/audit";

/**
 * Swap the card on an active subscription.
 *
 * LunarPay's PATCH /subscriptions endpoint only supports amount / frequency /
 * nextPaymentOn — it cannot repoint a subscription to a different saved card.
 * So we cancel the existing LunarPay subscription and recreate it on the new
 * payment method, preserving the existing next-payment date so the customer is
 * not charged early or twice:
 *
 *   startOn = nextPaymentOn − 1 cycle   ⇒   new nextPaymentOn = old nextPaymentOn
 *
 * (LunarPay's first cron charge lands at startOn + 1 cycle — the same
 * convention used everywhere else in this codebase.)
 *
 * Clinic admins can do this as well as super admins: when a patient's card is
 * declined, the clinic adds the new card, charges what was missed, and moves
 * the subscription to it (JB's rule: clinic admins take money, never refund).
 * Providers can't. Rescheduling and cancelling stay with super admins.
 */
const Body = z.object({
  paymentMethodId: z.string().min(1),
});

type Frequency = "weekly" | "monthly" | "quarterly" | "yearly";

export async function POST(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
) {
  const guard = await requireClinicAdminApi();
  if ("error" in guard) return guard.error;
  const { session, clinicId } = guard;
  const { id } = await ctx.params;

  const parsed = Body.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid input" }, { status: 400 });
  }

  const sub = await prisma.subscription.findFirst({
    where: { id, clinicId },
    include: { customer: true },
  });
  if (!sub) {
    return NextResponse.json({ error: "Subscription not found" }, { status: 404 });
  }
  if (sub.status !== "active") {
    return NextResponse.json(
      { error: "Only active subscriptions can have their card swapped." },
      { status: 400 },
    );
  }
  if (!sub.customer?.lunarpayCustomerId) {
    return NextResponse.json(
      { error: "Customer not synced to LunarPay" },
      { status: 400 },
    );
  }
  if (parsed.data.paymentMethodId === sub.paymentMethodId) {
    return NextResponse.json(
      { error: "That card is already on this subscription." },
      { status: 400 },
    );
  }

  const pm = await prisma.paymentMethod.findFirst({
    where: {
      id: parsed.data.paymentMethodId,
      customerId: sub.customerId,
      isActive: true,
    },
  });
  if (!pm) {
    return NextResponse.json({ error: "Payment method not found" }, { status: 404 });
  }

  const frequency = sub.frequency as Frequency;
  // Preserve the existing billing date. If we somehow don't have a next date,
  // start a fresh cycle from today.
  const startOn =
    sub.nextPaymentOn && sub.nextPaymentOn.getTime() > Date.now()
      ? subtractOneFrequencyIso(sub.nextPaymentOn, frequency)
      : todayIso();

  // How far the swap got, so a failure is reported (and recorded) for what
  // actually happened at LunarPay.
  let oldCancelled = false;
  let newLpSub: Awaited<ReturnType<typeof lunarpay.createSubscription>> | null = null;
  try {
    // 1) Cancel the old LunarPay subscription so it stops charging the old card.
    await lunarpay.cancelSubscription(sub.lunarpaySubscriptionId);
    oldCancelled = true;

    // 2) Recreate it on the new card, preserving the schedule (no immediate
    //    charge — first cron charge is startOn + 1 cycle).
    newLpSub = await lunarpay.createSubscription({
      customerId: pm.lunarpayCustomerId ?? sub.customer.lunarpayCustomerId,
      paymentMethodId: pm.lunarpayPaymentMethodId,
      amount: sub.amountCents,
      frequency,
      startOn,
    });
    const lpSub = newLpSub;

    const nextPaymentOn = lpSub.data.nextPaymentOn
      ? new Date(lpSub.data.nextPaymentOn)
      : sub.nextPaymentOn ?? new Date(startOn);

    // LunarPay now bills the new card: saving that must not be lost to one
    // blip, so try twice.
    const save = () =>
      prisma.subscription.update({
        where: { id: sub.id },
        data: {
          lunarpaySubscriptionId: lpSub.data.id,
          paymentMethodId: pm.id,
          status: lpSub.data.status,
          startOn: lpSub.data.startOn ? new Date(lpSub.data.startOn) : new Date(startOn),
          nextPaymentOn,
        },
      });
    const updated = await save().catch(() => save());

    await logAudit({
      actorId: session.user.id,
      actorRole: session.user.originalRole,
      clinicId,
      action: "subscription.swap_card",
      targetType: "Subscription",
      targetId: sub.id,
      metadata: {
        oldLunarpaySubscriptionId: sub.lunarpaySubscriptionId,
        newLunarpaySubscriptionId: lpSub.data.id,
        oldPaymentMethodId: sub.paymentMethodId,
        newPaymentMethodId: pm.id,
      },
    });

    return NextResponse.json({ data: { id: updated.id } });
  } catch (e) {
    const status = e instanceof LunarPayError ? e.status : 500;
    const msg = e instanceof Error ? e.message : "Failed to swap card.";
    const stage = newLpSub ? "save" : oldCancelled ? "create" : "cancel";
    await logAudit({
      actorId: session.user.id,
      actorRole: session.user.originalRole,
      clinicId,
      action: "subscription.swap_card.failed",
      targetType: "Subscription",
      targetId: sub.id,
      metadata: {
        stage,
        oldCancelled,
        oldLunarpaySubscriptionId: sub.lunarpaySubscriptionId,
        newLunarpaySubscriptionId: newLpSub?.data.id ?? null,
        newPaymentMethodId: pm.id,
        error: msg.slice(0, 200),
      },
    });

    if (newLpSub) {
      // The swap happened at LunarPay (the new card is billing); only RevOS's
      // copy didn't save. Never mark it cancelled or ask for another one.
      return NextResponse.json(
        {
          error: `The card was swapped (LunarPay subscription #${newLpSub.data.id} now bills the new card), but RevOS couldn't save it. Don't start another subscription; ask a super admin to fix this record.`,
        },
        { status: 500 },
      );
    }
    if (oldCancelled) {
      // The old subscription is stopped at LunarPay and nothing replaced it:
      // show that here too, so nobody thinks it's still billing.
      await prisma.subscription
        .update({
          where: { id: sub.id },
          data: { status: "cancelled", cancelledAt: new Date(), cancelReason: "manual" },
        })
        .catch(() => {});
      const next =
        sub.nextPaymentOn && sub.nextPaymentOn.getTime() > Date.now()
          ? `with its first charge on ${sub.nextPaymentOn.toISOString().slice(0, 10)}`
          : "charging today";
      return NextResponse.json(
        {
          error: `The old subscription was stopped, but the new one couldn't start (${msg}). Start a new subscription on the new card, ${next}.`,
        },
        { status },
      );
    }
    return NextResponse.json({ error: msg }, { status });
  }
}

function todayIso(): string {
  const d = new Date();
  return new Date(
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 0, 0, 0),
  )
    .toISOString()
    .replace(".000Z", "Z");
}

function subtractOneFrequencyIso(date: Date, frequency: Frequency): string {
  const d = new Date(date);
  switch (frequency) {
    case "weekly":
      d.setUTCDate(d.getUTCDate() - 7);
      break;
    case "quarterly":
      d.setUTCMonth(d.getUTCMonth() - 3);
      break;
    case "yearly":
      d.setUTCFullYear(d.getUTCFullYear() - 1);
      break;
    default:
      d.setUTCMonth(d.getUTCMonth() - 1);
  }
  return d.toISOString().replace(".000Z", "Z");
}
