import { NextResponse } from "next/server";
import { linkedCard, UNLINKED_CARD_MESSAGE } from "@/lib/linked-card";
import { BLOCKED_CARD_MESSAGE, isBlockedCard } from "@/lib/disputes/blocked";
import { logChargeRefused } from "@/lib/disputes/refused";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { requireClinicApi, denyProvider } from "@/lib/api-guard";
import { isFrontDeskRole } from "@/lib/roles";
import { payments, PaymentError, UNCONFIRMED_MESSAGE } from "@/lib/payments";
import { createScheduleRecord } from "@/lib/billing";
import { logAudit } from "@/lib/audit";
import { formatMoneyCents, parseMoneyInputToCents } from "@/lib/format";
import { calcFee } from "@/lib/fees";
import { recordFailedCharge } from "@/lib/failed-charge";
import { recordProcessorCharge } from "@/lib/charge-record";
import { paymentTexts } from "@/lib/flows/billing-texts";
import { afterResponse } from "@/lib/flows/send";

const Body = z.object({
  paymentMethodId: z.string().min(1),
  amount: z.string().min(1),
  description: z.string().optional(),
  // Optional future date (YYYY-MM-DD). When set to a future day, the charge is
  // saved as a one-item payment plan that the billing cron charges that day.
  scheduledDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
});

function todayDateStr(): string {
  const n = new Date();
  const y = n.getFullYear();
  const m = String(n.getMonth() + 1).padStart(2, "0");
  const d = String(n.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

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
  // A future date makes this a payment schedule, and plans aren't the front
  // desk's: they charge today only. Checked before anything is looked up.
  if (
    isFrontDeskRole(session.user.originalRole) &&
    parsed.data.scheduledDate &&
    parsed.data.scheduledDate > todayDateStr()
  ) {
    return NextResponse.json(
      { error: "The front desk can't schedule payments. Charge today, or ask a clinic admin." },
      { status: 403 },
    );
  }
  const cents = parseMoneyInputToCents(parsed.data.amount);
  if (cents === null || cents < 50) {
    return NextResponse.json(
      { error: "Amount must be at least $0.50" },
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
    where: { id: parsed.data.paymentMethodId, customerId: customer.id, isActive: true },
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
    await logChargeRefused({ where: "clinic.charge", paymentMethodId: saved.id });
    return NextResponse.json({ error: BLOCKED_CARD_MESSAGE, code: "card_disputed" }, { status: 409 });
  }

  // Tag charge with clinic context in the description so it's auditable in
  // the shared merchant dashboard.
  const clinicLabel = customer.clinic?.name ?? "Clinic";
  const description = parsed.data.description
    ? `[${clinicLabel}] ${parsed.data.description}`
    : `[${clinicLabel}]`;

  const { totalCents } = calcFee(cents);

  // Future-dated one-time payment: a single-item payment plan that the
  // billing cron charges on the chosen day. A date of today (or in the past)
  // falls through to an immediate charge.
  const scheduledDate = parsed.data.scheduledDate ?? null;
  if (scheduledDate && scheduledDate > todayDateStr()) {
    const schedule = await createScheduleRecord({
      clinicId,
      customerId: customer.id,
      paymentMethodId: pm.id,
      description: parsed.data.description || null,
      payments: [{ amount: totalCents, date: scheduledDate }],
    });

    await logAudit({
      actorId: session.user.id,
      actorRole: session.user.originalRole,
      clinicId,
      action: "charge.schedule",
      targetType: "PaymentSchedule",
      targetId: schedule.id,
      metadata: { baseCents: cents, totalCents, scheduledDate },
    });

    return NextResponse.json(
      { data: { id: schedule.id, scheduled: true } },
      { status: 201 },
    );
  }

  let lp: Awaited<ReturnType<typeof payments.charge>>;
  try {
    lp = await payments.charge({
      accountVaultId: pm.fortisAccountVaultId,
      amount: totalCents,
      description,
      kind: "one_off",
    });
  } catch (e) {
    const status = e instanceof PaymentError ? e.status : 500;
    const msg = e instanceof Error ? e.message : "Charge failed.";
    if (e instanceof PaymentError && e.kind === "unknown") {
      // May have gone through: no failed-payment row, no "try again".
      await logAudit({
        actorId: session.user.id,
        actorRole: session.user.originalRole,
        clinicId,
        action: "charge.unconfirmed",
        targetType: "Customer",
        targetId: customer.id,
        metadata: { totalCents, reference: e.reference ?? null },
      });
      return NextResponse.json({ error: `${msg} ${UNCONFIRMED_MESSAGE}` }, { status: 502 });
    }
    if (e instanceof PaymentError && e.kind === "declined") {
      await recordFailedCharge({
        clinicId,
        customerId: customer.id,
        paymentMethodId: pm.id,
        amountCents: totalCents,
        reason: msg,
        paymentMethodType: pm.sourceType,
        description: parsed.data.description || null,
      });
    }
    return NextResponse.json({ error: msg }, { status });
  }

  // The card is charged from here on. A failure to save it must not be
  // recorded as a declined payment (or fire the failed-payment alert), and
  // must not read as "try again".
  let charge: Awaited<ReturnType<typeof recordProcessorCharge>>;
  try {
    charge = await recordProcessorCharge({
      clinicId,
      customerId: customer.id,
      paymentMethodId: pm.id,
      fortisTransactionId: lp.data.id,
      amountCents: lp.data.amount,
      status: lp.data.status,
      paymentMethodType: lp.data.paymentMethod,
      description: parsed.data.description || null,
    });
  } catch (e) {
    console.error(
      `[charges] Fortis transaction ${lp.data.id} succeeded but could not be saved`,
      e,
    );
    return NextResponse.json(
      {
        error: `The card was charged ${formatMoneyCents(lp.data.amount)}, but saving the charge failed. Don't charge again — contact support (Fortis transaction ${lp.data.id}).`,
      },
      { status: 500 },
    );
  }

  await logAudit({
    actorId: session.user.id,
    actorRole: session.user.originalRole,
    clinicId,
    action: "charge.create",
    targetType: "Charge",
    targetId: charge.id,
    metadata: { baseCents: cents, totalCents },
  });

  // The welcome text (their first payment) or a receipt, after the response
  // (this never waits on texting, and never fails).
  const paid = { customerId: customer.id, chargeId: charge.id, amountCents: charge.amountCents };
  await afterResponse("clinic charge texts", () => paymentTexts({ ...paid, clinicId, source: "clinic_charge" }));

  return NextResponse.json({ data: { id: charge.id } }, { status: 201 });
}
