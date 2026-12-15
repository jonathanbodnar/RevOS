import { NextResponse } from "next/server";
import { z } from "zod";
import { logAudit } from "@/lib/audit";
import { parseMoneyInputToCents } from "@/lib/format";
import { isDay } from "@/lib/payouts/rules";
import { createInvoice } from "@/lib/payouts/invoices";
import { payoutErrorResponse, requireMoneyAdminApi } from "@/lib/payouts/guard";

export const dynamic = "force-dynamic";

const Body = z.object({
  clinicId: z.string().min(1).max(40),
  amount: z.string().min(1).max(20),
  issuedOn: z.string().refine(isDay, "Pick the invoice date."),
  dueOn: z.string().refine(isDay).optional(),
  kind: z.string().max(60).optional(),
  note: z.string().max(300).optional(),
});

/** A one-off invoice for what a clinic owes RevOS (payout runs make their own). */
export async function POST(req: Request) {
  const guard = await requireMoneyAdminApi();
  if ("error" in guard) return guard.error;
  const { session } = guard;
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Invalid input" }, { status: 400 });
  const cents = parseMoneyInputToCents(parsed.data.amount);
  if (cents === null || cents <= 0) return NextResponse.json({ error: "Enter a valid amount." }, { status: 400 });
  try {
    const inv = await createInvoice({ ...parsed.data, amountCents: cents, dueOn: parsed.data.dueOn ?? null, actorId: session.user.id });
    await logAudit({
      actorId: session.user.id,
      actorRole: session.user.originalRole,
      clinicId: inv.clinicId,
      action: "clinic_invoice.create",
      targetType: "ClinicInvoice",
      targetId: inv.id,
      metadata: { number: inv.number, amountCents: cents },
    });
    return NextResponse.json({ data: { id: inv.id, number: inv.number } }, { status: 201 });
  } catch (e) {
    return payoutErrorResponse(e, "create the invoice");
  }
}
