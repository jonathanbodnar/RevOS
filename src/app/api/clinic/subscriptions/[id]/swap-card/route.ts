import { NextResponse } from "next/server";
import { linkedCard, UNLINKED_CARD_MESSAGE } from "@/lib/linked-card";
import { BLOCKED_CARD_MESSAGE, isBlockedCard } from "@/lib/disputes/blocked";
import { logChargeRefused } from "@/lib/disputes/refused";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { requireClinicAdminApi } from "@/lib/api-guard";
import { logAudit } from "@/lib/audit";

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
  // A payment method id (cuid); capped so a bad request never lands in the audit log at length.
  paymentMethodId: z.string().min(1).max(40),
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
  // A row from before Dec 2026 that never moved to RevOS billing: nobody bills
  // it, so a new card would never be charged. Cancel it and restart it instead.
  if (sub.processor !== "fortis") {
    await logAudit({
      actorId: session.user.id,
      actorRole: session.user.originalRole,
      clinicId,
      action: "subscription.swap_card.failed",
      targetType: "Subscription",
      targetId: sub.id,
      metadata: { stage: "not_billed_by_revos", processor: sub.processor, newPaymentMethodId: parsed.data.paymentMethodId },
    });
    return NextResponse.json(
      { error: "RevOS doesn't bill this subscription (it never moved to RevOS billing). Cancel it, then restart it on the new card." },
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
  // A card with a dispute with the bank is never charged or put on a plan (docs/disputes.md).
  if (isBlockedCard(saved, pm)) {
    await logChargeRefused({ where: "clinic.swap_card", paymentMethodId: saved.id });
    return NextResponse.json({ error: BLOCKED_CARD_MESSAGE, code: "card_disputed" }, { status: 409 });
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
