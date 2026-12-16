import { requireClinicAdminContext } from "@/lib/session";
import { prisma } from "@/lib/prisma";
import { TeamClient } from "./team-client";
import { formatDate } from "@/lib/format";
import { logPageView } from "@/lib/page-view";
import { roleAtClinic, staffAtClinicWhere } from "@/lib/clinic-membership";
import { TEAM_ROLES, isTeamRole } from "@/lib/roles";

export default async function TeamPage() {
  const { clinicId, session } = await requireClinicAdminContext();

  // The team: clinic admins and the front desk here, those whose home is this
  // clinic and those who also work here from another clinic (RevOS manages
  // their login).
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
      clinic: { select: { name: true } },
      clinicMemberships: { select: { clinicId: true, role: true } },
    },
  });

  const rows = members.map(({ clinicId: homeClinicId, clinic, clinicMemberships, role: homeRole, ...m }) => {
    const role = roleAtClinic({ role: homeRole, clinicId: homeClinicId, clinicMemberships }, clinicId);
    return {
      ...m,
      role: isTeamRole(role) ? role : "CLINIC_ADMIN",
      createdAt: formatDate(m.createdAt),
      // A login shared with other clinics is changed only by RevOS: a password
      // reset or removal here would reach those clinics too.
      elsewhere:
        homeClinicId !== clinicId
          ? `Signs in from ${clinic?.name ?? "another clinic"}`
          : clinicMemberships.length > 0
            ? "Also works at other clinics"
            : null,
    };
  });
  await logPageView(
    session,
    "ui.clinic_team.view",
    { targetType: "Clinic", targetId: clinicId, clinicId },
    {
      members: rows.length,
      sharedLogins: rows.filter((r) => r.elsewhere).length,
      admins: rows.filter((r) => r.role === "CLINIC_ADMIN").length,
      frontDesk: rows.filter((r) => r.role === "FRONT_DESK").length,
    },
  );

  return <TeamClient members={rows} currentUserId={session.user.id} />;
}
