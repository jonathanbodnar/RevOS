import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { requireSuperAdminClinicApi } from "@/lib/api-guard";
import { payments, PaymentError, fortisTransactionOf } from "@/lib/payments";
import { logAudit } from "@/lib/audit";
import { parseMoneyInputToCents } from "@/lib/format";

const Body = z.object({
  amount: z.string().optional(),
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
    return NextResponse.json({ error: "Invalid input" }, { status: 400 });
  }

  const charge = await prisma.charge.findFirst({
    where: { id, clinicId },
  });
  if (!charge) {
    return NextResponse.json({ error: "Charge not found" }, { status: 404 });
  }

  // Only settled (captured) charges can be refunded. Auth holds must be
  // voided/captured, and failed charges never moved money.
  if (!["paid", "refunded"].includes(charge.status)) {
    return NextResponse.json(
      {
        error:
          charge.status === "authorized" || charge.status === "voided"
            ? "This is an authorization hold, not a settled charge. Void or capture it instead of refunding."
            : `Cannot refund a charge with status "${charge.status}".`,
      },
      { status: 400 },
    );
  }

  const remainingCents = charge.amountCents - charge.refundedCents;
  if (remainingCents <= 0) {
    return NextResponse.json(
      { error: "This charge has already been fully refunded." },
      { status: 400 },
    );
  }

  let cents: number | undefined;
  if (parsed.data.amount) {
    const c = parseMoneyInputToCents(parsed.data.amount);
    if (c === null || c < 1) {
      return NextResponse.json({ error: "Invalid refund amount" }, { status: 400 });
    }
    if (c > remainingCents) {
      return NextResponse.json(
        {
          error: `Refund amount exceeds the remaining refundable balance of ${(remainingCents / 100).toLocaleString("en-US", { style: "currency", currency: "USD" })}.`,
        },
        { status: 400 },
      );
    }
    cents = c;
  }

  try {
    const amount = cents ?? remainingCents;
    const lp = await payments.refund(fortisTransactionOf(charge), amount, {
      fullRemaining: amount === remainingCents && charge.refundedCents === 0,
    });
    const newRefunded = charge.refundedCents + lp.data.refundedAmount;
    const updated = await prisma.charge.update({
      where: { id: charge.id },
      data: {
        refundedCents: newRefunded,
        status:
          newRefunded >= charge.amountCents ? "refunded" : charge.status,
      },
    });
    await logAudit({
      actorId: session.user.id,
      actorRole: session.user.originalRole,
      clinicId,
      action: "charge.refund",
      targetType: "Charge",
      targetId: charge.id,
      metadata: {
        refundedAmount: lp.data.refundedAmount,
        partial: newRefunded < charge.amountCents,
        voided: lp.data.voided,
        fortisTransactionId: lp.data.id,
        totalRefundedCents: newRefunded,
        chargeAmountCents: charge.amountCents,
      },
    });
    return NextResponse.json({ data: { id: updated.id } });
  } catch (e) {
    const status = e instanceof PaymentError ? e.status : 500;
    const msg = e instanceof Error ? e.message : "Refund failed.";
    return NextResponse.json({ error: msg }, { status });
  }
}
