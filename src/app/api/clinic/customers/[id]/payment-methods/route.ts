import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { upsertVaultedCard } from "@/lib/payment-method-dedupe";
import { requireClinicApi } from "@/lib/api-guard";
import { customerScopeWhere, isFrontDeskRole } from "@/lib/roles";
import { payments, PaymentError } from "@/lib/payments";
import { logAudit } from "@/lib/audit";

const Body = z
  .object({
    // The Fortis account vault id from a tokenization intention.
    tokenizeId: z.string().min(1).max(64),
    paymentMethod: z.enum(["cc", "ach"]).optional(),
    nameHolder: z.string().optional(),
    setDefault: z.boolean().optional(),
    lastFour: z.string().optional(),
    expMonth: z.string().optional(),
    expYear: z.string().optional(),
  });

export async function POST(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
) {
  // The front desk too: adding and running cards is their job (src/lib/roles.ts).
  const guard = await requireClinicApi({ allowFrontDesk: true });
  if ("error" in guard) return guard.error;
  const { session, clinicId } = guard;
  const { id } = await ctx.params;

  const parsed = Body.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid input" }, { status: 400 });
  }

  const customer = await prisma.customer.findFirst({
    where: { id, ...customerScopeWhere(session.user, clinicId) },
  });
  if (!customer) {
    return NextResponse.json({ error: "Customer not found" }, { status: 404 });
  }

  try {
    const pmCount = await prisma.paymentMethod.count({
      where: { customerId: customer.id, isActive: true },
    });
    // The first card on file becomes the default. Choosing the default is
    // not the front desk's (it's the card a no-show fee charges, and "Set
    // default" is refused to them), so their `setDefault` is ignored.
    const asked = isFrontDeskRole(session.user.originalRole) ? undefined : parsed.data.setDefault;
    const setDefault = asked ?? pmCount === 0;

    // Read the card back from Fortis: the vault must exist in our location,
    // and its last four / expiry come from Fortis, not the browser.
    const vault = await payments.vaultedCard(parsed.data.tokenizeId);

    // Re-adding a card already on file (commonly to renew an expiry) updates
    // that row instead of leaving two identical cards in the wallet.
    const upserted = await upsertVaultedCard({
      customerId: customer.id,
      setDefault,
      card: {
        fortisAccountVaultId: vault.accountVaultId,
        sourceType: vault.sourceType,
        lastDigits: vault.lastDigits,
        nameHolder: vault.nameHolder ?? parsed.data.nameHolder ?? null,
        expMonth: vault.expMonth,
        expYear: vault.expYear,
      },
    });
    const pm = await prisma.paymentMethod.findUniqueOrThrow({
      where: { id: upserted.id },
    });

    await logAudit({
      actorId: session.user.id,
      actorRole: session.user.originalRole,
      clinicId,
      action: "payment_method.create",
      targetType: "PaymentMethod",
      targetId: pm.id,
    });

    return NextResponse.json({ data: { id: pm.id } }, { status: 201 });
  } catch (e) {
    const status = e instanceof PaymentError ? e.status : 500;
    const msg = e instanceof Error ? e.message : "Failed to save card.";
    return NextResponse.json({ error: msg }, { status });
  }
}
