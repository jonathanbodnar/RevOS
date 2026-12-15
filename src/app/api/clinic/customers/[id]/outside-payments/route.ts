import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { requireSuperAdminClinicApi } from "@/lib/api-guard";
import { logAudit } from "@/lib/audit";
import { parseMoneyInputToCents } from "@/lib/format";
import { requireStringParams } from "@/lib/route-params";
import { OUTSIDE_METHODS } from "@/lib/payouts/rules";

/**
 * Log a sale the patient paid at the clinic (cash, Cherry, PatientNow or
 * other). RevOS never touches the money; the clinic owes RevOS its share plus
 * the sale's implementor fee, which payout runs and the balance take back.
 * Care Credit has its own form (care-credits).
 */
const Body = z.object({
  method: z.enum(OUTSIDE_METHODS),
  amount: z.string().min(1).max(20),
  collectedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Invalid date"),
  /** Who sold it; defaults to the patient's implementor. "" = nobody. */
  implementorId: z.string().max(40).optional(),
  note: z.string().max(500).optional(),
});

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const guard = await requireSuperAdminClinicApi();
  if ("error" in guard) return guard.error;
  const { session, clinicId } = guard;
  const params = await requireStringParams(ctx.params, ["id"] as const);
  if (!params.ok) return params.response;
  const parsed = Body.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message || "Invalid input" }, { status: 400 });
  }
  const cents = parseMoneyInputToCents(parsed.data.amount);
  if (cents === null || cents < 1) return NextResponse.json({ error: "Enter a valid amount." }, { status: 400 });

  const customer = await prisma.customer.findFirst({ where: { id: params.value.id, clinicId }, select: { id: true, implementorId: true } });
  if (!customer) return NextResponse.json({ error: "Customer not found" }, { status: 404 });
  let implementorId = parsed.data.implementorId === undefined ? customer.implementorId : parsed.data.implementorId || null;
  if (implementorId) {
    const imp = await prisma.implementor.findUnique({ where: { id: implementorId }, select: { id: true } });
    if (!imp) implementorId = null;
  }

  const op = await prisma.outsidePayment.create({
    data: {
      clinicId,
      customerId: customer.id,
      implementorId,
      method: parsed.data.method,
      amountCents: cents,
      collectedOn: new Date(`${parsed.data.collectedOn}T12:00:00Z`),
      note: parsed.data.note?.trim() || null,
      createdById: session.user.id,
    },
  });
  await logAudit({
    actorId: session.user.id,
    actorRole: session.user.originalRole,
    clinicId,
    action: "outside_payment.create",
    targetType: "OutsidePayment",
    targetId: op.id,
    metadata: { customerId: customer.id, amountCents: cents, method: op.method, implementorId },
  });
  return NextResponse.json({ data: { id: op.id } }, { status: 201 });
}
