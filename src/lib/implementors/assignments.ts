/**
 * Where each implementor is on each day: their usual clinic on their work
 * days, unless the team schedule says otherwise. Flexible by design: a few
 * days at another clinic, a day off or an extra day are schedule lines
 * (TeamShift, the same rows the team's sheet imports into), so moving someone
 * never touches their usual clinic.
 *
 *  - schedule: a TeamShift on that day for the implementor (or one of their
 *    logins). At a clinic (on site or remote) → that clinic; "out" → off.
 *  - default: no schedule line, a work day, and a usual clinic → that clinic.
 *  - none: otherwise.
 *
 * Their flash form (the dashboard and the public link) opens on the day's
 * clinic, and its rows are that clinic's bookings for the day.
 */
import { prisma } from "../prisma";
import { addDays, dow, type Day } from "../call-center/time";

export type DayAssignment = {
  day: Day;
  clinicId: string | null;
  clinicName: string | null;
  source: "schedule" | "default" | "off" | "none";
  /** More clinics the schedule has them at that day (rare: a split day). */
  alsoAt: { clinicId: string; clinicName: string }[];
  hours: string | null;
  /** The schedule lines behind it (to edit or remove). */
  shiftIds: string[];
};

export type ImplementorPlan = {
  id: string;
  defaultClinicId: string | null;
  workDays: number[];
  /** Their RevOS logins (schedule lines may name a login instead). */
  userIds: string[];
};

export async function loadImplementorPlan(implementorId: string): Promise<(ImplementorPlan & { name: string; defaultClinicName: string | null; isActive: boolean; loginId: string | null }) | null> {
  const imp = await prisma.implementor.findUnique({
    where: { id: implementorId },
    select: { id: true, name: true, isActive: true, defaultClinicId: true, workDays: true, defaultClinic: { select: { name: true } }, users: { select: { id: true, email: true, isActive: true, role: true } } },
  });
  if (!imp) return null;
  return {
    id: imp.id,
    name: imp.name,
    isActive: imp.isActive,
    defaultClinicId: imp.defaultClinicId,
    defaultClinicName: imp.defaultClinic?.name ?? null,
    // Empty means no usual days (only scheduled ones).
    workDays: imp.workDays ?? [1, 2, 3, 4, 5],
    userIds: imp.users.map((u) => u.id),
    loginId: imp.users.find((u) => u.isActive && u.role === "IMPLEMENTOR" && !u.email.endsWith("@revosportal.invalid"))?.id ?? null,
  };
}

type ShiftRow = { id: string; day: string; kind: string; clinicId: string | null; hours: string | null; clinic: { name: string } | null };

/** Pure: one day's assignment from its schedule lines and the usual clinic. */
export function assignmentFor(day: Day, plan: Pick<ImplementorPlan, "defaultClinicId" | "workDays">, defaultClinicName: string | null, shifts: ShiftRow[]): DayAssignment {
  const atClinic = shifts.filter((s) => (s.kind === "on_site" || s.kind === "remote") && s.clinicId);
  const out = shifts.filter((s) => s.kind === "out");
  const base = { day, alsoAt: [] as DayAssignment["alsoAt"], hours: null as string | null, shiftIds: [...atClinic, ...out].map((s) => s.id) };
  if (atClinic.length) {
    const [first, ...rest] = atClinic;
    return {
      ...base,
      clinicId: first.clinicId,
      clinicName: first.clinic?.name ?? null,
      source: "schedule",
      hours: first.hours,
      alsoAt: rest.filter((r) => r.clinicId !== first.clinicId).map((r) => ({ clinicId: r.clinicId!, clinicName: r.clinic?.name ?? "" })),
    };
  }
  if (out.length) return { ...base, clinicId: null, clinicName: null, source: "off" };
  if (plan.defaultClinicId && plan.workDays.includes(dow(day))) {
    return { ...base, clinicId: plan.defaultClinicId, clinicName: defaultClinicName, source: "default" };
  }
  return { ...base, clinicId: null, clinicName: null, source: "none" };
}

/** A real calendar day ("2026-02-31" isn't). */
export function realDay(d: string): boolean {
  if (!/^(20\d{2}|2100)-\d{2}-\d{2}$/.test(d)) return false;
  return new Date(`${d}T12:00:00Z`).toISOString().slice(0, 10) === d;
}
const diffDays = (a: Day, b: Day) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86_400_000);

/** Each day from `from` to `to` (inclusive). */
export async function implementorAssignments(implementorId: string, from: Day, to: Day): Promise<DayAssignment[]> {
  const plan = await loadImplementorPlan(implementorId);
  if (!plan) return [];
  const shifts = await prisma.teamShift.findMany({
    where: { day: { gte: from, lte: to }, OR: [{ implementorId }, ...(plan.userIds.length ? [{ userId: { in: plan.userIds } }] : [])] },
    select: { id: true, day: true, kind: true, clinicId: true, hours: true, clinic: { select: { name: true } } },
    orderBy: [{ day: "asc" }, { createdAt: "asc" }],
  });
  const out: DayAssignment[] = [];
  const n = realDay(from) && realDay(to) ? diffDays(from, to) : -1;
  for (let i = 0; i <= Math.min(n, 400); i++) {
    const d = addDays(from, i);
    out.push(assignmentFor(d, plan, plan.defaultClinicName, shifts.filter((s) => s.day === d)));
  }
  return out;
}

export async function assignmentOn(implementorId: string, day: Day): Promise<DayAssignment | null> {
  return (await implementorAssignments(implementorId, day, day))[0] ?? null;
}

/**
 * Set where an implementor is for a range of days: a clinic, off, or back to
 * their usual clinic ("default", which removes the range's schedule lines for
 * them). Replaces the lines the range had for them; lines naming one of their
 * logins (from the team's sheet) are replaced too, so the result is exactly
 * what was asked. Returns how many days changed.
 */
export async function setImplementorDays(input: {
  implementorId: string;
  from: Day;
  to: Day;
  /** A clinic id, "off", or "default". */
  to_: string;
  hours?: string | null;
  actorId: string;
}): Promise<{ days: number; removed: number; created: number }> {
  if (!realDay(input.from) || !realDay(input.to) || input.from > input.to) throw new Error("Pick real days, the first before the last.");
  if (diffDays(input.from, input.to) > 91) throw new Error("Pick 3 months or less at a time.");
  const plan = await loadImplementorPlan(input.implementorId);
  if (!plan) throw new Error("No such implementor.");
  // Counted, never compared as text (a 5-digit year sorts before a 4-digit one).
  const days: Day[] = Array.from({ length: diffDays(input.from, input.to) + 1 }, (_, i) => addDays(input.from, i));
  const who = { OR: [{ implementorId: input.implementorId }, ...(plan.userIds.length ? [{ userId: { in: plan.userIds } }] : [])] };
  const label = plan.name;
  return prisma.$transaction(async (tx) => {
    const removed = await tx.teamShift.deleteMany({ where: { day: { in: days }, kind: { in: ["on_site", "remote", "out"] }, ...who } });
    let created = 0;
    if (input.to_ === "default" && plan.defaultClinicId) {
      // A line at their usual clinic on their work days, so a later sheet import doesn't put the old one back.
      const work = days.filter((d) => plan.workDays.includes(dow(d)));
      if (work.length) {
        const r = await tx.teamShift.createMany({
          data: work.map((day) => ({ day, kind: "on_site", userId: plan.loginId, implementorId: input.implementorId, label, clinicId: plan.defaultClinicId, createdById: input.actorId })),
        });
        created = r.count;
      }
    } else if (input.to_ !== "default") {
      const off = input.to_ === "off";
      const r = await tx.teamShift.createMany({
        data: days.map((day) => ({
          day,
          kind: off ? "out" : "on_site",
          // Their login when they have one, so the team sheet's lines for them match these.
          userId: plan.loginId,
          implementorId: input.implementorId,
          label,
          clinicId: off ? null : input.to_,
          hours: off ? null : input.hours?.trim() || null,
          createdById: input.actorId,
        })),
      });
      created = r.count;
    }
    return { days: days.length, removed: removed.count, created };
  });
}

/**
 * Give the implementor's logins the flash form for these clinics (their
 * dashboard lists the clinics they may file for). Never removes any.
 */
export async function grantFlashAccess(implementorId: string, clinicIds: string[]): Promise<number> {
  const ids = Array.from(new Set(clinicIds.filter(Boolean)));
  if (!ids.length) return 0;
  const users = await prisma.user.findMany({ where: { implementorId, role: "IMPLEMENTOR" }, select: { id: true } });
  if (!users.length) return 0;
  const r = await prisma.flashAccess.createMany({
    data: users.flatMap((u) => ids.map((clinicId) => ({ userId: u.id, clinicId }))),
    skipDuplicates: true,
  });
  return r.count;
}
