/**
 * Role helpers + customer-access scoping.
 *
 * Roles:
 *  - SUPER_ADMIN  — everything, plus clinic impersonation.
 *  - BILLING_DEPT — cross-clinic reporting / payouts / advanced costs. No
 *    clinic or user management, no impersonation, no refunds.
 *  - CLINIC_ADMIN — full workspace for their own clinic.
 *  - PROVIDER     — their clinic, but ONLY their assigned customers; charting,
 *    InBody, payment links, saving cards. No refunds/deletes (those already
 *    require super admin).
 *    A clinic admin or provider can also work at other clinics with a role
 *    per clinic (ClinicMembership; src/lib/clinic-membership.ts). The session
 *    acts in one clinic at a time and `originalRole` is the role THERE, so
 *    every check below follows the active clinic.
 *  - CALL_AGENT   — the call center: works leads in /call-center for the
 *    clinics in CallCenterAccess. No patients, billing or settings.
 *  - IMPLEMENTOR  — sales staff who run consults: fills in the daily flash
 *    report at /flash for the clinics in FlashAccess. Nothing else.
 */

export type AppRole =
  | "SUPER_ADMIN"
  | "CLINIC_ADMIN"
  | "PROVIDER"
  | "BILLING_DEPT"
  | "CALL_AGENT"
  | "IMPLEMENTOR";

export type SessionUser = {
  id: string;
  originalRole: string;
  effectiveClinicId: string | null;
};

export function isSuperAdminRole(role: string): boolean {
  return role === "SUPER_ADMIN";
}
export function isProviderRole(role: string): boolean {
  return role === "PROVIDER";
}
export function isBillingRole(role: string): boolean {
  return role === "BILLING_DEPT";
}
/** Where each role lands after sign-in. */
export function homePathFor(role: string | null | undefined): string {
  if (role === "SUPER_ADMIN" || role === "BILLING_DEPT") return "/admin";
  if (role === "CALL_AGENT") return "/call-center";
  if (role === "IMPLEMENTOR") return "/flash";
  return "/clinic";
}

/** Can this role open the /admin area at all (super admin or billing)? */
export function canAccessAdmin(role: string): boolean {
  return role === "SUPER_ADMIN" || role === "BILLING_DEPT";
}

/**
 * Prisma `where` fragment limiting which customers a session may see inside a
 * clinic. Providers are restricted to their assignments; everyone else with
 * clinic context sees the whole clinic. Pass the session's active clinic
 * (`effectiveClinicId`): a provider sees only their patients THERE, even if
 * they are assigned patients at another clinic. Spread into a customer query:
 *
 *   where: { ...customerScopeWhere(user, clinicId) }
 */
export function customerScopeWhere(
  user: SessionUser,
  clinicId: string,
): Record<string, unknown> {
  if (isProviderRole(user.originalRole)) {
    return {
      clinicId,
      providerAssignments: { some: { providerId: user.id } },
    };
  }
  return { clinicId };
}
