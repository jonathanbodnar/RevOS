import { NextResponse } from "next/server";
import { requireStringParams } from "@/lib/route-params";
import { requireScheduleAdminApi } from "@/lib/schedule/access";
import { undoSheetImport } from "@/lib/schedule/sheet-import-server";

export const dynamic = "force-dynamic";

/** Undo a team schedule import: remove exactly the lines it added (super admins). */
export async function POST(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const r = await requireScheduleAdminApi();
  if ("error" in r) return r.error;
  const p = await requireStringParams(ctx.params, ["id"] as const);
  if (!p.ok) return p.response;
  const res = await undoSheetImport(p.value.id, { clinicId: null }, { id: r.session.user.id, role: r.session.user.originalRole });
  if (!res.ok) return NextResponse.json({ error: res.error }, { status: res.status });
  return NextResponse.json({ data: { removed: res.removed } });
}
