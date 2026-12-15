/**
 * The team schedule: who's at which clinic each day, who's out, and notes
 * (src/lib/schedule/team-server.ts loads and saves it). Pure and isomorphic.
 *
 * The team's own schedule is a Google Sheet laid out as a grid: one row per
 * day, a column per clinic (short names such as "FBC" or "YM"), a "Misc"
 * column for the day's other events, checkbox columns (Zenoti, AR, Google),
 * and a column per person for days off ("Michael OOTO"). Cells name people
 * loosely ("Amb, Jen & Mich", "Michael & Amber 9-2", "Amber remote 12-3",
 * "Amber?"). parseScheduleGrid turns that grid into schedule lines, matching
 * names to RevOS logins; anything it can't match is flagged, never dropped.
 */
import { parseDateCell, cellText, type Cell, type Grid } from "../call-center/import";
import { addDays, type Day } from "../call-center/time";

/** The schedule is kept in Central time, like the team's sheet. */
export const SCHEDULE_TIMEZONE = "America/Chicago";

export const SHIFT_KINDS = ["on_site", "remote", "out", "note"] as const;
export type ShiftKind = (typeof SHIFT_KINDS)[number];

export const SHIFT_KIND_LABEL: Record<ShiftKind, string> = {
  on_site: "At the clinic",
  remote: "Remote",
  out: "Out of office",
  note: "Note",
};

export function isShiftKind(v: unknown): v is ShiftKind {
  return typeof v === "string" && (SHIFT_KINDS as readonly string[]).includes(v);
}

export const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Someone RevOS knows: a login, or an implementor without one. `clinicIds`: the clinics they may be scheduled at by the sheet (null: any, e.g. the call center). */
export type Person = { key: string; name: string; userId: string | null; implementorId: string | null; clinicIds?: string[] | null };

/** A schedule line before it's saved. */
export type ShiftDraft = {
  day: Day;
  kind: ShiftKind;
  personKey: string | null;
  userId: string | null;
  implementorId: string | null;
  /** The name as written, or the note's text. */
  label: string;
  clinicId: string | null;
  hours: string | null;
  tentative: boolean;
  /** The sheet row (1-based), for the match report. */
  row: number;
};

/** Lowercase letters and digits only, accents removed ("Kalós & Muse" → "kalosmuse"). */
export function normKey(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

function firstName(name: string): string {
  return normKey(name.trim().split(/\s+/)[0] ?? "");
}

/**
 * The one person a written name means: an exact first name, a full name, or
 * a short form of exactly one person's first name ("Amb", "Jen", "Mich",
 * 3 letters or more). Null when nobody or more than one person fits.
 */
export function matchPerson(written: string, people: Person[]): Person | null {
  const words = written.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return null;
  const full = normKey(words.join(" "));
  if (words.length >= 2) {
    const byFull = people.filter((p) => normKey(p.name) === full);
    if (byFull.length === 1) return byFull[0];
  }
  const w = normKey(words[0]);
  if (!w) return null;
  const exact = people.filter((p) => firstName(p.name) === w);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) {
    // Two logins with one first name: the last name (or its initial) decides.
    if (words.length >= 2) {
      const second = normKey(words[1]);
      const narrowed = exact.filter((p) => {
        const last = normKey(p.name.trim().split(/\s+/).slice(1).join(" "));
        return second && last.startsWith(second);
      });
      if (narrowed.length === 1) return narrowed[0];
    }
    return null;
  }
  if (w.length < 3) return null;
  const prefix = people.filter((p) => firstName(p.name).startsWith(w));
  return prefix.length === 1 ? prefix[0] : null;
}

/** Letters of each word, CamelCase split too: "Southern Grace MedSpa" → "sgms". */
export function acronym(name: string): string {
  return name
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .split(/[^A-Za-z0-9À-ɏ]+/)
    .filter(Boolean)
    .map((w) => normKey(w)[0] ?? "")
    .join("");
}

/** The clinic a column title means (full name, start of the name, or its initials). */
export function matchClinic<T extends { id: string; name: string }>(title: string, clinics: T[]): T | null {
  const t = normKey(title);
  if (!t) return null;
  const exact = clinics.filter((c) => normKey(c.name) === t);
  if (exact.length === 1) return exact[0];
  const initials = clinics.filter((c) => acronym(c.name) === t);
  if (initials.length === 1) return initials[0];
  if (t.length >= 4) {
    const starts = clinics.filter((c) => normKey(c.name).startsWith(t) || t.startsWith(normKey(c.name)));
    if (starts.length === 1) return starts[0];
  }
  return null;
}

// ── Column roles ─────────────────────────────────────────────────────────────

export type ColumnRole =
  | { role: "date" }
  | { role: "clinic"; clinicId: string }
  /** A person's own column: "Michael OOTO" marks them out that day. */
  | { role: "person"; personKey: string }
  /** The day's other events ("Misc"). */
  | { role: "notes" }
  | { role: "ignore" };

const IGNORE_TITLES = /^(zenoti|ar|aesthetic ?record|google|calendar|done|entered|checked)$/i;
const NOTE_TITLES = /^(misc|miscellaneous|notes?|other|events?)$/i;

/** Guess each column's role from its title and its cells. */
export function guessColumnRoles(
  headers: string[],
  data: Grid,
  clinics: { id: string; name: string }[],
  people: Person[],
): ColumnRole[] {
  const roles: ColumnRole[] = headers.map(() => ({ role: "ignore" }));
  // The date column: the first one whose cells are mostly dates.
  let dateCol = -1;
  for (let c = 0; c < headers.length && dateCol < 0; c++) {
    const cells = data.map((r) => r[c]).filter((v) => cellText(v) !== "");
    const dates = cells.filter((v) => parseDateCell(v as Cell)).length;
    if (cells.length && dates / cells.length >= 0.6) dateCol = c;
  }
  if (dateCol >= 0) roles[dateCol] = { role: "date" };
  headers.forEach((h, c) => {
    if (c === dateCol) return;
    const title = h.trim();
    if (!title || IGNORE_TITLES.test(title)) return;
    // Checkbox columns hold only true/false.
    const cells = data.map((r) => r[c]).filter((v) => v !== null && v !== undefined && v !== "");
    if (cells.length && cells.every((v) => typeof v === "boolean")) return;
    if (NOTE_TITLES.test(title)) {
      roles[c] = { role: "notes" };
      return;
    }
    const clinic = matchClinic(title, clinics);
    if (clinic) {
      roles[c] = { role: "clinic", clinicId: clinic.id };
      return;
    }
    const person = matchPerson(title, people);
    if (person && title.split(/\s+/).length <= 2) roles[c] = { role: "person", personKey: person.key };
  });
  return roles;
}

// ── Cells ────────────────────────────────────────────────────────────────────

const TIME = String.raw`\d{1,2}(?::\d{2})?\s*(?:am|pm|a|p)?`;
const HOURS_RE = new RegExp(String.raw`(?:^|\s)(${TIME}\s*-\s*${TIME}|\d{1,2}(?::\d{2})?\s*(?:am|pm)|\b(?:AM|PM)\b)(?=\s|$|[,&?])`, "i");
const TENTATIVE_RE = /\?|\(tent(?:ative)?\.?\)|\btent(?:ative)?\b/i;
const OUT_RE = /\b(ooto|ooo|out|off|pto|vacation|holiday)\b/i;

/** Hours written in a cell ("9-3", "4:30-6", "1:30pm", "AM"), and the text without them. */
export function splitHours(text: string): { hours: string | null; rest: string } {
  const m = HOURS_RE.exec(text);
  if (!m) return { hours: null, rest: text.trim() };
  const hours = m[1].replace(/\s+/g, "");
  return { hours, rest: (text.slice(0, m.index) + " " + text.slice(m.index + m[0].length)).replace(/\s+/g, " ").trim() };
}

export type CellEntry =
  | { type: "person"; person: Person; remote: boolean; hours: string | null; tentative: boolean; written: string }
  | { type: "unknown"; text: string; hours: string | null; tentative: boolean };

/**
 * Read one clinic cell: the people it names, with hours, "remote" and "?".
 * Parts that aren't a person ("15-min Pitch", "Party") come back as unknown.
 */
export function parseClinicCell(raw: string, people: Person[]): CellEntry[] {
  const text = raw.replace(/\s+/g, " ").trim();
  if (!text) return [];
  const tentative = TENTATIVE_RE.test(text);
  const remote = /\bremote\b/i.test(text);
  const { hours, rest } = splitHours(text.replace(TENTATIVE_RE, " ").replace(/\bremote\b/gi, " "));
  const parts = rest
    .split(/,|&|\+|\/|\band\b/i)
    .map((p) => p.trim())
    .filter(Boolean);
  const out: CellEntry[] = [];
  const unknown: string[] = [];
  for (const part of parts) {
    const person = matchPerson(part, people);
    if (person) out.push({ type: "person", person, remote, hours, tentative, written: part });
    else unknown.push(part);
  }
  if (!out.length) return [{ type: "unknown", text, hours: null, tentative }];
  if (unknown.length) out.push({ type: "unknown", text: unknown.join(" ") + (hours ? ` ${hours}` : ""), hours: null, tentative });
  return out;
}

// ── The whole grid ───────────────────────────────────────────────────────────

export type ParseProblem = {
  row: number;
  code: "no_date" | "unknown_name" | "tentative_from_here";
  /** The cell text that didn't match (staff names and events, never patient data). */
  detail?: string;
};

export type ParsedSchedule = { shifts: ShiftDraft[]; problems: ParseProblem[]; firstDay: Day | null; lastDay: Day | null };

/** A row like "STILL CONFIRMING FROM HERE DOWN": everything below it is tentative. */
const CONFIRMING_RE = /confirm|tentative|tbd/i;

/**
 * The schedule lines in a grid. `headerRow` is the sheet row index of the
 * titles; rows below it are days. Row numbers in the result are 1-based, as
 * the sheet shows them.
 */
export function parseScheduleGrid(input: {
  rows: Grid;
  headerRow: number;
  roles: ColumnRole[];
  people: Person[];
}): ParsedSchedule {
  const { rows, headerRow, roles, people } = input;
  const byKey = new Map(people.map((p) => [p.key, p]));
  // A name in a clinic's column only matches someone who can work at that clinic.
  const atClinic = new Map<string, Person[]>();
  const peopleAt = (clinicId: string) => {
    if (!atClinic.has(clinicId)) atClinic.set(clinicId, people.filter((p) => !p.clinicIds || p.clinicIds.includes(clinicId)));
    return atClinic.get(clinicId)!;
  };
  const dateCol = roles.findIndex((r) => r.role === "date");
  const shifts: ShiftDraft[] = [];
  const problems: ParseProblem[] = [];
  let tentativeFromHere = false;
  let firstDay: Day | null = null;
  let lastDay: Day | null = null;

  for (let i = headerRow + 1; i < rows.length; i++) {
    const r = rows[i] ?? [];
    const rowNumber = i + 1;
    const filled = r.some((c) => cellText(c as Cell) !== "" && typeof c !== "boolean");
    if (!filled) continue;
    const parsed = dateCol >= 0 ? parseDateCell(r[dateCol] as Cell) : null;
    if (!parsed) {
      const first = cellText(r.find((c) => cellText(c as Cell) !== "") as Cell);
      if (CONFIRMING_RE.test(first)) {
        tentativeFromHere = true;
        problems.push({ row: rowNumber, code: "tentative_from_here" });
      } else {
        problems.push({ row: rowNumber, code: "no_date" });
      }
      continue;
    }
    const day = parsed.day;
    if (!firstDay || day < firstDay) firstDay = day;
    if (!lastDay || day > lastDay) lastDay = day;

    roles.forEach((role, c) => {
      const raw = r[c];
      if (typeof raw === "boolean") return;
      const text = cellText(raw as Cell).replace(/\s+/g, " ").trim();
      if (!text) return;
      if (role.role === "clinic") {
        for (const e of parseClinicCell(text, peopleAt(role.clinicId))) {
          if (e.type === "person") {
            shifts.push({
              day,
              kind: e.remote ? "remote" : "on_site",
              personKey: e.person.key,
              userId: e.person.userId,
              implementorId: e.person.implementorId,
              label: e.person.name,
              clinicId: role.clinicId,
              hours: e.hours,
              tentative: e.tentative || tentativeFromHere,
              row: rowNumber,
            });
          } else {
            shifts.push({
              day,
              kind: "note",
              personKey: null,
              userId: null,
              implementorId: null,
              label: e.text.slice(0, 120),
              clinicId: role.clinicId,
              hours: null,
              tentative: e.tentative || tentativeFromHere,
              row: rowNumber,
            });
            problems.push({ row: rowNumber, code: "unknown_name", detail: e.text.slice(0, 60) });
          }
        }
      } else if (role.role === "person") {
        const person = byKey.get(role.personKey);
        if (!person) return;
        const tentative = TENTATIVE_RE.test(text) || tentativeFromHere;
        shifts.push({
          day,
          kind: OUT_RE.test(text) ? "out" : "note",
          personKey: person.key,
          userId: person.userId,
          implementorId: person.implementorId,
          label: OUT_RE.test(text) ? person.name : text.slice(0, 120),
          clinicId: null,
          hours: null,
          tentative,
          row: rowNumber,
        });
      } else if (role.role === "notes") {
        shifts.push({
          day,
          kind: "note",
          personKey: null,
          userId: null,
          implementorId: null,
          label: text.slice(0, 120),
          clinicId: null,
          hours: null,
          tentative: TENTATIVE_RE.test(text) || tentativeFromHere,
          row: rowNumber,
        });
      }
    });
  }
  return { shifts: dedupeShifts(shifts), problems, firstDay, lastDay };
}

/** The same line twice (two cells naming one person at one clinic) is kept once. */
export function shiftKey(s: { day: string; kind: string; clinicId: string | null; userId: string | null; implementorId: string | null; label: string }): string {
  const who = s.userId ? `u:${s.userId}` : s.implementorId ? `i:${s.implementorId}` : `t:${normKey(s.label)}`;
  return `${s.day}|${s.kind}|${s.clinicId ?? ""}|${who}`;
}

function dedupeShifts(shifts: ShiftDraft[]): ShiftDraft[] {
  const seen = new Set<string>();
  return shifts.filter((s) => {
    const k = shiftKey(s);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

// ── Views ────────────────────────────────────────────────────────────────────

/** Monday of the week a day falls in. */
export function weekStart(day: Day): Day {
  const dow = new Date(`${day}T12:00:00Z`).getUTCDay();
  return addDays(day, dow === 0 ? -6 : 1 - dow);
}

/** The days a month view shows: whole weeks, Monday first. */
export function monthDays(month: string): Day[] {
  const first = `${month}-01`;
  const start = weekStart(first);
  const next = new Date(`${first}T12:00:00Z`);
  next.setUTCMonth(next.getUTCMonth() + 1);
  const lastOfMonth = addDays(next.toISOString().slice(0, 10), -1);
  const end = addDays(weekStart(lastOfMonth), 6);
  const out: Day[] = [];
  for (let d = start; d <= end; d = addDays(d, 1)) out.push(d);
  return out;
}

/** "Jenessa · 9-3?" for a line on the schedule. */
export function shiftText(s: { kind: string; label: string; hours: string | null; tentative: boolean }): string {
  const base = s.kind === "out" ? `${s.label} out` : s.kind === "remote" ? `${s.label} (remote)` : s.label;
  return `${base}${s.hours ? ` · ${s.hours}` : ""}${s.tentative ? "?" : ""}`;
}
