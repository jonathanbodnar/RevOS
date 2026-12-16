import { NextResponse } from "next/server";
import { linkedCard, UNLINKED_CARD_MESSAGE } from "@/lib/linked-card";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { requireClinicAdminApi } from "@/lib/api-guard";
import { logAudit } from "@/lib/audit";
import { moveOneSubscription } from "@/lib/fortis-migration";

/**
 * Swap the card on an active subscription.
 *
 * RevOS bills the subscription itself, so this just points it at the new
 * card: the next charge (on the same date) goes to the new card, and nothing
 * is charged now.
 *
 * Clinic admins can do this as well as super admins: when a patient's card is
 * declined, the clinic adds the new card, charges what was missed, and moves
 * the subscription to it (JB's rule: clinic admins take money, never refund).
 * Providers can't. Rescheduling and cancelling stay with super admins.
 */
const Body = z.object({
  paymentMethodId: z.string().min(1),
});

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

  const sub = await prisma.subscription.findFirst({ where: { id, clinicId } });
  if (!sub) {
    return NextResponse.json({ error: "Subscription not found" }, { status: 404 });
  }
  if (sub.status !== "active") {
    return NextResponse.json(
      { error: "Only active subscriptions can have their card swapped." },
      { status: 400 },
    );
  }
  if (sub.processor === "moving") {
    return NextResponse.json(
      { error: "This subscription is mid-move to Fortis. Try again after it's checked on Admin → Fortis move." },
      { status: 409 },
    );
  }
  if (parsed.data.paymentMethodId === sub.paymentMethodId) {
    return NextResponse.json(
      { error: "That card is already on this subscription." },
      { status: 400 },
    );
  }

  const saved = await prisma.paymentMethod.findFirst({
    where: {
      id: parsed.data.paymentMethodId,
      customerId: sub.customerId,
      isActive: true,
    },
  });
  if (!saved) {
    return NextResponse.json({ error: "Payment method not found" }, { status: 404 });
  }
  // A duplicate row of a linked card uses that card; nobody re-enters a card.
  const pm = await linkedCard(saved);
  if (!pm) {
    return NextResponse.json({ error: UNLINKED_CARD_MESSAGE }, { status: 409 });
  }

  // Still billed by LunarPay: moving it to RevOS on the new card is the swap
  // (cancel at LunarPay, confirm, then RevOS bills the new card on the same date).
  if (sub.processor === "lunarpay") {
    const moved = await moveOneSubscription(sub.id, {
      dryRun: false,
      actor: { id: session.user.id, role: session.user.originalRole },
      paymentMethodId: pm.id,
      minDaysAhead: 1,
    });
    await logAudit({
      actorId: session.user.id,
      actorRole: session.user.originalRole,
      clinicId,
      action: moved.outcome === "moved" ? "subscription.swap_card" : "subscription.swap_card.failed",
      targetType: "Subscription",
      targetId: sub.id,
      metadata: { stage: "move_from_lunarpay", outcome: moved.outcome, oldPaymentMethodId: sub.paymentMethodId, newPaymentMethodId: pm.id },
    });
    if (moved.outcome === "moved") return NextResponse.json({ data: { id: sub.id } });
    const why: Record<string, string> = {
      skipped_due_soon: "LunarPay bills it within a day; swap the card after that charge.",
      cancel_unconfirmed: "LunarPay didn't confirm the cancel. Nothing new will bill it until it's checked on Admin → Fortis move.",
      skipped_mismatch: "LunarPay's amount or schedule differs from RevOS's; fix that first.",
    };
    return NextResponse.json(
      { error: why[moved.outcome] ?? `Couldn't move it off LunarPay (${moved.outcome}${moved.error ? `: ${moved.error}` : ""}). Nothing was charged.` },
      { status: 409 },
    );
  }

  try {
    const updated = await prisma.subscription.update({
      where: { id: sub.id },
      data: { paymentMethodId: pm.id },
    });

    await logAudit({
      actorId: session.user.id,
      actorRole: session.user.originalRole,
      clinicId,
      action: "subscription.swap_card",
      targetType: "Subscription",
      targetId: sub.id,
      metadata: {
        oldPaymentMethodId: sub.paymentMethodId,
        newPaymentMethodId: pm.id,
        nextPaymentOn: sub.nextPaymentOn?.toISOString() ?? null,
      },
    });

    return NextResponse.json({ data: { id: updated.id } });
  } catch (e) {
    const msg = e instanceof Error ? e.message : "Failed to swap card.";
    await logAudit({
      actorId: session.user.id,
      actorRole: session.user.originalRole,
      clinicId,
      action: "subscription.swap_card.failed",
      targetType: "Subscription",
      targetId: sub.id,
      metadata: { stage: "save", newPaymentMethodId: pm.id, error: msg.slice(0, 200) },
    });
    return NextResponse.json({ error: "Couldn't swap the card. Nothing was charged; try again." }, { status: 500 });
  }
}
