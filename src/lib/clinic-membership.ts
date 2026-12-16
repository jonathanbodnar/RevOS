/**
 * One login across clinics (Lisa's request, December 2026).
 *
 * A CLINIC_ADMIN, PROVIDER or FRONT_DESK has a HOME clinic and role
 * (`User.clinicId`, `User.role`) and may also work at other clinics through
 * `ClinicMembership` rows, with a role per clinic: Amber is a provider at
 * several clinics; ops staff manage several. The session acts in one clinic
 * at a time, the ACTIVE clinic, and the person's role there is the role every
 * guard reads (`session.user.originalRole`; see the session callback in
 * auth.ts).
 *
 * Switching goes through NextAuth `update({ clinicId })`. The JWT callback
 * never trusts that id: `refreshClinicScope` re-reads the database on every
 * request, so a clinic the person doesn't work at is ignored, and a removed
 * membership ends on their next request (they land back at home).
 *
 * Super admins (impersonation), billing, the call center (CallCenterAccess)
 * and implementors (FlashAccess) reach clinics their own way and never have
 * memberships.
 */
import { prisma } from "./prisma";
import { logAudit } from "./audit";
import {
  CLINIC_ROLE_LABEL,
  CLINIC_STAFF_ROLES,
  isClinicStaffRole,
  type AppRole,
  type ClinicStaffRole,
} from "./roles";

/**
 * The roles a person can hold at a clinic, at home or through a membership.
 * The front desk is one of them, so a changed role (say a clinic admin made
 * front desk) is re-read on their next request like any other.
 */
export const MEMBERSHIP_ROLES = CLINIC_STAFF_ROLES;
export type MembershipRole = ClinicStaffRole;

export function isMembershipRole(role: unknown): role is MembershipRole {
  return isClinicStaffRole(role);
}

export const MEMBERSHIP_ROLE_LABEL: Record<MembershipRole, string> = CLINIC_ROLE_LABEL;

/** A clinic and the person's role there. */
export type ClinicScope = { clinicId: string; role: MembershipRole };

/**
 * Where a clinic admin, provider or front desk may act, read fresh from the
 * database: `want` if it is their home clinic or they still have a
 * membership there, else their home clinic (`granted: false`). Null for
 * anyone who isn't clinic staff with a home clinic.
 */
export async function resolveClinicScope(
  userId: string,
  want: string | null,
): Promise<{ home: ClinicScope; active: ClinicScope; granted: boolean } | null> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { clinicId: true, role: true },
  });
  if (!user?.clinicId || !isMembershipRole(user.role)) return null;
  const home: ClinicScope = { clinicId: user.clinicId, role: user.role };
  if (!want || want === home.clinicId) return { home, active: home, granted: true };
  const membership = await prisma.clinicMembership.findUnique({
    where: { userId_clinicId: { userId, clinicId: want } },
    select: { role: true },
  });
  if (!membership || !isMembershipRole(membership.role)) {
    return { home, active: home, granted: false };
  }
  return { home, active: { clinicId: want, role: membership.role }, granted: true };
}

/** The JWT fields this file reads and writes (declared in auth.ts). */
export type ClinicScopeToken = {
  uid?: string;
  role?: AppRole;
  clinicId?: string | null;
  activeClinicId?: string | null;
  activeRole?: AppRole | null;
};

/**
 * A clinic id as sent by the browser: a short string, or null for "home".
 * Anything else (objects, numbers, huge strings) is refused, so it can never
 * reach a Prisma `where` as an operator.
 */
function cleanClinicId(v: unknown): string | null | "invalid" {
  if (v === null) return null;
  if (typeof v === "string" && v.length > 0 && v.length <= 64) return v;
  return "invalid";
}

/**
 * Point the token at the clinic it may act in. The JWT callback calls this on
 * EVERY request for clinic staff (clinic admins, providers, the front desk):
 *  - `switchTo` (a clinic id, or null for home) is what the clinic switcher
 *    asked for through `update()`. Never trusted: a clinic they don't work at
 *    is refused, audit-logged, and the token stays where it was.
 *  - `startAt` is where sign-in starts (their last clinic), falling back to
 *    home without a fuss if they no longer work there.
 *  - Otherwise the token keeps its active clinic while the membership lasts,
 *    and drops back to home the request after it is removed.
 * It also picks up a changed home clinic or role. If the database can't be
 * read, the token drops to the home clinic it carries (fail closed).
 */
export async function refreshClinicScope(
  token: ClinicScopeToken,
  opts: { switchTo?: unknown; startAt?: string | null } = {},
): Promise<void> {
  if (!token.uid || !isMembershipRole(token.role)) return;
  const switching = opts.switchTo !== undefined;
  const fromClinicId = token.activeClinicId ?? token.clinicId ?? null;
  const fromRole = isMembershipRole(token.activeRole) ? token.activeRole : token.role;
  const asked = switching ? cleanClinicId(opts.switchTo) : null;

  const denySwitch = async () => {
    await logAudit({
      actorId: token.uid,
      actorRole: fromRole,
      clinicId: fromClinicId,
      action: "clinic_membership.switch_denied",
      targetType: "Clinic",
      targetId: typeof asked === "string" && asked !== "invalid" ? asked : null,
      metadata: { from: fromClinicId, malformed: asked === "invalid" },
    });
    // Ignored: stay in the clinic they were in, if they still work there.
    await refreshClinicScope(token);
  };
  if (switching && asked === "invalid") return denySwitch();

  const want = switching
    ? (asked as string | null)
    : opts.startAt !== undefined
      ? opts.startAt
      : fromClinicId;

  let scope: Awaited<ReturnType<typeof resolveClinicScope>>;
  try {
    scope = await resolveClinicScope(token.uid, want);
  } catch (err) {
    console.error("[clinic-membership] could not check the active clinic; using home", err);
    scope = null;
  }
  if (!scope) {
    // Unreadable, or no longer clinic staff with a home clinic:
    // act as the home clinic and role the token carries (the pre-membership behavior).
    token.activeClinicId = token.clinicId ?? null;
    token.activeRole = token.role;
    return;
  }
  if (switching && !scope.granted) return denySwitch();

  token.clinicId = scope.home.clinicId;
  token.role = scope.home.role;
  token.activeClinicId = scope.active.clinicId;
  token.activeRole = scope.active.role;

  if (!switching || scope.active.clinicId === fromClinicId) return;
  await logAudit({
    actorId: token.uid,
    actorRole: scope.active.role,
    clinicId: scope.active.clinicId,
    action: "clinic_membership.switch",
    targetType: "Clinic",
    targetId: scope.active.clinicId,
    metadata: {
      from: fromClinicId,
      to: scope.active.clinicId,
      fromRole,
      toRole: scope.active.role,
    },
  });
  // Remember it, so their next sign-in starts here.
  try {
    await prisma.user.update({
      where: { id: token.uid },
      data: { lastClinicId: scope.active.clinicId },
    });
  } catch (err) {
    console.error("[clinic-membership] could not remember the last clinic", err);
  }
}

/** One clinic in a person's switcher. */
export type UserClinic = { id: string; name: string; role: MembershipRole; home: boolean };

/** Every clinic a clinic admin, provider or front desk works at: home first, then the rest by name. */
export async function userClinics(userId: string): Promise<UserClinic[]> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      role: true,
      clinic: { select: { id: true, name: true } },
      clinicMemberships: {
        select: { role: true, clinic: { select: { id: true, name: true } } },
      },
    },
  });
  if (!user?.clinic || !isMembershipRole(user.role)) return [];
  const others = user.clinicMemberships
    .filter((m) => m.clinic.id !== user.clinic!.id && isMembershipRole(m.role))
    .map((m) => ({ id: m.clinic.id, name: m.clinic.name, role: m.role as MembershipRole, home: false }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return [{ id: user.clinic.id, name: user.clinic.name, role: user.role, home: true }, ...others];
}

/**
 * Prisma `where` for the people who hold `role` (or any of several roles) at
 * a clinic: at home there, or through a membership. Spread into a
 * `user.findMany` (add `isActive`).
 */
export function staffAtClinicWhere(clinicId: string, role: MembershipRole | readonly MembershipRole[]) {
  const match = typeof role === "string" ? role : { in: [...role] };
  return {
    OR: [{ clinicId, role: match }, { clinicMemberships: { some: { clinicId, role: match } } }],
  };
}

/** A user's role at a clinic: their home role there, else their membership's, else null. */
export function roleAtClinic(
  user: {
    role: string;
    clinicId: string | null;
    clinicMemberships?: { clinicId: string; role: string }[];
  },
  clinicId: string,
): MembershipRole | null {
  if (user.clinicId === clinicId) return isMembershipRole(user.role) ? user.role : null;
  const m = (user.clinicMemberships ?? []).find((x) => x.clinicId === clinicId);
  return m && isMembershipRole(m.role) && isMembershipRole(user.role) ? m.role : null;
}
