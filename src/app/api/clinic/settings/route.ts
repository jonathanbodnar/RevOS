import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { requireClinicAdminApi } from "@/lib/api-guard";
import { logAudit } from "@/lib/audit";

const UpdateBody = z.object({
  name: z.string().min(1).max(100),
});

export async function PATCH(req: Request) {
  // Clinic admins only (and super admins in the clinic): providers, the
  // front desk and every other role get 403.
  const guard = await requireClinicAdminApi();
  if ("error" in guard) return guard.error;
  const { session, clinicId } = guard;

  const parsed = UpdateBody.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid input" }, { status: 400 });
  }

  const clinic = await prisma.clinic.update({
    where: { id: clinicId },
    data: { name: parsed.data.name },
    select: { id: true, name: true, logoUrl: true },
  });

  await logAudit({
    actorId: session.user.id,
    actorRole: session.user.originalRole,
    clinicId,
    action: "clinic.settings.update",
    targetType: "Clinic",
    targetId: clinicId,
    metadata: { name: parsed.data.name },
  });

  return NextResponse.json(clinic);
}
