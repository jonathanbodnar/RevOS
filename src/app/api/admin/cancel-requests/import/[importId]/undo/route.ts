import { NextResponse } from "next/server";
import { requireSuperAdminApi } from "@/lib/api-guard";
import { requireStringParams } from "@/lib/route-params";
import { undoCancelledImport } from "@/lib/churn/cancelled-import";

export const dynamic = "force-dynamic";

/** Undo a Cancelled-tab import: removes the requests it created that nobody changed since. */
export async function POST(_req: Request, ctx: { params: Promise<{ importId: string }> }) {
  const guard = await requireSuperAdminApi();
  if ("error" in guard) return guard.error;
  const params = await requireStringParams(ctx.params, ["importId"] as const);
  if (!params.ok) return params.response;
  const { session } = guard;
  const res = await undoCancelledImport(params.value.importId, { id: session.user.id, role: session.user.originalRole }, new Date());
  if (!res.ok) return NextResponse.json({ error: res.error }, { status: res.status });
  return NextResponse.json(res);
}
