import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireClinicApi } from "@/lib/api-guard";
import { customerScopeWhere } from "@/lib/roles";
import { payments, PaymentError } from "@/lib/payments";

export const dynamic = "force-dynamic";

/**
 * Mint a Fortis `clientToken` the admin's browser can use to mount the Fortis
 * Elements iframe: a tokenization intention, so the card is saved with NO
 * charge (not even a $0.01 verification).
 */
export async function POST(
  _req: Request,
  ctx: { params: Promise<{ id: string }> },
) {
  // The front desk too: adding and running cards is their job (src/lib/roles.ts).
  const guard = await requireClinicApi({ allowFrontDesk: true });
  if ("error" in guard) return guard.error;
  const { session, clinicId } = guard;
  const { id } = await ctx.params;

  const customer = await prisma.customer.findFirst({
    where: { id, ...customerScopeWhere(session.user, clinicId) },
  });
  if (!customer) {
    return NextResponse.json({ error: "Customer not found" }, { status: 404 });
  }

  try {
    const clientToken = await payments.cardFormToken();
    return NextResponse.json({ clientToken, intentionType: "tokenization" });
  } catch (e) {
    const status = e instanceof PaymentError ? e.status : 500;
    const msg = e instanceof Error ? e.message : "Could not start the card form.";
    console.error("[intention/clinic-customer] Fortis refused the card form", msg);
    return NextResponse.json({ error: msg }, { status });
  }
}
