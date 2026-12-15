import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import { parseMoneyInputToCents } from "@/lib/format";
import { requireStringParams } from "@/lib/route-params";
import { isDay } from "@/lib/payouts/rules";
import { recordInvoicePayment, voidInvoice } from "@/lib/payouts/invoices";
import { payoutErrorResponse, requireMoneyAdminApi } from "@/lib/payouts/guard";

export const dynamic = "force-dynamic";

const Body = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("payment"),
    amount: z.string().min(1).max(20),
    paidOn: z.string().refine(isDay, "Pick the date it was paid."),
    note: z.string().max(300).optional(),
  }),
  z.object({ action: z.literal("void") }),
]);

/** Record a payment the clinic made on an invoice, or void an unpaid one. */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const guard = await requireMoneyAdminApi();
  if ("error" in guard) return guard.error;
  const { session } = guard;
  const params = await requireStringParams(ctx.params, ["id"] as const);
  if (!params.ok) return params.response;
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Invalid input" }, { status: 400 });
  const inv = await prisma.clinicInvoice.findUnique({ where: { id: params.value.id }, select: { id: true, clinicId: true, number: true } });
  if (!inv) return NextResponse.json({ error: "Invoice not found." }, { status: 404 });
  const body = parsed.data;
  try {
    if (body.action === "payment") {
      const cents = parseMoneyInputToCents(body.amount);
      if (cents === null || cents <= 0) return NextResponse.json({ error: "Enter a valid amount." }, { status: 400 });
      const r = await recordInvoicePayment({ invoiceId: inv.id, amountCents: cents, paidOn: body.paidOn, note: body.note ?? null, actorId: session.user.id });
      await logAudit({
        actorId: session.user.id,
        actorRole: session.user.originalRole,
        clinicId: inv.clinicId,
        action: "clinic_invoice.payment",
        targetType: "ClinicInvoice",
        targetId: inv.id,
        metadata: { number: inv.number, amountCents: cents, status: r.invoice.status, paymentId: r.paymentId },
      });
      return NextResponse.json({ data: { status: r.invoice.status, paidCents: r.invoice.paidCents } });
    }
    await voidInvoice(inv.id);
    await logAudit({
      actorId: session.user.id,
      actorRole: session.user.originalRole,
      clinicId: inv.clinicId,
      action: "clinic_invoice.void",
      targetType: "ClinicInvoice",
      targetId: inv.id,
      metadata: { number: inv.number },
    });
    return NextResponse.json({ data: { status: "void" } });
  } catch (e) {
    return payoutErrorResponse(e, body.action === "payment" ? "record the payment" : "void the invoice");
  }
}
