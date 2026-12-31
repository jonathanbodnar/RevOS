import { NextResponse } from "next/server";
import { linkedCard, UNLINKED_CARD_MESSAGE } from "@/lib/linked-card";
import { BLOCKED_CARD_MESSAGE, isBlockedCard } from "@/lib/disputes/blocked";
import { logChargeRefused } from "@/lib/disputes/refused";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { requireClinicApi, denyProvider } from "@/lib/api-guard";
import { randomBytes } from "crypto";
import { payments, PaymentError, UNCONFIRMED_MESSAGE } from "@/lib/payments";
import { addFrequency, createSubscriptionRecord, parseDay } from "@/lib/billing";
import { logAudit } from "@/lib/audit";
import { formatMoneyCents, parseMoneyInputToCents } from "@/lib/format";
import { calcFee } from "@/lib/fees";
import { recordFailedCharge } from "@/lib/failed-charge";
import { recordProcessorCharge } from "@/lib/charge-record";
import { paymentTexts } from "@/lib/flows/billing-texts";
import { afterResponse } from "@/lib/flows/send";

/**
 * Start a subscription for a customer.
 *
 * Two modes:
 *
 * A) paymentMethodId provided — charge a card already on file. We charge the
 *    first cycle now through Fortis (fee included) unless it's a trial or
 *    starts later, and save the subscription; the billing cron charges every
 *    cycle after that.
 *
 * B) no paymentMethodId — make a one-time link to RevOS's pay page (mode
 *    "subscription") for this patient. They enter a card there; the first
 *    charge and the subscription happen on submit.
 */
const Body = z.object({
  amount: z.string().min(1),
  frequency: z.enum(["weekly", "monthly", "quarterly", "yearly"]),
  description: z.string().optional(),
  trial: z.boolean().optional(),
  // Optional future date (YYYY-MM-DD) for the first cycle. If omitted or today,
  // the first cycle is charged immediately when a saved card is used.
  startOn: z.string().optional(),
  // When set, charge a saved card directly instead of generating a link.
  paymentMethodId: z.string().optional(),
});

type Frequency = "weekly" | "monthly" | "quarterly" | "yearly";

function todayIsoDate(): string {
  return new Date().toISOString().slice(0, 10);
}

function normalizeStartOn(raw: string | undefined): {
  day: string;
  isFuture: boolean;
} {
  // Accept YYYY-MM-DD. Anything earlier than today is clamped to today.
  const today = todayIsoDate();
  const day = !raw || raw.slice(0, 10) < today ? today : raw.slice(0, 10);
  return { day, isFuture: day > today };
}

export async function POST(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
) {
  const guard = await requireClinicApi();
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
    return NextResponse.json({ error: "Amount must be at least $0.50" }, { status: 400 });
  }

  const customer = await prisma.customer.findFirst({
    where: { id, clinicId },
    include: { clinic: true },
  });
  if (!customer) {
    return NextResponse.json({ error: "Customer not found" }, { status: 404 });
  }

  const appUrl = process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000";
  const clinicLabel = customer.clinic?.name ?? "Clinic";
  const description = parsed.data.description
    ? `[${clinicLabel}] ${parsed.data.description}`
    : `[${clinicLabel}] Subscription — ${parsed.data.frequency}`;

  // ─── MODE A: charge a saved card directly ────────────────────────────────
  if (parsed.data.paymentMethodId) {
    const saved = await prisma.paymentMethod.findFirst({
      where: {
        id: parsed.data.paymentMethodId,
        customerId: customer.id,
        isActive: true,
      },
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
      await logChargeRefused({ where: "clinic.subscription", paymentMethodId: saved.id });
      return NextResponse.json({ error: BLOCKED_CARD_MESSAGE, code: "card_disputed" }, { status: 409 });
    }

    const { totalCents } = calcFee(cents);
    const frequency = parsed.data.frequency;
    const isTrial = !!parsed.data.trial;
    const { day: startDay, isFuture: startInFuture } = normalizeStartOn(parsed.data.startOn);
    // Charge the first cycle now only when it isn't a trial and starts today.
    // A later start: the billing cron charges the first cycle on that day. A
    // trial: the first charge is one cycle from today.
    const chargeFirstNow = !isTrial && !startInFuture;
    const firstCronCharge = startInFuture
      ? parseDay(startDay)
      : addFrequency(parseDay(startDay), frequency);

    // Set once the first cycle is charged, so a later failure isn't retried
    // into a second charge.
    let chargedCents = 0;
    let firstTxnId: string | null = null;
    try {
      if (chargeFirstNow) {
        let first: Awaited<ReturnType<typeof payments.charge>>;
        try {
          first = await payments.charge({
            accountVaultId: pm.fortisAccountVaultId,
            amount: totalCents,
            description,
            kind: "first",
          });
        } catch (e) {
          if (e instanceof PaymentError && e.kind === "declined") {
            await recordFailedCharge({
              clinicId,
              customerId: customer.id,
              paymentMethodId: pm.id,
              amountCents: totalCents,
              reason: e.message,
              paymentMethodType: pm.sourceType,
              description: parsed.data.description || `Subscription — ${frequency}`,
            });
          }
          throw e;
        }
        chargedCents = first.data.amount;
        firstTxnId = first.data.id;
        await recordProcessorCharge({
          clinicId,
          customerId: customer.id,
          paymentMethodId: pm.id,
          fortisTransactionId: first.data.id,
          amountCents: first.data.amount,
          status: first.data.status,
          paymentMethodType: first.data.paymentMethod,
          description: parsed.data.description || null,
        });
      }

      const subscription = await createSubscriptionRecord({
        clinicId,
        customerId: customer.id,
        paymentMethodId: pm.id,
        amountCents: totalCents,
        frequency,
        firstChargeOn: firstCronCharge,
        description: parsed.data.description ?? null,
      });

      await logAudit({
        actorId: session.user.id,
        actorRole: session.user.originalRole,
        clinicId,
        action: "subscription.create.saved_card",
        targetType: "Subscription",
        targetId: subscription.id,
        metadata: {
          baseCents: cents,
          totalCents,
          frequency,
          paymentMethodId: pm.id,
          trial: isTrial,
          startOn: startDay,
          firstChargeDeferred: !chargeFirstNow,
        },
      });

      // The welcome text (a new patient) or a receipt for the first cycle,
      // after the response (never waits on texting, never throws).
      const paid = { customerId: customer.id, fortisTransactionId: firstTxnId, amountCents: chargedCents };
      await afterResponse("new subscription texts", () => paymentTexts({ ...paid, clinicId, source: "subscription" }));

      return NextResponse.json(
        { data: { id: subscription.id } },
        { status: 201 },
      );
    } catch (e) {
      const status = e instanceof PaymentError ? e.status : 500;
      const msg = e instanceof Error ? e.message : "Subscription failed.";
      if (e instanceof PaymentError && e.kind === "unknown") {
        await logAudit({
          actorId: session.user.id,
          actorRole: session.user.originalRole,
          clinicId,
          action: "subscription.create.unconfirmed",
          targetType: "Customer",
          targetId: customer.id,
          metadata: { totalCents, reference: e.reference ?? null },
        });
        return NextResponse.json(
          { error: `The first payment couldn't be confirmed, so the subscription wasn't created. ${UNCONFIRMED_MESSAGE}` },
          { status: 502 },
        );
      }
      if (chargedCents > 0) {
        return NextResponse.json(
          {
            error: `The first payment of ${formatMoneyCents(chargedCents)} was charged, but the subscription wasn't created (${msg}). Don't retry — that charges the card again. Start it with a future start date instead.`,
          },
          { status },
        );
      }
      return NextResponse.json({ error: msg }, { status });
    }
  }

  // ─── MODE B: a one-time link to RevOS's pay page ─────────────────────────
  const { feeCents, totalCents } = calcFee(cents);
  const { day: startDay, isFuture: startInFuture } = normalizeStartOn(parsed.data.startOn);
  const isTrial = !!parsed.data.trial;
  const token = randomBytes(24).toString("hex");
  const url = `${appUrl}/pay/${token}`;

  const checkoutSession = await prisma.checkoutSession.create({
    data: {
      clinicId,
      customerId: customer.id,
      token,
      url,
      // Base amount: the pay page adds the processing fee.
      amountCents: cents,
      description: parsed.data.description ?? `Subscription — ${parsed.data.frequency}`,
      mode: "subscription",
      status: "open",
      metadataJson: JSON.stringify({
        clinicId,
        customerId: customer.id,
        frequency: parsed.data.frequency,
        baseCents: cents,
        feeCents,
        trial: isTrial,
        // A later first charge: nothing is charged on the page.
        ...(startInFuture ? { firstChargeOn: startDay } : {}),
        singleUse: true,
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      }),
    },
  });

  await logAudit({
    actorId: session.user.id,
    actorRole: session.user.originalRole,
    clinicId,
    action: "subscription.create",
    targetType: "CheckoutSession",
    targetId: checkoutSession.id,
    metadata: {
      baseCents: cents,
      totalCents,
      frequency: parsed.data.frequency,
      trial: isTrial,
      startOn: startDay,
    },
  });

  return NextResponse.json({ url, id: checkoutSession.id });
}
