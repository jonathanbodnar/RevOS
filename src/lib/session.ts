import { getServerSession } from "next-auth";
import { redirect } from "next/navigation";
import { authOptions } from "./auth";
import { canAdministerClinic, hasClinicWorkspace, homePathFor, isFrontDeskRole } from "./roles";

export async function getSession() {
  return getServerSession(authOptions);
}

export async function requireSession() {
  const session = await getSession();
  if (!session?.user) redirect("/login");
  return session;
}

export async function requireSuperAdmin() {
  const session = await requireSession();
  if (session.user.originalRole !== "SUPER_ADMIN") redirect("/");
  return session;
}

/** Admin area: super admin OR billing department (billing gets a reduced nav). */
export async function requireAdmin() {
  const session = await requireSession();
  const role = session.user.originalRole;
  if (role !== "SUPER_ADMIN" && role !== "BILLING_DEPT") redirect("/");
  return session;
}

/**
 * Require a session with clinic context — a clinic admin, provider or front
 * desk (in their active clinic, which the JWT callback re-checks against their
 * memberships on every request), or a super-admin who is currently
 * impersonating a clinic.
 *
 * The front desk only gets pages that pass `{ allowFrontDesk: true }` (the
 * patient list and a patient's page); every other clinic page sends them to
 * the patient list, including pages added later that don't opt in.
 */
export async function requireClinicContext(opts: { allowFrontDesk?: boolean } = {}) {
  const session = await requireSession();
  const clinicId = session.user.effectiveClinicId;
  const role = session.user.originalRole;
  if (!clinicId || !hasClinicWorkspace(role)) {
    // No clinic on the session (or a role that doesn't work in clinics): send
    // roles that live elsewhere (super admin not impersonating, billing, call
    // center) to their own home. Sending them to /login looped, because
    // /login bounces signed-in users to /clinic.
    const home = homePathFor(role);
    if (!home.startsWith("/clinic")) redirect(home);
    redirect("/login");
  }
  if (isFrontDeskRole(role) && !opts.allowFrontDesk) redirect(homePathFor(role));
  return { session, clinicId: clinicId as string };
}

export function isSuperAdmin(
  session: { user: { originalRole: string } } | null,
) {
  return session?.user?.originalRole === "SUPER_ADMIN";
}

/**
 * Clinic context for clinic admins only — for billing/admin surfaces inside a
 * clinic (transactions, subscriptions, team, settings, reports, earnings)
 * that providers and the front desk must not see. An allow-list: clinic
 * admins and super admins in a clinic. Anyone else goes to their own clinic
 * home (providers to their overview, the front desk to the patient list).
 * `originalRole` is the role at the ACTIVE clinic, so someone who is an admin
 * at one clinic and a provider at another gets these pages only at the first.
 */
export async function requireClinicAdminContext() {
  const ctx = await requireClinicContext();
  const role = ctx.session.user.originalRole;
  if (!canAdministerClinic(role)) redirect(homePathFor(role));
  return ctx;
}
