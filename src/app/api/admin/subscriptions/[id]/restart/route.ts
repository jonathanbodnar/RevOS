import { NextRequest, NextResponse } from "next/server";
import { linkedCard, UNLINKED_CARD_MESSAGE } from "@/lib/linked-card";
import { BLOCKED_CARD_MESSAGE, isBlockedCard } from "@/lib/disputes/blocked";
import { logChargeRefused } from "@/lib/disputes/refused";
import { z } from "zod";
import { requireSuperAdminApi } from "@/lib/api-guard";
import { requireStringParams } from "@/lib/route-params";
import { prisma } from "@/lib/prisma";
import { createSubscriptionRecord } from "@/lib/billing";
import { logAudit } from "@/lib/audit";
import { calcFee, baseCentsFromTotal } from "@/lib/fees";

export const dynamic = "force-dynamic";

const Body = z.object({
  paymentMethodId: z.string().min(1),
  // First billing date, YYYY-MM-DD. Must be in the future: a restart resumes
  // recurring billing, it never charges on the spot. Collecting a missed cycle
  // is a separate, deliberate one-off charge on the patient's profile.
  startOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});

/**
 * Replace a subscription that stopped, on a card that works.
 *
 * This always creates a NEW subscription and links it back to the dead one,
 * so reporting reads it as recovered revenue.
 *
 * Deliberately never charges today. The saved-card create path bills the first
 * cycle immediately when startOn is today, and firing that from a list view
 * would bill a patient hundreds of dollars on one click. Billing resumes on the
 * chosen future date instead.
 */
export async function POST(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> },
) {
  const guard = await requireSuperAdminApi();
  if ("error" in guard) return guard.error;

  const params = await requireStringParams(ctx.params, ["id"] as const);
  if (!params.ok) return params.response;
  const { id } = params.value;

  const parsed = Body.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid input" }, { status: 400 });
  }

  const old = await prisma.subscription.findUnique({
    where: { id },
  });
  if (!old) {
    return NextResponse.json({ error: "Subscription not found" }, { status: 404 });
  }
  if (old.status !== "cancelled") {
    return NextResponse.json(
      { error: "That subscription is not cancelled." },
      { status: 400 },
    );
  }

  // Refuse if this one was already restarted, so a double-click or a stale tab
  // cannot leave the patient on two concurrent subscriptions.
  const already = await prisma.subscription.findFirst({
    where: { restartedFromId: old.id },
    select: { id: true },
  });
  if (already) {
    return NextResponse.json(
      { error: "This subscription has already been restarted." },
      { status: 409 },
    );
  }
  const activeExists = await prisma.subscription.findFirst({
    where: { customerId: old.customerId, status: "active" },
    select: { id: true, amountCents: true },
  });
  if (activeExists) {
    return NextResponse.json(
      { error: "This patient already has an active subscription." },
      { status: 409 },
    );
  }

  const saved = await prisma.paymentMethod.findFirst({
    where: { id: parsed.data.paymentMethodId, customerId: old.customerId, isActive: true },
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
    await logChargeRefused({ where: "admin.restart", paymentMethodId: saved.id });
    return NextResponse.json({ error: BLOCKED_CARD_MESSAGE, code: "card_disputed" }, { status: 409 });
  }

  // The stored amount already includes the processing fee. Re-running calcFee
  // over it would bill the fee twice, so recover the original base first.
  const baseCents = baseCentsFromTotal(old.amountCents);
  if (baseCents === null) {
    return NextResponse.json(
      { error: "Could not determine the original amount for this subscription." },
      { status: 422 },
    );
  }
  const { totalCents } = calcFee(baseCents);

  const startOnDate = new Date(`${parsed.data.startOn}T00:00:00.000Z`);
  if (Number.isNaN(startOnDate.getTime())) {
    return NextResponse.json({ error: "Invalid start date" }, { status: 400 });
  }
  const todayUtc = new Date(new Date().toISOString().slice(0, 10) + "T00:00:00.000Z");
  if (startOnDate.getTime() <= todayUtc.getTime()) {
    return NextResponse.json(
      { error: "Pick a future date — restarting never charges the card today." },
      { status: 400 },
    );
  }

  // Claim the restart first. The unique index on restartedFromId is the
  // actual concurrency guard: the reads above are check-then-act, so two
  // overlapping requests would both pass them and both create a live
  // subscription.
  try {
    await prisma.subscriptionRestartClaim.create({ data: { restartedFromId: old.id } });
  } catch {
    return NextResponse.json(
      { error: "This subscription is already being restarted." },
      { status: 409 },
    );
  }

  try {
    // The billing cron charges it first on the chosen date.
    const created = await createSubscriptionRecord({
      clinicId: old.clinicId,
      customerId: old.customerId,
      paymentMethodId: pm.id,
      amountCents: totalCents,
      frequency: old.frequency,
      firstChargeOn: startOnDate,
      description: old.description,
      restartedFromId: old.id,
    });

    await logAudit({
      actorId: guard.session.user.id ?? null,
      actorRole: guard.session.user.originalRole,
      clinicId: old.clinicId,
      action: "subscription.restart",
      targetType: "Subscription",
      targetId: created.id,
      metadata: {
        restartedFrom: old.id,
        baseCents,
        totalCents,
        frequency: old.frequency,
        startOn: parsed.data.startOn,
        paymentMethodId: pm.id,
      },
    });

    return NextResponse.json({ ok: true, data: { id: created.id } }, { status: 201 });
  } catch (e) {
    // Nothing was created, so drop the claim — otherwise a transient error
    // would block this patient's restart forever with no way to clear it.
    await prisma.subscriptionRestartClaim
      .deleteMany({ where: { restartedFromId: { equals: id } } })
      .catch(() => null);
    const status = 500;
    const msg = e instanceof Error ? e.message : "Restart failed.";
    return NextResponse.json({ error: msg }, { status });
  }
}
