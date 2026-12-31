import { NextResponse } from "next/server";
import { BLOCKED_CARD_MESSAGE } from "@/lib/disputes/blocked";
import { logChargeRefused } from "@/lib/disputes/refused";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { upsertVaultedCard } from "@/lib/payment-method-dedupe";
import { payments, PaymentError } from "@/lib/payments";
import { logAudit } from "@/lib/audit";
import { requireStringParams } from "@/lib/route-params";
import { usMobile } from "@/lib/phone";
import { clientIp } from "@/lib/rate-limit";
import { ACCOUNT_DISCLOSURE, ACCOUNT_DISCLOSURE_VERSION } from "@/lib/sms-program";
import { accountOptInText, recordAccountConsent } from "@/lib/texting/consent";
import { afterCardSaved } from "@/lib/flows/billing-texts";
import { linkPlanIds } from "@/lib/flows/send";
import { afterResponse, safely } from "@/lib/flows/send";

const Body = z.object({
  // The Fortis account vault id from the tokenization intention.
  tokenizeId: z.string().min(1).max(64),
  paymentMethod: z.enum(["cc", "ach"]).optional(),
  nameHolder: z.string().optional(),
  lastFour: z.string().optional(),
  expMonth: z.string().optional(),
  expYear: z.string().optional(),
  // The optional "text me about my plan" box (ACCOUNT_DISCLOSURE, for the
  // number on file) and the version of its wording the page showed.
  accountTexts: z.boolean().optional(),
  accountDisclosureVersion: z.string().max(20).optional(),
});

export async function POST(
  req: Request,
  ctx: { params: Promise<{ token: string }> },
) {
  const params = await requireStringParams(ctx.params, ["token"] as const);
  if (!params.ok) return params.response;
  const { token } = params.value;
  const sess = await prisma.checkoutSession.findUnique({
    where: { token },
    include: { customer: true },
  });
  if (!sess || sess.mode !== "save_card" || sess.status !== "open") {
    return NextResponse.json({ error: "Link expired or invalid" }, { status: 404 });
  }
  const customer = sess.customer;
  if (!customer) {
    return NextResponse.json({ error: "Customer not found" }, { status: 404 });
  }

  const parsed = Body.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid input" }, { status: 400 });
  }

  try {
    // Cards added via the update-card link always become the new default —
    // the customer is explicitly replacing their billing card.
    const vault = await payments.vaultedCard(parsed.data.tokenizeId);

    // Re-saving a card the patient already has on file updates that row rather
    // than adding a second one for the same plastic (Fortis makes a new vault
    // every time, so nothing upstream catches this).
    const saved = await upsertVaultedCard({
      customerId: customer.id,
      setDefault: true,
      card: {
        fortisAccountVaultId: vault.accountVaultId,
        sourceType: vault.sourceType,
        lastDigits: vault.lastDigits,
        nameHolder: vault.nameHolder ?? parsed.data.nameHolder ?? null,
        expMonth: vault.expMonth,
        expYear: vault.expYear,
      },
    });
    // The same card as one the bank has a dispute on: kept blocked, and not put on any plan.
    const savedRow = await prisma.paymentMethod.findUnique({ where: { id: saved.id }, select: { blockedAt: true } });
    if (savedRow?.blockedAt) {
      await logChargeRefused({ where: "save_card", paymentMethodId: saved.id });
      return NextResponse.json({ error: BLOCKED_CARD_MESSAGE, code: "card_disputed" }, { status: 409 });
    }
    await prisma.checkoutSession.update({
      where: { id: sess.id },
      data: { status: "completed", completedAt: new Date() },
    });
    await logAudit({
      actorId: null,
      actorRole: "CUSTOMER",
      clinicId: sess.clinicId,
      action: "payment_method.create.self_service",
      targetType: "Customer",
      targetId: customer.id,
    });
    // A renewal being retried after a decline moves to this card (the next
    // retry uses it; nothing is charged now), and card requests stop.
    const linkFor = (() => {
      try {
        return linkPlanIds(JSON.parse(sess.metadataJson ?? "{}"));
      } catch {
        return [];
      }
    })();
    await afterCardSaved({ customerId: customer.id, paymentMethodId: saved.id, clinicId: sess.clinicId, paymentScheduleIds: linkFor });
    const textPhone = customer.phone ? usMobile(customer.phone) : null;
    if (parsed.data.accountTexts === true && textPhone && parsed.data.accountDisclosureVersion === ACCOUNT_DISCLOSURE_VERSION) {
      const consent = await safely("save-card text consent", () =>
        recordAccountConsent({
          phone: textPhone,
          source: "web:/pay/save-card",
          clinicId: sess.clinicId,
          customerId: customer.id,
          disclosure: ACCOUNT_DISCLOSURE,
          disclosureVersion: ACCOUNT_DISCLOSURE_VERSION,
          ip: clientIp(req),
          userAgent: req.headers.get("user-agent"),
        }),
      );
      // The opt-in confirmation goes after the response (never waits on texting).
      if (consent?.changed) {
        await afterResponse("save-card opt-in text", () => accountOptInText({ phone: textPhone, clinicId: sess.clinicId, customerId: customer.id }));
      }
    }
    return NextResponse.json({ ok: true });
  } catch (e) {
    const status = e instanceof PaymentError ? e.status : 500;
    const msg = e instanceof Error ? e.message : "Failed to save card";
    return NextResponse.json({ error: msg }, { status });
  }
}
