import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { requireClinicAdminApi } from "@/lib/api-guard";
import { roleAtClinic, staffAtClinicWhere } from "@/lib/clinic-membership";
import { hashPassword } from "@/lib/auth";
import { logAudit } from "@/lib/audit";
import { TEAM_ROLES } from "@/lib/roles";

const Body = z.object({
  name: z.string().min(1).max(120),
  email: z.string().email(),
  password: z.string().min(8).max(128),
  // Clinic admin (everything at the clinic) or front desk (cards and
  // one-time charges only). Left out: clinic admin, as before.
  role: z.enum(TEAM_ROLES).default("CLINIC_ADMIN"),
});

// Providers and the front desk never manage the team (requireClinicAdminApi),
// at any clinic. The team is the clinic admins and the front desk here.
export async function GET() {
  const guard = await requireClinicAdminApi();
  if ("error" in guard) return guard.error;
  const { clinicId } = guard;

  const members = await prisma.user.findMany({
    where: staffAtClinicWhere(clinicId, TEAM_ROLES),
    orderBy: { createdAt: "asc" },
    select: {
      id: true,
      name: true,
      email: true,
      isActive: true,
      createdAt: true,
      role: true,
      clinicId: true,
      clinicMemberships: { select: { clinicId: true, role: true } },
    },
  });

  return NextResponse.json({
    members: members.map(({ role, clinicId: home, clinicMemberships, ...m }) => ({
      ...m,
      role: roleAtClinic({ role, clinicId: home, clinicMemberships }, clinicId),
    })),
  });
}

export async function POST(req: Request) {
  const guard = await requireClinicAdminApi();
  if ("error" in guard) return guard.error;
  const { session, clinicId } = guard;

  const parsed = Body.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid input", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const existing = await prisma.user.findUnique({
    where: { email: parsed.data.email.toLowerCase() },
  });
  if (existing) {
    return NextResponse.json(
      { error: "A user with that email already exists." },
      { status: 400 },
    );
  }

  const passwordHash = await hashPassword(parsed.data.password);
  const member = await prisma.user.create({
    data: {
      email: parsed.data.email.toLowerCase(),
      passwordHash,
      name: parsed.data.name,
      role: parsed.data.role,
      clinicId,
    },
    select: {
      id: true,
      name: true,
      email: true,
      isActive: true,
      createdAt: true,
      role: true,
    },
  });

  await logAudit({
    actorId: session.user.id,
    actorRole: session.user.originalRole,
    clinicId,
    action: "team.member.add",
    targetType: "User",
    targetId: member.id,
    metadata: { email: member.email, name: member.name, role: member.role },
  });

  return NextResponse.json({ member }, { status: 201 });
}
