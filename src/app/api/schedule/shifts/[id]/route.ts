import { NextResponse } from "next/server";
import { requireStringParams } from "@/lib/route-params";
import { requireScheduleAdminApi } from "@/lib/schedule/access";
import { deleteShift, ShiftInputSchema, updateShift } from "@/lib/schedule/team-server";

export const dynamic = "force-dynamic";

/** Change a line on the schedule (super admins). */
export async function PATCH(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const r = await requireScheduleAdminApi();
  if ("error" in r) return r.error;
  const p = await requireStringParams(ctx.params, ["id"] as const);
  if (!p.ok) return p.response;
  const parsed = ShiftInputSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Invalid input" }, { status: 400 });
  const res = await updateShift(p.value.id, parsed.data, { id: r.session.user.id, role: r.session.user.originalRole });
  if (!res.ok) return NextResponse.json({ error: res.error }, { status: res.status });
  return NextResponse.json({ data: { id: p.value.id } });
}

/** Remove a line (super admins). */
export async function DELETE(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const r = await requireScheduleAdminApi();
  if ("error" in r) return r.error;
  const p = await requireStringParams(ctx.params, ["id"] as const);
  if (!p.ok) return p.response;
  const ok = await deleteShift(p.value.id, { id: r.session.user.id, role: r.session.user.originalRole });
  if (!ok) return NextResponse.json({ error: "That line isn't on the schedule any more." }, { status: 404 });
  return NextResponse.json({ data: { ok: true } });
}
