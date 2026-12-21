import { requireSuperAdmin } from "@/lib/session";
import { prisma } from "@/lib/prisma";
import { logPageView } from "@/lib/page-view";
import { UsersClient } from "./users-client";

export const dynamic = "force-dynamic";

const ROLE_LABEL: Record<string, string> = {
  SUPER_ADMIN: "Super admin",
  CLINIC_ADMIN: "Clinic admin",
  PROVIDER: "Provider",
  FRONT_DESK: "Front desk",
  BILLING_DEPT: "Billing dept",
  CALL_AGENT: "Call center",
  IMPLEMENTOR: "Implementor",
};

export default async function AdminUsersPage() {
  const session = await requireSuperAdmin();
  const [users, clinics, implementors] = await Promise.all([
    prisma.user.findMany({
      // A flash link's sign-in-less login isn't someone to manage here (Admin → Implementors).
      where: { NOT: { email: { endsWith: "@revosportal.invalid" } } },
      orderBy: [{ isActive: "desc" }, { createdAt: "desc" }],
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        isActive: true,
        clinicId: true,
        clinic: { select: { name: true } },
        clinicMemberships: {
          select: { clinicId: true, role: true, clinic: { select: { name: true } } },
        },
        _count: { select: { providerAssignments: true } },
        callCenterAccess: { select: { clinicId: true } },
        isCallDirector: true,
        flashAccess: { select: { clinicId: true } },
        implementorId: true,
      },
    }),
    prisma.clinic.findMany({
      where: { isActive: true },
      orderBy: { name: "asc" },
      select: { id: true, name: true },
    }),
    prisma.implementor.findMany({
      orderBy: [{ isActive: "desc" }, { name: "asc" }],
      select: { id: true, name: true, isActive: true },
    }),
  ]);
  await logPageView(session, "ui.admin_users.view", null, {
    users: users.length,
    multiClinic: users.filter((u) => u.clinicMemberships.length > 0).length,
    frontDesk: users.filter((u) => u.role === "FRONT_DESK" || u.clinicMemberships.some((m) => m.role === "FRONT_DESK")).length,
  });

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-semibold text-slate-900">Users</h2>
        <p className="text-sm text-slate-500 mt-0.5">
          Clinic admins, providers, the front desk, the billing department,
          the call center and implementors. Providers see only the patients
          assigned to them; the front desk adds and runs patients&apos; cards
          (no refunds, plans or settings); billing sees cross-clinic
          reporting; call center users work leads for the clinics you pick;
          implementors fill in the daily flash report for the clinics you
          pick. A clinic admin, provider or front desk who works at more than
          one clinic keeps one login: add the other clinics under their
          clinic, with their role at each, and they switch between them in
          the sidebar.
        </p>
      </div>
      <UsersClient
        clinics={clinics}
        implementors={implementors}
        users={users.map((u) => ({
          id: u.id,
          name: u.name,
          email: u.email,
          role: u.role,
          roleLabel: ROLE_LABEL[u.role] ?? u.role,
          isActive: u.isActive,
          clinicId: u.clinicId,
          clinicName: u.clinic?.name ?? null,
          memberships: u.clinicMemberships
            .map((m) => ({ clinicId: m.clinicId, clinicName: m.clinic.name, role: m.role }))
            .sort((a, b) => a.clinicName.localeCompare(b.clinicName)),
          assignmentCount: u._count.providerAssignments,
          callCenterClinicIds: u.callCenterAccess.map((a) => a.clinicId),
          isCallDirector: u.isCallDirector,
          flashClinicIds: u.flashAccess.map((a) => a.clinicId),
          implementorId: u.implementorId,
        }))}
      />
    </div>
  );
}
