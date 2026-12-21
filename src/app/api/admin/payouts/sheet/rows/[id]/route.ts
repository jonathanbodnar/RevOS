import { NextResponse } from "next/server";
import { z } from "zod";
import { requireMoneyAdminApi, payoutErrorResponse } from "@/lib/payouts/guard";
import { deleteRow, updateRow } from "@/lib/payouts/sheet-server";

export const dynamic = "force-dynamic";

const Body = z.strictObject({
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  description: z.string().min(1).max(200).optional(),
  amountCents: z.number().int().optional(),
});

/** Change a row Lisa added (until a settled run paid it). */
export async function PATCH(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const g = await requireMoneyAdminApi();
  if ("error" in g) return g.error;
  const { id } = await ctx.params;
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Invalid input" }, { status: 400 });
  try {
    await updateRow(id, parsed.data, { id: g.session.user.id, role: g.session.user.originalRole });
    return NextResponse.json({ ok: true });
  } catch (e) {
    return payoutErrorResponse(e, "change the row");
  }
}

/** Remove a row Lisa added (until a settled run paid it). */
export async function DELETE(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const g = await requireMoneyAdminApi();
  if ("error" in g) return g.error;
  const { id } = await ctx.params;
  try {
    await deleteRow(id, { id: g.session.user.id, role: g.session.user.originalRole });
    return NextResponse.json({ ok: true });
  } catch (e) {
    return payoutErrorResponse(e, "remove the row");
  }
}
