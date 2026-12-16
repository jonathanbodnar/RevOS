/**
 * Role helpers + customer-access scoping.
 *
 * Roles:
 *  - SUPER_ADMIN  — everything, plus clinic impersonation.
 *  - BILLING_DEPT — cross-clinic reporting / payouts / advanced costs. No
 *    clinic or user management, no impersonation, no refunds.
 *  - CLINIC_ADMIN — full workspace for their own clinic: patients, billing,
 *    plans, payment links, the team, settings, reports and earnings.
 *  - PROVIDER     — their clinic, but ONLY their assigned customers; charting,
 *    InBody, payment links, saving cards. No refunds/deletes (those already
 *    require super admin).
 *  - FRONT_DESK   — their clinic's patients (all of them, like a clinic
 *    admin), only to take payment: add a card, charge it once, put a hold on
 *    it (capture or void it), send the save-card link, and see the patient's
 *    transactions. No refunds, plans (subscriptions, payment schedules),
 *    payment links, notes or program chart, team, settings, reports or
 *    earnings; no call center, flash or admin. Lands on the patient list.
 *    Every clinic route refuses them unless it opts in with
 *    `requireClinicApi({ allowFrontDesk: true })`, and every clinic page
 *    unless it calls `requireClinicContext({ allowFrontDesk: true })`.
 *    A clinic admin, provider or front desk can also work at other clinics
 *    with a role per clinic (ClinicMembership; src/lib/clinic-membership.ts).
 *    The session acts in one clinic at a time and `originalRole` is the role
 *    THERE, so every check below follows the active clinic.
 *  - CALL_AGENT   — the call center: works leads in /call-center for the
 *    clinics in CallCenterAccess. No patients, billing or settings.
 *  - IMPLEMENTOR  — sales staff who run consults: fills in the daily flash
 *    report at /flash for the clinics in FlashAccess. Nothing else.
 *
 * Checks here are allow-lists: a role that isn't named gets nothing, so a
 * role added later can't pass as a clinic admin by not being a provider.
 *
 * No imports with runtime code: client components read the labels below.
 */
import type { IconName } from "@/components/icon";

export type AppRole =
  | "SUPER_ADMIN"
  | "CLINIC_ADMIN"
  | "PROVIDER"
  | "BILLING_DEPT"
  | "CALL_AGENT"
  | "IMPLEMENTOR"
  | "FRONT_DESK";

export type SessionUser = {
  id: string;
  originalRole: string;
  effectiveClinicId: string | null;
};

/** The roles a person can hold at a clinic: at home, or through a membership. */
export const CLINIC_STAFF_ROLES = ["CLINIC_ADMIN", "PROVIDER", "FRONT_DESK"] as const;
export type ClinicStaffRole = (typeof CLINIC_STAFF_ROLES)[number];

export function isClinicStaffRole(role: unknown): role is ClinicStaffRole {
  return role === "CLINIC_ADMIN" || role === "PROVIDER" || role === "FRONT_DESK";
}

/** What each clinic role is called on screen. */
export const CLINIC_ROLE_LABEL: Record<ClinicStaffRole, string> = {
  CLINIC_ADMIN: "Clinic admin",
  PROVIDER: "Provider",
  FRONT_DESK: "Front desk",
};

/** What each clinic role can do, in plain words (the team and user pages). */
export const CLINIC_ROLE_SUMMARY: Record<ClinicStaffRole, string> = {
  CLINIC_ADMIN: "Everything at the clinic: patients, billing, plans, payment links, the team and settings",
  PROVIDER: "Only their assigned patients: notes, the program chart and InBody",
  FRONT_DESK: "Adds and runs cards, no refunds, plans or settings",
};

/** The roles a clinic admin can give people on their own Team page. */
export const TEAM_ROLES = ["CLINIC_ADMIN", "FRONT_DESK"] as const;
export type TeamRole = (typeof TEAM_ROLES)[number];

export function isTeamRole(role: unknown): role is TeamRole {
  return role === "CLINIC_ADMIN" || role === "FRONT_DESK";
}

export function isSuperAdminRole(role: string): boolean {
  return role === "SUPER_ADMIN";
}
export function isProviderRole(role: string): boolean {
  return role === "PROVIDER";
}
export function isBillingRole(role: string): boolean {
  return role === "BILLING_DEPT";
}
export function isFrontDeskRole(role: string | null | undefined): boolean {
  return role === "FRONT_DESK";
}

/**
 * Who works inside a clinic workspace (/clinic and /api/clinic): clinic staff
 * in their active clinic, and super admins in the clinic they impersonate.
 * Anyone else is refused there, even if their login carries a clinic.
 */
export function hasClinicWorkspace(role: string | null | undefined): boolean {
  return role === "SUPER_ADMIN" || isClinicStaffRole(role);
}

/**
 * Clinic-wide admin work inside a clinic: the team, settings, payment links,
 * the API keys, the transactions / subscriptions / installments / earnings /
 * reports pages. Clinic admins, and super admins in a clinic. Providers and
 * the front desk are out.
 */
export function canAdministerClinic(role: string | null | undefined): boolean {
  return role === "SUPER_ADMIN" || role === "CLINIC_ADMIN";
}

/** Where each role lands after sign-in. */
export function homePathFor(role: string | null | undefined): string {
  if (role === "SUPER_ADMIN" || role === "BILLING_DEPT") return "/admin";
  if (role === "CALL_AGENT") return "/call-center";
  if (role === "IMPLEMENTOR") return "/flash";
  // The front desk's whole workspace is the patient list and patient pages.
  if (role === "FRONT_DESK") return "/clinic/customers";
  return "/clinic";
}

/** Can this role open the /admin area at all (super admin or billing)? */
export function canAccessAdmin(role: string): boolean {
  return role === "SUPER_ADMIN" || role === "BILLING_DEPT";
}

/**
 * Prisma `where` fragment limiting which customers a session may see inside a
 * clinic. Providers are restricted to their assignments; clinic admins, the
 * front desk and super admins see the whole clinic; any other role sees no
 * one. Pass the session's active clinic (`effectiveClinicId`): a provider sees
 * only their patients THERE, even if they are assigned patients at another
 * clinic. Spread into a customer query:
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
  if (hasClinicWorkspace(user.originalRole)) return { clinicId };
  return { clinicId, id: { in: [] } };
}

/** One link in the clinic workspace's sidebar. */
export type ClinicNavItem = { href: string; label: string; icon: IconName };

/**
 * The clinic workspace's sidebar for a role (the role at the active clinic).
 * Providers get a clinical-only workspace; the front desk gets the patient
 * list only.
 */
export function clinicNavFor(role: string): ClinicNavItem[] {
  if (role === "FRONT_DESK") {
    return [{ href: "/clinic/customers", label: "Patients", icon: "users" }];
  }
  if (role === "PROVIDER") {
    return [
      { href: "/clinic", label: "Overview", icon: "home" },
      { href: "/clinic/customers", label: "My patients", icon: "users" },
      { href: "/clinic/learn", label: "Training", icon: "book" },
    ];
  }
  if (!canAdministerClinic(role)) return [];
  return [
    { href: "/clinic", label: "Overview", icon: "home" },
    { href: "/clinic/customers", label: "Customers", icon: "users" },
    { href: "/clinic/bookings", label: "Bookings to enter", icon: "calendar" },
    { href: "/clinic/reports", label: "At-risk patients", icon: "target" },
    { href: "/clinic/leaderboard", label: "Leaderboard", icon: "trophy" },
    { href: "/clinic/charges", label: "Transactions", icon: "receipt" },
    { href: "/clinic/earnings", label: "Earnings", icon: "receipt" },
    { href: "/clinic/subscriptions", label: "Subscriptions", icon: "refresh" },
    { href: "/clinic/installments", label: "Installments", icon: "calendar" },
    { href: "/clinic/invoices", label: "Payment links", icon: "link" },
    { href: "/clinic/learn", label: "Training", icon: "book" },
    { href: "/clinic/audit", label: "Audit log", icon: "list" },
    { href: "/clinic/team", label: "Team", icon: "user" },
    { href: "/clinic/settings", label: "Settings", icon: "settings" },
    { href: "/clinic/api", label: "API", icon: "link" },
  ];
}

/**
 * The parts of a patient's page a role gets (the role at the active clinic),
 * beyond what everyone who can open the page gets: saved cards, "+ Add card",
 * the save-card link, holds, the one-time charge and the transactions list.
 * The routes behind each part check the same thing; this only keeps the page
 * from offering what would be refused. Refunds, edits, merges, moves, deletes,
 * care credits and card removal stay super-admin only (`isSuperAdmin`).
 */
export type PatientPageParts = {
  /** For telemetry: which version of the page this is. */
  view: "staff" | "provider" | "front_desk";
  /** "Set default" on a saved card. */
  setDefaultCard: boolean;
  /** A future date on the one-time charge (it becomes a payment schedule). */
  scheduleCharge: boolean;
  /** Subscriptions and installment plans, and the new-subscription form. */
  plans: boolean;
  /** Notes, Program chart and InBody tabs. */
  clinical: boolean;
  /** The cancel request card. */
  cancelRequest: boolean;
  /** Choosing the patient's providers. */
  assignProviders: boolean;
  /** The patient's texts. */
  texts: boolean;
};

export function patientPageParts(role: string): PatientPageParts {
  const staff = canAdministerClinic(role);
  const provider = role === "PROVIDER";
  const frontDesk = role === "FRONT_DESK";
  return {
    view: frontDesk ? "front_desk" : provider ? "provider" : "staff",
    setDefaultCard: staff || provider,
    scheduleCharge: staff || provider,
    plans: staff || provider,
    clinical: staff || provider,
    cancelRequest: staff || provider,
    assignProviders: staff,
    texts: staff,
  };
}
