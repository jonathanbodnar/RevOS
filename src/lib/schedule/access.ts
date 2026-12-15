/**
 * Who may see and change the team schedule, and the clinic bookings list.
 *
 *  - Team schedule: super admins and call-center agents see it; only super
 *    admins change it or import the team's sheet.
 *  - Calendar links: anyone signed in can make their own (it holds only
 *    their own days and the consults where they're working). Clinic links:
 *    super admins, agents for their clinics, and clinic admins for their own.
 *  - "Bookings to enter": clinic admins (and super admins in the clinic).
 *
 * Pages use the require…Page helpers (redirect / 404); routes the require…Api
 * helpers (401 / 403 JSON).
 */
import { NextResponse } from "next/server";
import { redirect } from "next/navigation";
import { prisma } from "../prisma";
import { getSession } from "../session";

export type AnySession = NonNullable<Awaited<ReturnType<typeof getSession>>>;
type ApiErr = { error: NextResponse };

export function canSeeSchedule(role: string | null | undefined): boolean {
  return role === "SUPER_ADMIN" || role === "CALL_AGENT";
}

export function canEditSchedule(role: string | null | undefined): boolean {
  return role === "SUPER_ADMIN";
}

export async function requireSchedulePage(): Promise<AnySession> {
  const session = await getSession();
  if (!session?.user) redirect("/login");
  if (!canSeeSchedule(session.user.originalRole)) redirect("/");
  return session;
}

export async function requireScheduleAdminPage(): Promise<AnySession> {
  const session = await requireSchedulePage();
  if (!canEditSchedule(session.user.originalRole)) redirect("/call-center/schedule");
  return session;
}

export async function requireSignedInApi(): Promise<{ session: AnySession } | ApiErr> {
  const session = await getSession();
  if (!session?.user) return { error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) };
  return { session };
}

export async function requireScheduleApi(): Promise<{ session: AnySession } | ApiErr> {
  const r = await requireSignedInApi();
  if ("error" in r) return r;
  if (!canSeeSchedule(r.session.user.originalRole)) {
    return { error: NextResponse.json({ error: "Call center and admins only." }, { status: 403 }) };
  }
  return r;
}

export async function requireScheduleAdminApi(): Promise<{ session: AnySession } | ApiErr> {
  const r = await requireSignedInApi();
  if ("error" in r) return r;
  if (!canEditSchedule(r.session.user.originalRole)) {
    return { error: NextResponse.json({ error: "Only super admins can change the schedule." }, { status: 403 }) };
  }
  return r;
}

// ── Calendar links ───────────────────────────────────────────────────────────
// Checked against the person's login as it is now, both when a link is made
// and every time a calendar fetches it, so a link stops working the moment
// its owner is deactivated or loses the clinic.

/** Roles that can have a calendar link at all (billing has no days or consults). */
export const FEED_ROLES = ["SUPER_ADMIN", "CALL_AGENT", "IMPLEMENTOR", "CLINIC_ADMIN", "PROVIDER"] as const;

export function canHaveFeed(role: string | null | undefined): boolean {
  return !!role && (FEED_ROLES as readonly string[]).includes(role);
}

type FeedUser = { id: string; role: string; clinicId: string | null; isActive: boolean };

export async function loadFeedUser(userId: string): Promise<FeedUser | null> {
  const u = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, role: true, clinicId: true, isActive: true } });
  return u ? { ...u, role: String(u.role) } : null;
}

/** The clinics a person can see consults for: every one (super admins) or a list. */
export async function feedClinicsOf(user: FeedUser): Promise<"all" | string[]> {
  if (!user.isActive) return [];
  if (user.role === "SUPER_ADMIN") return "all";
  if (user.role === "CALL_AGENT") {
    return (await prisma.callCenterAccess.findMany({ where: { userId: user.id }, select: { clinicId: true } })).map((r) => r.clinicId);
  }
  if (user.role === "IMPLEMENTOR") {
    return (await prisma.flashAccess.findMany({ where: { userId: user.id }, select: { clinicId: true } })).map((r) => r.clinicId);
  }
  if (user.role === "CLINIC_ADMIN") {
    const extra = await prisma.clinicMembership.findMany({ where: { userId: user.id, role: "CLINIC_ADMIN" }, select: { clinicId: true } });
    return [...(user.clinicId ? [user.clinicId] : []), ...extra.map((r) => r.clinicId)];
  }
  // Providers see only their assigned patients in RevOS, so no consults in their calendar.
  return [];
}

/** May this person have (and keep using) a link to a clinic's consults? */
export async function mayHaveClinicFeed(user: FeedUser, clinicId: string): Promise<boolean> {
  if (!user.isActive) return false;
  if (user.role === "SUPER_ADMIN") return true;
  if (user.role === "CALL_AGENT") {
    return !!(await prisma.callCenterAccess.findUnique({ where: { userId_clinicId: { userId: user.id, clinicId } }, select: { clinicId: true } }));
  }
  if (user.clinicId === clinicId && user.role === "CLINIC_ADMIN") return true;
  // A clinic admin there through a membership (whatever their home role is).
  const m = await prisma.clinicMembership.findUnique({ where: { userId_clinicId: { userId: user.id, clinicId } }, select: { role: true } });
  return m?.role === "CLINIC_ADMIN";
}

/** Clinic admins in their active clinic, and super admins in a clinic. */
export async function requireClinicBookingsApi(): Promise<{ session: AnySession; clinicId: string } | ApiErr> {
  const r = await requireSignedInApi();
  if ("error" in r) return r;
  const role = r.session.user.originalRole;
  const clinicId = r.session.user.effectiveClinicId;
  if (role !== "CLINIC_ADMIN" && role !== "SUPER_ADMIN") {
    return { error: NextResponse.json({ error: "Only clinic admins can do this." }, { status: 403 }) };
  }
  if (!clinicId) return { error: NextResponse.json({ error: "No clinic context on session" }, { status: 400 }) };
  return { session: r.session, clinicId };
}
