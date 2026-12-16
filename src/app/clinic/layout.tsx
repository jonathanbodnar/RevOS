import { requireClinicContext } from "@/lib/session";
import { AppShell } from "@/components/app-shell";
import { ClinicSwitcher } from "@/components/clinic-switcher";
import { prisma } from "@/lib/prisma";
import { isMembershipRole, userClinics } from "@/lib/clinic-membership";
import { clinicNavFor } from "@/lib/roles";
import { ImpersonationBanner } from "../admin/impersonation-banner";

export const dynamic = "force-dynamic";

export default async function ClinicLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  // The front desk gets the layout; each page decides on its own whether
  // they may see it (only the patient list and patient pages say yes).
  const { session, clinicId } = await requireClinicContext({ allowFrontDesk: true });
  const clinic = await prisma.clinic.findUnique({ where: { id: clinicId } });
  // `originalRole` is the role at the ACTIVE clinic: someone who is an admin
  // at one clinic and a provider at another gets the provider workspace here.
  const role = session.user.originalRole;
  const isProvider = role === "PROVIDER";
  const isFrontDesk = role === "FRONT_DESK";
  // Clinic staff who work at more than one clinic get a switcher (super
  // admins switch by impersonating instead).
  const clinics =
    !session.user.impersonating && isMembershipRole(session.user.homeRole)
      ? await userClinics(session.user.id)
      : [];

  // Providers get a clinical-only workspace: their assigned patients and
  // training. The front desk gets the patient list only. No billing tables,
  // clinic-wide payment links, team, or settings for either.
  const nav = clinicNavFor(role);

  return (
    <AppShell
      title={clinic?.name ?? "Clinic"}
      subtitle={
        session.user.impersonating
          ? "Super admin view — all actions audit-logged"
          : isProvider
            ? "Provider workspace"
            : isFrontDesk
              ? "Front desk: add and run patients' cards"
              : "Clinic workspace"
      }
      nav={nav}
      session={session}
      clinicName={clinic?.name}
      clinicSwitcher={
        clinics.length > 1 ? (
          <ClinicSwitcher clinics={clinics} activeClinicId={clinicId} />
        ) : undefined
      }
      banner={<ImpersonationBanner impersonating={session.user.impersonating} />}
      // The assistant answers from training and clinic-wide counts, neither
      // of which is the front desk's.
      hideChat={isFrontDesk}
    >
      {children}
    </AppShell>
  );
}
