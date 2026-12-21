/**
 * Who may fill in daily flash reports, for which clinics, and who reads them.
 *
 *  - IMPLEMENTOR: /flash for the clinics listed in FlashAccess, and nothing
 *    else (no clinic on the user, so /clinic, /admin and /call-center all
 *    send them back to /flash). Checked live: a deactivated implementor is
 *    out at once, not when the 8-hour session ends.
 *  - SUPER_ADMIN: /flash for every active clinic, and the admin view.
 *  - BILLING_DEPT: the admin view (/admin/flash-reports) and the CSV.
 *  - Everyone else: neither.
 *
 * Pages use the `require…Page` helpers (redirect / 404); route handlers use
 * the `require…Api` helpers (401 / 403 / 404 JSON), mirroring the call
 * center's access.ts.
 */
import { NextResponse } from "next/server";
import { redirect } from "next/navigation";
import { prisma } from "../prisma";
import { getSession } from "../session";
import { dayInTz } from "../call-center/time";
import { SCHEDULE_TIMEZONE } from "../schedule/team";

type AnySession = NonNullable<Awaited<ReturnType<typeof getSession>>>;

export function canUseFlash(role: string | undefined | null): boolean {
  return role === "SUPER_ADMIN" || role === "IMPLEMENTOR";
}

/** The admin view and CSV: super admins and the billing department. */
export function canReadFlashReports(role: string | undefined | null): boolean {
  return role === "SUPER_ADMIN" || role === "BILLING_DEPT";
}

export type FlashClinic = { id: string; name: string; state: string | null };

/** Active clinics this session may file reports for, by name. */
export async function flashClinics(session: AnySession): Promise<FlashClinic[]> {
  const role = session.user.originalRole;
  if (role === "SUPER_ADMIN") {
    return prisma.clinic.findMany({
      where: { isActive: true },
      select: { id: true, name: true, state: true },
      orderBy: { name: "asc" },
    });
  }
  if (role === "IMPLEMENTOR") {
    const rows = await prisma.flashAccess.findMany({
      where: { userId: session.user.id, clinic: { isActive: true } },
      select: { clinic: { select: { id: true, name: true, state: true } } },
    });
    // Plus wherever they're assigned around today (their usual clinic, the schedule).
    const assigned = await assignedClinics(session.user.id);
    const byId = new Map([...rows.map((r) => r.clinic), ...assigned].map((c) => [c.id, c]));
    return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name));
  }
  return [];
}

/** Their usual clinic (one query), else the week either side on the schedule. */
async function assignedTo(userId: string, clinicId: string): Promise<boolean> {
  const u = await prisma.user.findUnique({ where: { id: userId }, select: { implementorId: true, implementor: { select: { defaultClinicId: true } } } });
  if (!u?.implementorId) return false;
  if (u.implementor?.defaultClinicId === clinicId) return true;
  return (await assignedClinics(userId)).some((c) => c.id === clinicId);
}

/**
 * How a login reaches a clinic: given it (FlashAccess) or only by being
 * assigned there; an assigned-only clinic opens the last week, not 31 days.
 */
export async function flashAccessVia(userId: string, role: string, clinicId: string): Promise<"all" | "access" | "assigned"> {
  if (role === "SUPER_ADMIN") return "all";
  const row = await prisma.flashAccess.findUnique({ where: { userId_clinicId: { userId, clinicId } }, select: { clinicId: true } });
  return row ? "access" : "assigned";
}

/** Clinics an implementor login is assigned to in the week either side of today (src/lib/implementors/assignments.ts). */
async function assignedClinics(userId: string): Promise<FlashClinic[]> {
  const u = await prisma.user.findUnique({ where: { id: userId }, select: { implementorId: true } });
  if (!u?.implementorId) return [];
  const { linkClinics } = await import("../implementors/flash-link");
  return linkClinics(u.implementorId, [userId], dayInTz(new Date(), SCHEDULE_TIMEZONE));
}

async function mayUseClinic(session: AnySession, clinicId: string): Promise<boolean> {
  const role = session.user.originalRole;
  if (role === "SUPER_ADMIN") return true;
  if (role !== "IMPLEMENTOR") return false;
  const row = await prisma.flashAccess.findUnique({
    where: { userId_clinicId: { userId: session.user.id, clinicId } },
    select: { clinicId: true },
  });
  if (row) return true;
  return assignedTo(session.user.id, clinicId);
}

export type FlashUser = {
  id: string;
  name: string;
  implementorId: string | null;
  /** The Implementor record's name, else the user's own name. */
  implementorName: string;
};

/** The signed-in user, read live (null if deactivated or gone). */
export async function loadFlashUser(session: AnySession): Promise<FlashUser | null> {
  const u = await prisma.user.findUnique({
    where: { id: session.user.id },
    select: { id: true, name: true, email: true, isActive: true, implementorId: true, implementor: { select: { name: true } } },
  });
  if (!u || !u.isActive) return null;
  const name = u.name?.trim() || u.email.split("@")[0];
  return { id: u.id, name, implementorId: u.implementorId, implementorName: u.implementor?.name ?? name };
}

/** Page guard for /flash: signed in, allowed role, still active. */
export async function requireFlashPage(): Promise<{ session: AnySession; user: FlashUser }> {
  const session = await getSession();
  if (!session?.user) redirect("/login");
  // "/" sends every other role to its own home.
  if (!canUseFlash(session.user.originalRole)) redirect("/");
  const user = await loadFlashUser(session);
  if (!user) redirect("/login");
  return { session, user };
}

type ApiErr = { error: NextResponse };

/** Route guard: signed in, flash role, still active, and allowed on this clinic. */
export async function requireFlashApi(
  clinicId: string,
): Promise<{ session: AnySession; user: FlashUser; clinic: { id: string; name: string } } | ApiErr> {
  const session = await getSession();
  if (!session?.user) {
    return { error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) };
  }
  if (!canUseFlash(session.user.originalRole)) {
    return { error: NextResponse.json({ error: "Flash reports are for implementors." }, { status: 403 }) };
  }
  const user = await loadFlashUser(session);
  if (!user) {
    return { error: NextResponse.json({ error: "Your account is turned off." }, { status: 403 }) };
  }
  const clinic = await prisma.clinic.findUnique({
    where: { id: clinicId },
    select: { id: true, name: true, isActive: true },
  });
  // 404 (not 403) for clinics outside the implementor's list, so ids don't leak.
  if (!clinic || !clinic.isActive || !(await mayUseClinic(session, clinicId))) {
    return { error: NextResponse.json({ error: "Clinic not found" }, { status: 404 }) };
  }
  return { session, user, clinic: { id: clinic.id, name: clinic.name } };
}

/** Route guard: signed in with a flash role (no clinic yet), e.g. telemetry. */
export async function requireFlashUserApi(): Promise<{ session: AnySession } | ApiErr> {
  const session = await getSession();
  if (!session?.user) {
    return { error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) };
  }
  if (!canUseFlash(session.user.originalRole)) {
    return { error: NextResponse.json({ error: "Flash reports are for implementors." }, { status: 403 }) };
  }
  return { session };
}

/** Page guard for /admin/flash-reports. */
export async function requireFlashReportsPage(): Promise<AnySession> {
  const session = await getSession();
  if (!session?.user) redirect("/login");
  if (!canReadFlashReports(session.user.originalRole)) redirect("/");
  return session;
}

/** Route guard for the admin view's CSV. */
export async function requireFlashReportsApi(): Promise<{ session: AnySession } | ApiErr> {
  const session = await getSession();
  if (!session?.user) {
    return { error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) };
  }
  if (!canReadFlashReports(session.user.originalRole)) {
    return { error: NextResponse.json({ error: "Super admins and billing only." }, { status: 403 }) };
  }
  return { session };
}
