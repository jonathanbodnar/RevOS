import { NextResponse } from "next/server";
import { z } from "zod";
import { requireSuperAdminApi } from "@/lib/api-guard";
import { requireStringParams } from "@/lib/route-params";
import { decideFee } from "@/lib/flows/noshow";

export const dynamic = "force-dynamic";

const Body = z.object({ action: z.enum(["approve", "waive", "check"]) });

/**
 * Approve (charge the card on file, once), waive, or check in Fortis (an
 * unconfirmed or stuck try) a no-show / late-cancel fee. Super admins only;
 * the fee itself guards against charging twice.
 */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const guard = await requireSuperAdminApi();
  if ("error" in guard) return guard.error;
  const params = await requireStringParams(ctx.params, ["id"] as const);
  if (!params.ok) return params.response;
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Invalid input" }, { status: 400 });
  const res = await decideFee({
    feeId: params.value.id,
    action: parsed.data.action,
    userId: guard.session.user.id,
    role: guard.session.user.originalRole,
  });
  if (!res.ok) return NextResponse.json({ error: res.error }, { status: res.status });
  return NextResponse.json({ data: { status: res.status, message: res.message } });
}
