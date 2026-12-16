import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { getSession } from "@/lib/session";
import { requireStringParams } from "@/lib/route-params";
import { logAudit } from "@/lib/audit";
import {
  MEMBERSHIP_ROLES,
  isMembershipRole,
  type MembershipRole,
} from "@/lib/clinic-membership";

export const dynamic = "force-dynamic";

const Body = z.object({
  /** The home clinic and the role there (User.clinicId / User.role). */
  homeClinicId: z.string().min(1).max(40),
  homeRole: z.enum(MEMBERSHIP_ROLES),
  /**
   * Required when the home clinic changes: whether they keep working at the
   * old one (as a membership, with the role they had there).
   */
  keepOldHome: z.boolean().optional(),
  /** Every other clinic they work at, with their role there (replaces the list). */
  clinics: z
    .array(
      z.object({
        clinicId: z.string().min(1).max(40),
        role: z.enum(MEMBERSHIP_ROLES),
      }),
    )
    .max(200),
});

/**
 * Set a clinic admin's, provider's or front desk's clinics (super admin only): their home
 * clinic and role, and the other clinics they also work at with a role at
 * each ("Also works at" in Admin → Users). Takes effect on the person's next
 * request: the JWT callback re-checks their active clinic every time.
 */
export async function PUT(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const session = await getSession();
  if (session?.user?.originalRole !== "SUPER_ADMIN") {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  const params = await requireStringParams(ctx.params, ["id"] as const);
  if (!params.ok) return params.response;
  const parsed = Body.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) return NextResponse.json({ error: "Invalid input" }, { status: 400 });

  const user = await prisma.user.findUnique({
    where: { id: params.value.id },
    select: { id: true, role: true, clinicId: true },
  });
  if (!user) return NextResponse.json({ error: "User not found" }, { status: 404 });
  if (!isMembershipRole(user.role) || !user.clinicId) {
    return NextResponse.json(
      { error: "Only clinic admins, providers and the front desk can work at more than one clinic." },
      { status: 400 },
    );
  }

  const { homeClinicId, homeRole, keepOldHome } = parsed.data;
  const oldHome = user.clinicId;
  const homeMoved = homeClinicId !== oldHome;
  if (homeMoved && keepOldHome === undefined) {
    return NextResponse.json(
      { error: "Choose whether they keep working at their old clinic." },
      { status: 400 },
    );
  }

  // The clinics they'll work at besides home, with the role at each.
  const want = new Map<string, MembershipRole>();
  for (const c of parsed.data.clinics) {
    if (want.has(c.clinicId)) {
      return NextResponse.json({ error: "List each clinic once." }, { status: 400 });
    }
    want.set(c.clinicId, c.role);
  }
  if (homeMoved) {
    // The checkbox decides the old home, whatever the list says.
    if (keepOldHome) want.set(oldHome, want.get(oldHome) ?? user.role);
    else want.delete(oldHome);
  }
  // Home counts as a membership on its own; never store it twice.
  want.delete(homeClinicId);

  const ids = [homeClinicId, ...want.keys()];
  const found = await prisma.clinic.count({ where: { id: { in: ids } } });
  if (found !== ids.length) return NextResponse.json({ error: "Clinic not found" }, { status: 404 });

  const current = await prisma.clinicMembership.findMany({
    where: { userId: user.id },
    select: { clinicId: true, role: true },
  });
  const had = new Map(current.map((m) => [m.clinicId, m.role as string]));
  const added = [...want].filter(([clinicId]) => !had.has(clinicId));
  const removed = [...had].filter(([clinicId]) => !want.has(clinicId));
  const changed = [...want].filter(([clinicId, role]) => had.has(clinicId) && had.get(clinicId) !== role);
  const homeChanged = homeMoved || homeRole !== user.role;

  await prisma.$transaction([
    ...(homeChanged
      ? [prisma.user.update({ where: { id: user.id }, data: { clinicId: homeClinicId, role: homeRole } })]
      : []),
    ...(removed.length
      ? [
          prisma.clinicMembership.deleteMany({
            where: { userId: user.id, clinicId: { in: removed.map(([clinicId]) => clinicId) } },
          }),
        ]
      : []),
    ...added.map(([clinicId, role]) =>
      prisma.clinicMembership.create({
        data: { userId: user.id, clinicId, role, createdById: session.user.id },
      }),
    ),
    ...changed.map(([clinicId, role]) =>
      prisma.clinicMembership.update({
        where: { userId_clinicId: { userId: user.id, clinicId } },
        data: { role },
      }),
    ),
  ]);

  // One row per change, under the clinic it affects, so each clinic's audit
  // log shows who gained or lost access there.
  const actor = {
    actorId: session.user.id,
    actorRole: session.user.originalRole,
    targetType: "User",
    targetId: user.id,
  };
  if (homeMoved) {
    await logAudit({
      ...actor,
      clinicId: homeClinicId,
      action: "user.home_clinic.set",
      metadata: { from: oldHome, to: homeClinicId, fromRole: user.role, toRole: homeRole, keptOld: keepOldHome === true },
    });
  } else if (homeRole !== user.role) {
    await logAudit({
      ...actor,
      clinicId: homeClinicId,
      action: "clinic_membership.role_set",
      metadata: { from: user.role, to: homeRole, home: true },
    });
  }
  for (const [clinicId, role] of added) {
    await logAudit({ ...actor, clinicId, action: "clinic_membership.add", metadata: { role } });
  }
  for (const [clinicId, role] of removed) {
    // A membership that became the home clinic isn't lost access.
    if (clinicId === homeClinicId) continue;
    await logAudit({ ...actor, clinicId, action: "clinic_membership.remove", metadata: { role } });
  }
  for (const [clinicId, role] of changed) {
    await logAudit({
      ...actor,
      clinicId,
      action: "clinic_membership.role_set",
      metadata: { from: had.get(clinicId), to: role },
    });
  }

  return NextResponse.json({
    data: {
      homeClinicId,
      homeRole,
      clinics: [...want].map(([clinicId, role]) => ({ clinicId, role })),
    },
  });
}
