import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { getSession } from "@/lib/session";
import { hashPassword } from "@/lib/auth";
import { logAudit } from "@/lib/audit";
import { resolveOrCreateImplementorByName } from "@/lib/implementor";
import { isClinicStaffRole } from "@/lib/roles";

export const dynamic = "force-dynamic";

async function guard() {
  const session = await getSession();
  if (session?.user?.originalRole !== "SUPER_ADMIN") return null;
  return session;
}

export async function GET() {
  const session = await guard();
  if (!session) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  const users = await prisma.user.findMany({
    orderBy: [{ isActive: "desc" }, { createdAt: "desc" }],
    select: {
      id: true,
      name: true,
      email: true,
      role: true,
      isActive: true,
      clinicId: true,
      clinic: { select: { name: true } },
      // Other clinics a clinic admin or provider also works at.
      clinicMemberships: { select: { clinicId: true, role: true } },
      _count: { select: { providerAssignments: true } },
      callCenterAccess: { select: { clinicId: true } },
      flashAccess: { select: { clinicId: true } },
      implementorId: true,
    },
  });
  return NextResponse.json({ data: users });
}

const PostBody = z.object({
  name: z.string().trim().min(1).max(120),
  email: z.string().trim().email().max(200),
  password: z.string().min(8).max(200),
  role: z.enum(["CLINIC_ADMIN", "PROVIDER", "FRONT_DESK", "BILLING_DEPT", "CALL_AGENT", "IMPLEMENTOR"]),
  clinicId: z.string().optional().nullable(),
  // CALL_AGENT: the clinics they work in the call center. IMPLEMENTOR: the
  // clinics they file daily flash reports for.
  clinicIds: z.array(z.string().min(1).max(40)).max(200).optional(),
  // IMPLEMENTOR only: their Implementor (commission) record. Left out = the
  // implementor with the user's name, created if there isn't one.
  implementorId: z.string().min(1).max(40).optional().nullable(),
  // CALL_AGENT only: also sees the Team report and sets the goals.
  isCallDirector: z.boolean().optional(),
});

export async function POST(req: Request) {
  const session = await guard();
  if (!session) return NextResponse.json({ error: "Forbidden" }, { status: 403 });

  const parsed = PostBody.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid input" }, { status: 400 });
  }
  const { name, email, password, role, clinicId } = parsed.data;
  const hasClinicList = role === "CALL_AGENT" || role === "IMPLEMENTOR";
  const agentClinicIds = hasClinicList ? Array.from(new Set(parsed.data.clinicIds ?? [])) : [];
  if (hasClinicList) {
    if (!agentClinicIds.length) {
      return NextResponse.json(
        { error: role === "CALL_AGENT" ? "Pick at least one clinic for this call center user." : "Pick at least one clinic for this implementor." },
        { status: 400 },
      );
    }
    const found = await prisma.clinic.count({ where: { id: { in: agentClinicIds } } });
    if (found !== agentClinicIds.length) {
      return NextResponse.json({ error: "Clinic not found" }, { status: 404 });
    }
  }

  // Clinic-scoped roles (clinic admin, provider, front desk) need a clinic;
  // billing is cross-clinic.
  const needsClinic = isClinicStaffRole(role);
  if (needsClinic && !clinicId) {
    return NextResponse.json(
      { error: "Select a clinic for this role." },
      { status: 400 },
    );
  }
  if (needsClinic) {
    const clinic = await prisma.clinic.findUnique({ where: { id: clinicId! } });
    if (!clinic) {
      return NextResponse.json({ error: "Clinic not found" }, { status: 404 });
    }
  }

  let implementorId: string | null = null;
  if (role === "IMPLEMENTOR" && parsed.data.implementorId) {
    const imp = await prisma.implementor.findUnique({ where: { id: parsed.data.implementorId }, select: { id: true } });
    if (!imp) return NextResponse.json({ error: "Implementor not found" }, { status: 404 });
    implementorId = imp.id;
  }

  const existing = await prisma.user.findUnique({
    where: { email: email.toLowerCase() },
  });
  if (existing) {
    return NextResponse.json(
      { error: "A user with that email already exists." },
      { status: 409 },
    );
  }

  if (role === "IMPLEMENTOR" && !implementorId) {
    implementorId = await resolveOrCreateImplementorByName(name);
  }

  const user = await prisma.user.create({
    data: {
      name,
      email: email.toLowerCase(),
      passwordHash: await hashPassword(password),
      role,
      clinicId: needsClinic ? clinicId! : null,
      isCallDirector: role === "CALL_AGENT" && parsed.data.isCallDirector === true,
      implementorId,
      ...(role === "CALL_AGENT" && agentClinicIds.length
        ? { callCenterAccess: { create: agentClinicIds.map((id) => ({ clinicId: id })) } }
        : {}),
      ...(role === "IMPLEMENTOR" && agentClinicIds.length
        ? { flashAccess: { create: agentClinicIds.map((id) => ({ clinicId: id })) } }
        : {}),
    },
    select: { id: true, email: true, role: true, isCallDirector: true, implementorId: true },
  });

  await logAudit({
    actorId: session.user.id,
    actorRole: session.user.originalRole,
    clinicId: needsClinic ? clinicId! : null,
    action: "user.create",
    targetType: "User",
    targetId: user.id,
    metadata: {
      role,
      email: user.email,
      ...(role === "CALL_AGENT" ? { clinicIds: agentClinicIds, isCallDirector: user.isCallDirector } : {}),
      ...(role === "IMPLEMENTOR" ? { clinicIds: agentClinicIds, implementorId: user.implementorId } : {}),
    },
  });

  return NextResponse.json({ data: user }, { status: 201 });
}
