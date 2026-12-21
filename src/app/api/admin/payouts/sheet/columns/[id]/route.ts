import { NextResponse } from "next/server";
import { z } from "zod";
import { requireMoneyAdminApi, payoutErrorResponse } from "@/lib/payouts/guard";
import { archiveColumn, updateColumn } from "@/lib/payouts/sheet-server";

export const dynamic = "force-dynamic";

const Body = z.strictObject({
  label: z.string().min(1).max(60).optional(),
  options: z.array(z.string().max(40)).max(30).optional(),
  inReports: z.boolean().optional(),
  position: z.number().int().min(0).max(10_000).optional(),
});

/** Rename a column, change its choices, whether Reports shows it, or its place. */
export async function PATCH(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const g = await requireMoneyAdminApi();
  if ("error" in g) return g.error;
  const { id } = await ctx.params;
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Invalid input" }, { status: 400 });
  try {
    return NextResponse.json({ data: await updateColumn(id, parsed.data, { id: g.session.user.id, role: g.session.user.originalRole }) });
  } catch (e) {
    return payoutErrorResponse(e, "change the column");
  }
}

/** Remove a column (hidden; what a settled run paid stays paid). */
export async function DELETE(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const g = await requireMoneyAdminApi();
  if ("error" in g) return g.error;
  const { id } = await ctx.params;
  try {
    await archiveColumn(id, { id: g.session.user.id, role: g.session.user.originalRole });
    return NextResponse.json({ ok: true });
  } catch (e) {
    return payoutErrorResponse(e, "remove the column");
  }
}
