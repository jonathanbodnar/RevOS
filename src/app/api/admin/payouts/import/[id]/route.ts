import { NextResponse } from "next/server";
import { logAudit } from "@/lib/audit";
import { requireSuperAdminApi } from "@/lib/api-guard";
import { requireStringParams } from "@/lib/route-params";
import { payoutErrorResponse } from "@/lib/payouts/guard";
import { undoImport } from "@/lib/payouts/workbook-server";

export const dynamic = "force-dynamic";

/** Undo a workbook import: removes what it created and puts back what it changed. */
export async function DELETE(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const guard = await requireSuperAdminApi();
  if ("error" in guard) return guard.error;
  const { session } = guard;
  const params = await requireStringParams(ctx.params, ["id"] as const);
  if (!params.ok) return params.response;
  try {
    const r = await undoImport(params.value.id, session.user.id);
    await logAudit({
      actorId: session.user.id,
      actorRole: session.user.originalRole,
      clinicId: r.clinicId,
      action: "payment_import.undo",
      targetType: "PaymentImport",
      targetId: params.value.id,
    });
    return NextResponse.json({ data: { ok: true } });
  } catch (e) {
    return payoutErrorResponse(e, "undo the import");
  }
}
