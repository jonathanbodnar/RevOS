import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireClinicAdminApi } from "@/lib/api-guard";
import { logAudit } from "@/lib/audit";
import { requireStringParams } from "@/lib/route-params";

/** Revoke one of the active clinic's API keys. It stops working at once. */
export async function DELETE(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const guard = await requireClinicAdminApi();
  if ("error" in guard) return guard.error;
  const { session, clinicId } = guard;
  const params = await requireStringParams(ctx.params, ["id"] as const);
  if (!params.ok) return params.response;
  const done = await prisma.clinicApiKey.updateMany({
    where: { id: params.value.id, clinicId, revokedAt: null },
    data: { revokedAt: new Date(), revokedById: session.user.id },
  });
  if (done.count !== 1) return NextResponse.json({ error: "Key not found." }, { status: 404 });
  await logAudit({
    actorId: session.user.id,
    actorRole: session.user.originalRole,
    clinicId,
    action: "clinic_api_key.revoke",
    targetType: "ClinicApiKey",
    targetId: params.value.id,
  });
  return NextResponse.json({ data: { ok: true } });
}
