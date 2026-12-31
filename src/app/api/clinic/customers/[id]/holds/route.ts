import { NextResponse } from "next/server";
import { linkedCard, UNLINKED_CARD_MESSAGE } from "@/lib/linked-card";
import { BLOCKED_CARD_MESSAGE, isBlockedCard } from "@/lib/disputes/blocked";
import { logChargeRefused } from "@/lib/disputes/refused";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { requireClinicApi, denyProvider } from "@/lib/api-guard";
import { payments, PaymentError } from "@/lib/payments";
import { logAudit } from "@/lib/audit";
import { parseMoneyInputToCents } from "@/lib/format";
import { recordFailedCharge } from "@/lib/failed-charge";
import { recordProcessorCharge } from "@/lib/charge-record";

/**
 * Place an authorization hold on a customer's card.
 *
 * Unlike a normal charge, capture: false reserves funds without moving money.
 * The hold expires after ~7 days (Fortis auth window). The clinic must then
 * either capture (charge actual amount ≤ hold amount) or void (release funds).
 *
 * CC only — ACH does not support holds.
 */
const Body = z.object({
  amount: z.string().min(1),
  paymentMethodId: z.string().min(1),
  description: z.string().optional(),
});

export async function POST(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
) {
  // The front desk too: adding and running cards is their job (src/lib/roles.ts).
  const guard = await requireClinicApi({ allowFrontDesk: true });
  if ("error" in guard) return guard.error;
  const { session, clinicId } = guard;
  const denied = denyProvider(session);
  if (denied) return denied;
  const { id } = await ctx.params;

  const parsed = Body.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid input" }, { status: 400 });
  }

  const cents = parseMoneyInputToCents(parsed.data.amount);
  if (cents === null || cents < 50) {
    return NextResponse.json(
      { error: "Hold amount must be at least $0.50" },
      { status: 400 },
    );
  }

  const customer = await prisma.customer.findFirst({
    where: { id, clinicId },
    include: { clinic: true },
  });
  if (!customer) {
    return NextResponse.json({ error: "Customer not found" }, { status: 404 });
  }

  const saved = await prisma.paymentMethod.findFirst({
    where: { id: parsed.data.paymentMethodId, customerId: id, isActive: true },
  });
  if (!saved) {
    return NextResponse.json(
      { error: "Payment method not found" },
      { status: 404 },
    );
  }
  // A duplicate row of a linked card uses that card; nobody re-enters a card.
  const pm = await linkedCard(saved);
  if (!pm) {
    return NextResponse.json({ error: UNLINKED_CARD_MESSAGE }, { status: 409 });
  }
  // A card with a dispute with the bank is never charged or put on a plan (docs/disputes.md).
  if (isBlockedCard(saved, pm)) {
    await logChargeRefused({ where: "clinic.hold", paymentMethodId: saved.id });
    return NextResponse.json({ error: BLOCKED_CARD_MESSAGE, code: "card_disputed" }, { status: 409 });
  }
  if (pm.sourceType !== "cc") {
    return NextResponse.json(
      { error: "Holds require a credit card — ACH is not supported" },
      { status: 400 },
    );
  }
  try {
    const clinicLabel = customer.clinic?.name ?? "RevOS";
    const desc = parsed.data.description
      ? `[${clinicLabel}] ${parsed.data.description}`
      : `[${clinicLabel}] Hold`;

    const hold = await payments.authHold({
      accountVaultId: pm.fortisAccountVaultId,
      amount: cents,
      description: desc,
    });

    const charge = await recordProcessorCharge({
      clinicId,
      customerId: id,
      paymentMethodId: pm.id,
      fortisTransactionId: hold.data.id,
      amountCents: cents,
      status: "authorized",
      paymentMethodType: "cc",
      description: parsed.data.description ?? null,
    });

    await logAudit({
      actorId: session.user.id,
      actorRole: session.user.originalRole,
      clinicId,
      action: "hold.place",
      targetType: "Charge",
      targetId: charge.id,
      metadata: { amountCents: cents, description: parsed.data.description },
    });

    return NextResponse.json({ id: charge.id });
  } catch (e) {
    const status = e instanceof PaymentError ? e.status : 500;
    const msg = e instanceof Error ? e.message : "Hold failed";
    if (e instanceof PaymentError && e.kind === "unknown") {
      return NextResponse.json({ error: `${msg} The hold may have been placed: check Fortis before trying again.` }, { status: 502 });
    }
    if (!(e instanceof PaymentError && e.kind === "declined")) {
      return NextResponse.json({ error: msg }, { status });
    }
    // A declined authorization is still a denied payment attempt — record it so
    // it surfaces in reports and fires the failed-payment webhook.
    await recordFailedCharge({
      clinicId,
      customerId: id,
      paymentMethodId: pm.id,
      amountCents: cents,
      reason: msg,
      paymentMethodType: pm.sourceType,
      description: parsed.data.description
        ? `Hold — ${parsed.data.description}`
        : "Hold",
    });
    return NextResponse.json({ error: msg }, { status });
  }
}
