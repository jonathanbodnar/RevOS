import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { requireClinicApi } from "@/lib/api-guard";
import { customerScopeWhere } from "@/lib/roles";
import { randomBytes } from "crypto";
import { logAudit } from "@/lib/audit";
import { parseMoneyInputToCents } from "@/lib/format";

const Body = z.object({
  amount: z.string().min(1),
  description: z.string().optional(),
});

export async function POST(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
) {
  const guard = await requireClinicApi();
  if ("error" in guard) return guard.error;
  const { session, clinicId } = guard;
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
    where: { id, ...customerScopeWhere(session.user, clinicId) },
    include: { clinic: true },
  });
  if (!customer) {
    return NextResponse.json({ error: "Customer not found" }, { status: 404 });
  }

  // An invoice is a one-time link to RevOS's own pay page for this patient:
  // the exact amount (no processing fee added), paid once, open for 24 hours.
  const appUrl = process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000";
  const token = randomBytes(24).toString("hex");
  const url = `${appUrl}/pay/${token}`;
  const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

  const session_ = await prisma.checkoutSession.create({
    data: {
      clinicId,
      customerId: customer.id,
      token,
      url,
      amountCents: cents,
      description: parsed.data.description || null,
      mode: "payment",
      status: "open",
      metadataJson: JSON.stringify({ clinicId, customerId: customer.id, invoice: true, expiresAt }),
    },
  });

  await logAudit({
    actorId: session.user.id,
    actorRole: session.user.originalRole,
    clinicId,
    action: "invoice.create",
    targetType: "CheckoutSession",
    targetId: session_.id,
    metadata: { amountCents: cents },
  });

  return NextResponse.json({ url, id: session_.id });
}
