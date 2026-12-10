/**
 * The Team report: how the whole call center did, for directors.
 *
 * Pure functions (tested in team.test.ts); `team-server.ts` loads the rows.
 *  - `monthPace`: a monthly goal against the work days gone by.
 *  - `callerTotals`: each caller's tally, summed from the Dial Desk's daily
 *    tally (`dayStats`) so it matches the daily flash.
 *  - `coachingNotes`: what to talk about with a caller before they dial.
 *  - `morningReportText`: the report as plain text for Slack (no patient data).
 */
import { dayStats, type DayActivity, type DayStats } from "./queue";
import { addDays, formatDay, isWorkDay, type Day } from "./time";

/** YYYY-MM. */
export type Month = string;

export function monthOf(day: Day): Month {
  return day.slice(0, 7);
}

export function isMonth(v: unknown): v is Month {
  return typeof v === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(v);
}

export function addMonths(month: Month, n: number): Month {
  const [y, m] = month.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

/** "November 2026". */
export function formatMonth(month: Month): string {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString("en-US", { timeZone: "UTC", month: "long", year: "numeric" });
}

/** The month's calling days, by the clinic's work days. */
export function workDaysInMonth(month: Month, workDays: number[]): Day[] {
  const out: Day[] = [];
  for (let d = `${month}-01`; monthOf(d) === month; d = addDays(d, 1)) {
    if (isWorkDay(d, workDays)) out.push(d);
  }
  return out;
}

/** The last calling day before `day` (Monday's report covers Friday). */
export function previousWorkDay(day: Day, workDays: number[]): Day {
  let d = addDays(day, -1);
  for (let i = 0; i < 7 && !isWorkDay(d, workDays); i++) d = addDays(d, -1);
  return d;
}

export type PaceStatus = "none" | "hit" | "on" | "behind";

export type Pace = {
  goal: number | null;
  actual: number;
  /** Where the goal says we should be by the end of `asOf`. */
  expected: number | null;
  /** Where this rate ends the month. */
  projected: number | null;
  elapsed: number;
  total: number;
  remaining: number;
  /** A day, from tomorrow on, to still make the goal. */
  perDayNeeded: number | null;
  status: PaceStatus;
};

/** A monthly goal paced over the month's work days, through `asOf`. */
export function monthPace(input: {
  goal: number | null | undefined;
  actual: number;
  month: Month;
  asOf: Day;
  workDays: number[];
}): Pace {
  const days = workDaysInMonth(input.month, input.workDays);
  const total = days.length;
  const elapsed = days.filter((d) => d <= input.asOf).length;
  const remaining = total - elapsed;
  const goal = input.goal ?? null;
  const actual = input.actual;
  const projected = elapsed > 0 ? Math.round((actual / elapsed) * total) : null;
  if (goal === null || goal <= 0) {
    return { goal: null, actual, expected: null, projected, elapsed, total, remaining, perDayNeeded: null, status: "none" };
  }
  const expected = total > 0 ? Math.round((goal * elapsed) / total) : goal;
  let status: PaceStatus;
  if (actual >= goal) status = "hit";
  else if (actual >= expected && (projected === null || projected >= goal)) status = "on";
  else status = "behind";
  const perDayNeeded = actual >= goal ? null : remaining > 0 ? Math.ceil((goal - actual) / remaining) : null;
  return { goal, actual, expected, projected, elapsed, total, remaining, perDayNeeded, status };
}

/** Several clinics' paces as one (only clinics with a goal count). */
export function sumPaces(paces: Pace[]): Pace {
  const withGoal = paces.filter((p) => p.goal !== null);
  if (withGoal.length === 0) {
    const actual = paces.reduce((s, p) => s + p.actual, 0);
    return { goal: null, actual, expected: null, projected: null, elapsed: 0, total: 0, remaining: 0, perDayNeeded: null, status: "none" };
  }
  const sum = (f: (p: Pace) => number) => withGoal.reduce((s, p) => s + f(p), 0);
  const goal = sum((p) => p.goal!);
  const actual = sum((p) => p.actual);
  const expected = sum((p) => p.expected ?? 0);
  const projected = withGoal.some((p) => p.projected !== null) ? sum((p) => p.projected ?? p.actual) : null;
  const remaining = Math.max(...withGoal.map((p) => p.remaining));
  let status: PaceStatus;
  if (actual >= goal) status = "hit";
  else if (actual >= expected && (projected === null || projected >= goal)) status = "on";
  else status = "behind";
  const perDayNeeded = actual >= goal ? null : remaining > 0 ? Math.ceil((goal - actual) / remaining) : null;
  return {
    goal,
    actual,
    expected,
    projected,
    elapsed: Math.max(...withGoal.map((p) => p.elapsed)),
    total: Math.max(...withGoal.map((p) => p.total)),
    remaining,
    perDayNeeded,
    status,
  };
}

export type CallerTally = DayStats & { talkSeconds: number };

export const EMPTY_TALLY: CallerTally = { dials: 0, people: 0, talked: 0, booked: 0, confirms: 0, callbacks: 0, talkSeconds: 0 };

export function addTally(a: CallerTally, b: CallerTally): CallerTally {
  return {
    dials: a.dials + b.dials,
    people: a.people + b.people,
    talked: a.talked + b.talked,
    booked: a.booked + b.booked,
    confirms: a.confirms + b.confirms,
    callbacks: a.callbacks + b.callbacks,
    talkSeconds: a.talkSeconds + b.talkSeconds,
  };
}

export type TeamActivity = DayActivity & { userId: string | null; day: Day };
export type TeamCall = { userId: string | null; day: Day; talkSeconds: number };

/**
 * Each caller's tally over the given activities: the daily tally per day,
 * summed, so "people called" means the same as on the daily flash. Rows
 * without a caller (imports, the clinic's own updates) are left out.
 */
export function callerTotals(activities: TeamActivity[], calls: TeamCall[]): Map<string, CallerTally> {
  const byUserDay = new Map<string, TeamActivity[]>();
  for (const a of activities) {
    if (!a.userId) continue;
    const k = `${a.userId}|${a.day}`;
    const list = byUserDay.get(k) ?? [];
    list.push(a);
    byUserDay.set(k, list);
  }
  const out = new Map<string, CallerTally>();
  for (const [k, list] of byUserDay) {
    const userId = k.slice(0, k.indexOf("|"));
    out.set(userId, addTally(out.get(userId) ?? EMPTY_TALLY, { ...dayStats(list), talkSeconds: 0 }));
  }
  for (const c of calls) {
    if (!c.userId) continue;
    const t = out.get(c.userId) ?? EMPTY_TALLY;
    out.set(c.userId, { ...t, talkSeconds: t.talkSeconds + c.talkSeconds });
  }
  return out;
}

/** Share of people called that we spoke to. */
export function contactRate(t: { people: number; talked: number }): number | null {
  return t.people > 0 ? t.talked / t.people : null;
}

/** Bookings per conversation. */
export function bookRate(t: { talked: number; booked: number }): number | null {
  return t.talked > 0 ? t.booked / t.talked : null;
}

export function pct(r: number | null): string {
  return r === null ? "—" : `${Math.round(r * 100)}%`;
}

/** "1h 05m", "12m". */
export function talkLabel(seconds: number): string {
  const m = Math.round(seconds / 60);
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

export type CallerGoals = { dials: number | null; booked: number | null };

/** Below this sample a rate says nothing. */
const MIN_PEOPLE = 20;
const MIN_TALKED = 10;
/** A rate under this share of the team's is worth a word. */
const RATE_GAP = 0.75;

/**
 * Talking points for a caller's day, worst first. Empty means on track.
 * The team rates come from everyone's totals that day.
 */
export function coachingNotes(t: CallerTally, team: CallerTally, goals: CallerGoals): string[] {
  const notes: string[] = [];
  if (t.dials === 0) return ["No dials"];
  if (goals.dials && t.dials < goals.dials) notes.push(`${t.dials} of ${goals.dials} dials`);
  if (goals.booked && t.booked < goals.booked) notes.push(`${t.booked} of ${goals.booked} booked`);
  const cr = contactRate(t);
  const teamCr = contactRate(team);
  if (t.people >= MIN_PEOPLE && cr !== null && teamCr !== null && cr < teamCr * RATE_GAP) {
    notes.push(`Reached ${pct(cr)} of people called (team ${pct(teamCr)})`);
  }
  const br = bookRate(t);
  const teamBr = bookRate(team);
  if (t.talked >= MIN_TALKED && br !== null && teamBr !== null && br < teamBr * RATE_GAP) {
    notes.push(`Booked ${pct(br)} of conversations (team ${pct(teamBr)})`);
  }
  return notes;
}

export function paceLine(p: Pace, noun: string): string {
  if (p.goal === null) return `${p.actual} ${noun}, no goal set`;
  const base = `${p.actual} of ${p.goal} ${noun}`;
  if (p.status === "hit") return `${base} · goal hit`;
  if (p.status === "on") return `${base} · on pace${p.projected !== null ? ` for ${p.projected}` : ""}`;
  const need = p.perDayNeeded !== null ? ` · need ${p.perDayNeeded} a day for the ${p.remaining} work day${p.remaining === 1 ? "" : "s"} left` : "";
  return `${base} · behind (${p.expected} by now)${need}`;
}

export type MorningReportInput = {
  day: Day;
  month: Month;
  booked: Pace;
  showed: Pace;
  clinics: { name: string; booked: Pace; showed: Pace; dayTally: CallerTally }[];
  callers: { name: string; day: CallerTally; notes: string[] }[];
  team: CallerTally;
  url: string;
};

/** Slack's three reserved characters. */
function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** The morning report as Slack text. Counts and caller names only, never patients. */
export function morningReportText(r: MorningReportInput): string {
  const lines: string[] = [];
  lines.push(`*Call center morning report · ${formatDay(r.day)}*`);
  lines.push("");
  lines.push(`*${formatMonth(r.month)} so far*`);
  lines.push(`Booked: ${paceLine(r.booked, "consults")}`);
  lines.push(`Showed: ${paceLine(r.showed, "shows")}`);
  for (const c of r.clinics) {
    lines.push(`• ${esc(c.name)}: ${paceLine(c.booked, "booked")}`);
  }
  lines.push("");
  lines.push(`*${formatDay(r.day)} by caller*`);
  if (r.callers.length === 0) lines.push("No calls logged.");
  for (const c of r.callers) {
    const t = c.day;
    lines.push(
      `• ${esc(c.name)}: ${t.dials} dials · ${t.talked} talked to · ${t.booked} booked · ${talkLabel(t.talkSeconds)} talk` +
        (c.notes.length ? ` — ${c.notes.map(esc).join("; ")}` : " — on track"),
    );
  }
  lines.push(
    `Team: ${r.team.dials} dials · ${r.team.talked} talked to (${pct(contactRate(r.team))}) · ${r.team.booked} booked (${pct(bookRate(r.team))} of conversations)`,
  );
  lines.push("");
  lines.push(`<${r.url}|Open the Team report>`);
  return lines.join("\n");
}
