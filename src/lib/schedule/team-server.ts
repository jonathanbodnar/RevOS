/**
 * Server side of the team schedule (src/lib/schedule/team.ts has the rules):
 * load a range, add / change / remove a line, import the team's sheet
 * (preview first, safe to run again, undo as a batch), and who's on duty at
 * a clinic (the Daily Flash report uses it).
 */
import { z } from "zod";
import { prisma } from "../prisma";
import { logAudit } from "../audit";
import type { Day } from "../call-center/time";
import {
  DAY_RE,
  SHIFT_KINDS,
  parseScheduleGrid,
  shiftKey,
  type ColumnRole,
  type ParseProblem,
  type Person,
  type ShiftDraft,
  type ShiftKind,
} from "./team";

export type ShiftView = {
  id: string;
  day: Day;
  kind: ShiftKind;
  userId: string | null;
  implementorId: string | null;
  label: string;
  clinicId: string | null;
  clinicName: string | null;
  hours: string | null;
  tentative: boolean;
  fromImport: boolean;
};

/**
 * Everyone the schedule can name: active logins with a name, and implementors
 * without a login. Each comes with the clinics a sheet may put them at: the
 * call center (super admins, agents) and implementors without a login can be
 * anywhere; implementors at their flash-report clinics; clinic staff at their
 * own clinics; billing nowhere. A name in a clinic's column only matches
 * someone allowed there.
 */
export async function loadPeople(): Promise<Person[]> {
  const [users, implementors, memberships, flash] = await Promise.all([
    prisma.user.findMany({
      where: { isActive: true, name: { not: null } },
      select: { id: true, name: true, role: true, clinicId: true, implementorId: true, email: true },
      orderBy: { name: "asc" },
    }),
    prisma.implementor.findMany({ where: { isActive: true }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
    prisma.clinicMembership.findMany({ select: { userId: true, clinicId: true } }),
    prisma.flashAccess.findMany({ select: { userId: true, clinicId: true } }),
  ]);
  const extra = new Map<string, string[]>();
  for (const r of [...memberships, ...flash]) extra.set(r.userId, [...(extra.get(r.userId) ?? []), r.clinicId]);
  const clinicsOf = (u: (typeof users)[number]): string[] | null => {
    const role = String(u.role);
    if (role === "SUPER_ADMIN" || role === "CALL_AGENT") return null;
    if (role === "BILLING_DEPT") return [];
    return [...(u.clinicId ? [u.clinicId] : []), ...(extra.get(u.id) ?? [])];
  };
  // A flash link's sign-in-less login isn't a person on the sheet: its implementor is (any clinic).
  const real = users.filter((u) => !u.email.endsWith("@revosportal.invalid"));
  const linked = new Set(real.map((u) => u.implementorId).filter((x): x is string => !!x));
  const people: Person[] = real
    .filter((u) => (u.name ?? "").trim())
    .map((u) => ({ key: `u:${u.id}`, name: (u.name ?? "").trim(), userId: u.id, implementorId: u.implementorId, clinicIds: clinicsOf(u) }));
  for (const i of implementors) {
    if (linked.has(i.id) || !i.name.trim()) continue;
    people.push({ key: `i:${i.id}`, name: i.name.trim(), userId: null, implementorId: i.id, clinicIds: null });
  }
  return people;
}

export async function loadShifts(from: Day, to: Day, opts: { clinicIds?: string[] | null } = {}): Promise<ShiftView[]> {
  const rows = await prisma.teamShift.findMany({
    where: {
      day: { gte: from, lte: to },
      ...(opts.clinicIds ? { OR: [{ clinicId: { in: opts.clinicIds } }, { clinicId: null }] } : {}),
    },
    include: { clinic: { select: { name: true } } },
    orderBy: [{ day: "asc" }, { kind: "asc" }, { label: "asc" }],
    take: 5000,
  });
  return rows.map((r) => ({
    id: r.id,
    day: r.day,
    kind: (SHIFT_KINDS as readonly string[]).includes(r.kind) ? (r.kind as ShiftKind) : "note",
    userId: r.userId,
    implementorId: r.implementorId,
    label: r.label,
    clinicId: r.clinicId,
    clinicName: r.clinic?.name ?? null,
    hours: r.hours,
    tentative: r.tentative,
    fromImport: !!r.importId,
  }));
}

// ── Add, change, remove ──────────────────────────────────────────────────────

export const ShiftInputSchema = z.strictObject({
  day: z.string().regex(DAY_RE),
  kind: z.enum(SHIFT_KINDS),
  /** "u:<userId>" or "i:<implementorId>"; null for a note. */
  personKey: z.string().regex(/^[ui]:[A-Za-z0-9_-]{1,40}$/).nullable(),
  /** A note's text (or a name RevOS doesn't know yet). */
  label: z.string().trim().max(120).nullable(),
  clinicId: z.string().min(1).max(40).nullable(),
  hours: z.string().trim().max(20).nullable(),
  tentative: z.boolean(),
});
export type ShiftInput = z.infer<typeof ShiftInputSchema>;

type Actor = { id: string; role: string };

/** Check the input against the database and build the row's fields; an error message when it's not usable. */
async function shiftFields(input: ShiftInput): Promise<{ ok: true; data: Omit<ShiftDraft, "row" | "personKey"> } | { ok: false; error: string }> {
  let userId: string | null = null;
  let implementorId: string | null = null;
  let label = input.label?.trim() || "";
  if (input.personKey) {
    const id = input.personKey.slice(2);
    if (input.personKey.startsWith("u:")) {
      const u = await prisma.user.findUnique({ where: { id }, select: { id: true, name: true, email: true, implementorId: true } });
      if (!u) return { ok: false, error: "That person isn't in RevOS." };
      userId = u.id;
      implementorId = u.implementorId;
      label = (u.name ?? "").trim() || u.email.split("@")[0];
    } else {
      const i = await prisma.implementor.findUnique({ where: { id }, select: { id: true, name: true } });
      if (!i) return { ok: false, error: "That implementor isn't in RevOS." };
      implementorId = i.id;
      label = i.name;
    }
  }
  if (!label) return { ok: false, error: input.kind === "note" ? "Write the note." : "Pick who it's for." };
  if (input.kind !== "note" && !input.personKey && !input.label) return { ok: false, error: "Pick who it's for." };
  if ((input.kind === "on_site" || input.kind === "remote") && !input.clinicId) return { ok: false, error: "Pick the clinic." };
  if (input.clinicId) {
    const c = await prisma.clinic.findUnique({ where: { id: input.clinicId }, select: { id: true } });
    if (!c) return { ok: false, error: "That clinic isn't in RevOS." };
  }
  return {
    ok: true,
    data: {
      day: input.day,
      kind: input.kind,
      userId,
      implementorId,
      label: label.slice(0, 120),
      clinicId: input.kind === "out" ? null : input.clinicId,
      hours: input.hours?.trim() || null,
      tentative: input.tentative,
    },
  };
}

export async function createShift(input: ShiftInput, actor: Actor) {
  const f = await shiftFields(input);
  if (!f.ok) return f;
  const row = await prisma.teamShift.create({ data: { ...f.data, createdById: actor.id }, select: { id: true } });
  await logAudit({
    actorId: actor.id,
    actorRole: actor.role,
    clinicId: f.data.clinicId,
    action: "team_shift.create",
    targetType: "TeamShift",
    targetId: row.id,
    metadata: { day: f.data.day, kind: f.data.kind },
  });
  return { ok: true as const, id: row.id };
}

export async function updateShift(id: string, input: ShiftInput, actor: Actor) {
  const existing = await prisma.teamShift.findUnique({ where: { id }, select: { id: true } });
  if (!existing) return { ok: false as const, status: 404, error: "That line isn't on the schedule any more." };
  const f = await shiftFields(input);
  if (!f.ok) return { ok: false as const, status: 400, error: f.error };
  await prisma.teamShift.update({ where: { id }, data: f.data });
  await logAudit({
    actorId: actor.id,
    actorRole: actor.role,
    clinicId: f.data.clinicId,
    action: "team_shift.update",
    targetType: "TeamShift",
    targetId: id,
    metadata: { day: f.data.day, kind: f.data.kind },
  });
  return { ok: true as const };
}

export async function deleteShift(id: string, actor: Actor) {
  const existing = await prisma.teamShift.findUnique({ where: { id }, select: { id: true, day: true, kind: true, clinicId: true } });
  if (!existing) return false;
  await prisma.teamShift.delete({ where: { id } });
  await logAudit({
    actorId: actor.id,
    actorRole: actor.role,
    clinicId: existing.clinicId,
    action: "team_shift.delete",
    targetType: "TeamShift",
    targetId: id,
    metadata: { day: existing.day, kind: existing.kind },
  });
  return true;
}

// ── Who's on duty ────────────────────────────────────────────────────────────

/** The people working at a clinic on a day (on site or remote), for the flash report. */
export async function onDutyAt(clinicId: string, day: Day): Promise<{ names: string[]; userIds: string[] }> {
  const rows = await prisma.teamShift.findMany({
    where: { clinicId, day, kind: { in: ["on_site", "remote"] } },
    select: { label: true, userId: true, tentative: true, hours: true },
    orderBy: { label: "asc" },
  });
  return {
    names: rows.map((r) => `${r.label}${r.hours ? ` (${r.hours})` : ""}${r.tentative ? "?" : ""}`),
    userIds: rows.map((r) => r.userId).filter((x): x is string => !!x),
  };
}

/** The clinics a person is scheduled at on a day. */
export async function clinicsForPersonOn(userId: string, implementorId: string | null, day: Day): Promise<string[]> {
  const rows = await prisma.teamShift.findMany({
    where: {
      day,
      kind: { in: ["on_site", "remote"] },
      clinicId: { not: null },
      OR: [{ userId }, ...(implementorId ? [{ implementorId }] : [])],
    },
    select: { clinicId: true },
  });
  return Array.from(new Set(rows.map((r) => r.clinicId).filter((x): x is string => !!x)));
}

// ── Importing the team's sheet ───────────────────────────────────────────────

/** Most rows and columns one schedule import takes. */
export const MAX_SCHEDULE_ROWS = 3000;
export const MAX_SCHEDULE_COLS = 60;

const CellSchema = z.union([z.string().max(300), z.boolean(), z.null()]);

const RoleSchema = z.discriminatedUnion("role", [
  z.strictObject({ role: z.literal("date") }),
  z.strictObject({ role: z.literal("clinic"), clinicId: z.string().min(1).max(40) }),
  z.strictObject({ role: z.literal("person"), personKey: z.string().regex(/^[ui]:[A-Za-z0-9_-]{1,40}$/) }),
  z.strictObject({ role: z.literal("notes") }),
  z.strictObject({ role: z.literal("ignore") }),
]);

export const ScheduleImportSchema = z.strictObject({
  fileName: z.string().trim().min(1).max(200),
  headerRow: z.number().int().min(0).max(50),
  rows: z.array(z.array(CellSchema).max(MAX_SCHEDULE_COLS)).max(MAX_SCHEDULE_ROWS),
  roles: z.array(RoleSchema).max(MAX_SCHEDULE_COLS),
  dryRun: z.boolean(),
});
export type ScheduleImportInput = z.infer<typeof ScheduleImportSchema>;

export type ScheduleImportResult = {
  importId: string | null;
  days: { first: Day | null; last: Day | null };
  lines: number;
  created: number;
  already: number;
  /** Lines skipped because an implementor's day was set by hand (their calendar wins). */
  handSet: number;
  byKind: Record<ShiftKind, number>;
  /** Names matched to people, with how many lines each. */
  matched: { name: string; lines: number }[];
  /** Cell text that didn't match anyone (kept as notes), with how often. */
  unknown: { text: string; count: number }[];
  problems: ParseProblem[];
};

function summarize(shifts: ShiftDraft[], problems: ParseProblem[]) {
  const byKind = { on_site: 0, remote: 0, out: 0, note: 0 } as Record<ShiftKind, number>;
  const matched = new Map<string, number>();
  for (const s of shifts) {
    byKind[s.kind] += 1;
    if (s.personKey) matched.set(s.label, (matched.get(s.label) ?? 0) + 1);
  }
  const unknown = new Map<string, number>();
  for (const p of problems) if (p.code === "unknown_name" && p.detail) unknown.set(p.detail, (unknown.get(p.detail) ?? 0) + 1);
  return {
    byKind,
    matched: Array.from(matched, ([name, lines]) => ({ name, lines })).sort((a, b) => b.lines - a.lines),
    unknown: Array.from(unknown, ([text, count]) => ({ text, count })).sort((a, b) => b.count - a.count).slice(0, 50),
  };
}

/** Preview (dryRun) or import the team's sheet. Lines already on the schedule are skipped. */
export async function importSchedule(input: ScheduleImportInput, actor: Actor): Promise<{ ok: true; result: ScheduleImportResult } | { ok: false; error: string }> {
  if (!input.roles.some((r) => r.role === "date")) return { ok: false, error: "Pick the column with the dates." };
  const clinicIds = Array.from(new Set(input.roles.flatMap((r) => (r.role === "clinic" ? [r.clinicId] : []))));
  const clinics = clinicIds.length ? await prisma.clinic.findMany({ where: { id: { in: clinicIds } }, select: { id: true } }) : [];
  if (clinics.length !== clinicIds.length) return { ok: false, error: "One of the picked clinics isn't in RevOS." };
  const people = await loadPeople();
  const keys = new Set(people.map((p) => p.key));
  for (const r of input.roles) {
    if (r.role === "person" && !keys.has(r.personKey)) return { ok: false, error: "One of the picked people isn't in RevOS." };
  }

  const parsed = parseScheduleGrid({ rows: input.rows, headerRow: input.headerRow, roles: input.roles as ColumnRole[], people });
  const existing =
    parsed.firstDay && parsed.lastDay
      ? await prisma.teamShift.findMany({
          where: { day: { gte: parsed.firstDay, lte: parsed.lastDay } },
          select: { day: true, kind: true, clinicId: true, userId: true, implementorId: true, label: true, importId: true },
        })
      : [];
  const have = new Set(existing.map(shiftKey));
  // An implementor's days set by hand (their calendar, or the editor) win over the sheet for them.
  const manual = new Set(
    existing
      .filter((e) => !e.importId && !!e.implementorId && (e.kind === "on_site" || e.kind === "remote" || e.kind === "out"))
      .flatMap((e) => [e.userId ? `${e.day}|u:${e.userId}` : null, e.implementorId ? `${e.day}|i:${e.implementorId}` : null].filter((x): x is string => !!x)),
  );
  const setByHand = (s: (typeof parsed.shifts)[number]) =>
    (s.kind === "on_site" || s.kind === "remote" || s.kind === "out") &&
    ((s.userId && manual.has(`${s.day}|u:${s.userId}`)) || (s.implementorId && manual.has(`${s.day}|i:${s.implementorId}`)));
  const handSet = parsed.shifts.filter((s) => !have.has(shiftKey(s)) && setByHand(s)).length;
  const fresh = parsed.shifts.filter((s) => !have.has(shiftKey(s)) && !setByHand(s));
  const sum = summarize(parsed.shifts, parsed.problems);
  const result: ScheduleImportResult = {
    importId: null,
    days: { first: parsed.firstDay, last: parsed.lastDay },
    lines: parsed.shifts.length,
    created: fresh.length,
    already: parsed.shifts.length - fresh.length - handSet,
    handSet,
    ...sum,
    problems: parsed.problems.slice(0, 300),
  };
  if (input.dryRun) {
    await logAudit({
      actorId: actor.id,
      actorRole: actor.role,
      action: "sheet_import.preview",
      targetType: "SheetImport",
      metadata: { kind: "team_schedule", lines: result.lines, created: result.created, flagged: result.unknown.length },
    });
    return { ok: true, result };
  }

  const imp = await prisma.sheetImport.create({
    data: {
      kind: "team_schedule",
      clinicId: null,
      fileName: input.fileName,
      rowsTotal: Math.max(0, input.rows.length - input.headerRow - 1),
      created: fresh.length,
      skipped: result.already,
      flagged: parsed.problems.filter((p) => p.code === "unknown_name").length,
      report: { problems: result.problems, unknown: result.unknown, byKind: result.byKind } as object,
      createdById: actor.id,
    },
    select: { id: true },
  });
  if (fresh.length) {
    await prisma.teamShift.createMany({
      data: fresh.map((s) => ({
        day: s.day,
        kind: s.kind,
        userId: s.userId,
        implementorId: s.implementorId,
        label: s.label,
        clinicId: s.clinicId,
        hours: s.hours,
        tentative: s.tentative,
        importId: imp.id,
        createdById: actor.id,
      })),
    });
  }
  await logAudit({
    actorId: actor.id,
    actorRole: actor.role,
    action: "sheet_import.apply",
    targetType: "SheetImport",
    targetId: imp.id,
    metadata: { kind: "team_schedule", created: fresh.length, skipped: result.already, flagged: result.unknown.length, first: parsed.firstDay, last: parsed.lastDay },
  });
  return { ok: true, result: { ...result, importId: imp.id } };
}
