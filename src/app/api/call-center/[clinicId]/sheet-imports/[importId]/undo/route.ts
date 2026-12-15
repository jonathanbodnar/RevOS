import { NextResponse } from "next/server";
import { bad, clinicRoute } from "@/lib/call-center/route-helpers";
import { undoSheetImport } from "@/lib/schedule/sheet-import-server";

export const dynamic = "force-dynamic";

/** Undo one import for this clinic: remove exactly what it added (super admins). */
export async function POST(_req: Request, ctx: { params: Promise<{ clinicId: string; importId: string }> }) {
  const r = await clinicRoute(ctx.params, ["importId"] as const);
  if ("error" in r) return r.error;
  if (r.session.user.originalRole !== "SUPER_ADMIN") return bad("Only super admins can undo imports.", 403);
  const res = await undoSheetImport(r.params.importId, { clinicId: r.clinicId }, { id: r.session.user.id, role: r.session.user.originalRole });
  if (!res.ok) return bad(res.error, res.status);
  return NextResponse.json({ data: { removed: res.removed } });
}
