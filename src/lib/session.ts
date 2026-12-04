import { getServerSession } from "next-auth";
import { redirect } from "next/navigation";
import { authOptions } from "./auth";
import { homePathFor } from "./roles";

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
 * Require a session with clinic context — a clinic admin or provider (in
 * their active clinic, which the JWT callback re-checks against their
 * memberships on every request), or a super-admin who is currently
 * impersonating a clinic.
 */
export async function requireClinicContext() {
  const session = await requireSession();
  const clinicId = session.user.effectiveClinicId;
  if (!clinicId) {
    // No clinic on the session: send roles that live elsewhere (super admin
    // not impersonating, billing, call center) to their own home. Sending
    // them to /login looped, because /login bounces signed-in users to /clinic.
    const home = homePathFor(session.user.originalRole);
    if (home !== "/clinic") redirect(home);
    redirect("/login");
  }
  return { session, clinicId: clinicId as string };
}

export function isSuperAdmin(
  session: { user: { originalRole: string } } | null,
) {
  return session?.user?.originalRole === "SUPER_ADMIN";
}

/**
 * Clinic context that EXCLUDES providers — for billing/admin surfaces inside a
 * clinic (transactions, subscriptions, team, settings) that providers must not
 * see. Providers are bounced to their overview. `originalRole` is the role at
 * the ACTIVE clinic, so someone who is an admin at one clinic and a provider
 * at another gets these pages only at the first.
 */
export async function requireClinicAdminContext() {
  const ctx = await requireClinicContext();
  if (ctx.session.user.originalRole === "PROVIDER") redirect("/clinic");
  return ctx;
}
