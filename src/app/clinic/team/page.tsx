import { requireClinicAdminContext } from "@/lib/session";
import { prisma } from "@/lib/prisma";
import { TeamClient } from "./team-client";
import { formatDate } from "@/lib/format";
import { logPageView } from "@/lib/page-view";
import { staffAtClinicWhere } from "@/lib/clinic-membership";

export default async function TeamPage() {
  const { clinicId, session } = await requireClinicAdminContext();

  // Clinic admins here: those whose home is this clinic, and those who also
  // work here from another clinic (RevOS manages their login).
  const members = await prisma.user.findMany({
    where: staffAtClinicWhere(clinicId, "CLINIC_ADMIN"),
    orderBy: { createdAt: "asc" },
    select: {
      id: true,
      name: true,
      email: true,
      isActive: true,
      createdAt: true,
      clinicId: true,
      clinic: { select: { name: true } },
      _count: { select: { clinicMemberships: true } },
    },
  });

  const rows = members.map(({ clinicId: homeClinicId, clinic, _count, ...m }) => ({
    ...m,
    createdAt: formatDate(m.createdAt),
    // A login shared with other clinics is changed only by RevOS: a password
    // reset or removal here would reach those clinics too.
    elsewhere:
      homeClinicId !== clinicId
        ? `Signs in from ${clinic?.name ?? "another clinic"}`
        : _count.clinicMemberships > 0
          ? "Also works at other clinics"
          : null,
  }));
  await logPageView(
    session,
    "ui.clinic_team.view",
    { targetType: "Clinic", targetId: clinicId, clinicId },
    { members: rows.length, sharedLogins: rows.filter((r) => r.elsewhere).length },
  );

  return <TeamClient members={rows} currentUserId={session.user.id} />;
}
