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

/** May this session read (and share) a clinic's calendar link? */
export async function canUseClinicFeed(session: AnySession, clinicId: string): Promise<boolean> {
  const role = session.user.originalRole;
  if (role === "SUPER_ADMIN") return true;
  if (role === "CALL_AGENT") {
    const row = await prisma.callCenterAccess.findUnique({
      where: { userId_clinicId: { userId: session.user.id, clinicId } },
      select: { clinicId: true },
    });
    return !!row;
  }
  return role === "CLINIC_ADMIN" && session.user.effectiveClinicId === clinicId;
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
