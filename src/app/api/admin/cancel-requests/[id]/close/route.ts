import { NextResponse } from "next/server";
import { requireSuperAdminApi } from "@/lib/api-guard";
import { requireStringParams } from "@/lib/route-params";
import { closeCancelRequest } from "@/lib/churn/requests";

export const dynamic = "force-dynamic";

/** The refund is handled: close the request. */
export async function POST(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const guard = await requireSuperAdminApi();
  if ("error" in guard) return guard.error;
  const params = await requireStringParams(ctx.params, ["id"] as const);
  if (!params.ok) return params.response;
  const { session } = guard;
  const res = await closeCancelRequest(params.value.id, { id: session.user.id, role: session.user.originalRole }, new Date());
  if (!res.ok) return NextResponse.json({ error: res.error }, { status: res.status });
  return NextResponse.json({ ok: true });
}
