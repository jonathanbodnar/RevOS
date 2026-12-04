import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { getSession } from "@/lib/session";
import { requireStringParams } from "@/lib/route-params";
import { logAudit } from "@/lib/audit";
import {
  assignDefaultProviderToAll,
  isUsableDefault,
  unassignedWhere,
} from "@/lib/default-provider";

export const dynamic = "force-dynamic";

/**
 * Set a clinic's default provider (super admin only), and optionally assign
 * every current patient to them in the same step. `providerId: null` clears
 * the default; existing assignments are never removed here.
 */
const Body = z.object({
  providerId: z.string().min(1).nullable(),
  assignExisting: z.boolean().optional(),
});

export async function PUT(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
) {
  const session = await getSession();
  if (session?.user?.originalRole !== "SUPER_ADMIN") {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const params = await requireStringParams(ctx.params, ["id"] as const);
  if (!params.ok) return params.response;
  const { id } = params.value;

  const parsed = Body.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid input" }, { status: 400 });
  }
  const { providerId, assignExisting } = parsed.data;

  const clinic = await prisma.clinic.findUnique({
    where: { id },
    select: { id: true, defaultProviderId: true },
  });
  if (!clinic) {
    return NextResponse.json({ error: "Clinic not found" }, { status: 404 });
  }

  if (providerId) {
    const provider = await prisma.user.findUnique({
      where: { id: providerId },
      select: {
        role: true,
        isActive: true,
        clinicId: true,
        clinicMemberships: { where: { clinicId: clinic.id }, select: { clinicId: true, role: true } },
      },
    });
    if (!provider || !isUsableDefault(provider, clinic.id)) {
      return NextResponse.json(
        { error: "Pick an active provider who belongs to this clinic." },
        { status: 400 },
      );
    }
  }

  if (providerId !== clinic.defaultProviderId) {
    await prisma.clinic.update({
      where: { id: clinic.id },
      data: { defaultProviderId: providerId },
    });
    await logAudit({
      actorId: session.user.id,
      actorRole: session.user.originalRole,
      clinicId: clinic.id,
      action: "clinic.default_provider.set",
      targetType: "Clinic",
      targetId: clinic.id,
      metadata: { providerId, previousProviderId: clinic.defaultProviderId },
    });
  }

  let assigned = 0;
  if (providerId && assignExisting) {
    assigned = await assignDefaultProviderToAll(clinic.id, providerId, session.user.id);
    await logAudit({
      actorId: session.user.id,
      actorRole: session.user.originalRole,
      clinicId: clinic.id,
      action: "clinic.default_provider.assign_all",
      targetType: "Clinic",
      targetId: clinic.id,
      metadata: { providerId, assigned },
    });
  }

  const remaining = providerId
    ? await prisma.customer.count({ where: unassignedWhere(clinic.id, providerId) })
    : 0;

  return NextResponse.json({ data: { providerId, assigned, remaining } });
}
