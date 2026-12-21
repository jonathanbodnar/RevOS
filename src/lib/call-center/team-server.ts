/**
 * Loads the Team report (directors' view of the whole call center) and the
 * morning report built from it. The math lives in team.ts.
 */
import { prisma } from "../prisma";
import { loadRules, type CallCenterClinic } from "./access";
import { dayStats } from "./queue";
import type { CallRulesConfig } from "./rules";
import { SHOW_OUTCOMES } from "./stages";
import {
  addTally,
  callerTotals,
  coachingNotes,
  EMPTY_TALLY,
  monthOf,
  monthPace,
  morningReportText,
  previousWorkDay,
  sumPaces,
  type CallerGoals,
  type CallerTally,
  type TeamActivity,
  type TeamCall,
} from "./team";
import { addDays, dayInTz, isWorkDay, zonedTimeToUtc, type Day } from "./time";

/** The team works Central time: "today" and "yesterday" on the Team report. */
export const TEAM_TIMEZONE = "America/Chicago";

/** Every work day any of these clinics calls on (Mon–Fri if none). */
export function teamWorkDays(rules: CallRulesConfig[]): number[] {
  const days = new Set<number>();
  for (const r of rules) for (const d of r.workDays) days.add(d);
  return days.size ? Array.from(days).sort() : [1, 2, 3, 4, 5];
}

export async function loadCallerGoals(): Promise<CallerGoals> {
  const s = await prisma.callCenterSettings.findUnique({
    where: { id: "default" },
    select: { repDailyDials: true, repDailyBooked: true },
  });
  return { dials: s?.repDailyDials ?? null, booked: s?.repDailyBooked ?? null };
}

export type TeamCaller = {
  userId: string;
  name: string;
  isAgent: boolean;
  day: CallerTally;
  /** The selected day, per clinic. */
  dayByClinic: Record<string, CallerTally>;
  month: CallerTally;
  /** Shows this month on leads this caller booked. */
  monthShowed: number;
  /** Days this month with at least one dial. */
  daysWorked: number;
  notes: string[];
};

/**
 * One day of the call center across `clinics`, with the month to date paced
 * against each clinic's goals. `dayParam` defaults to the last work day
 * before today (the morning report's day).
 */
export async function buildTeamReport(input: { clinics: CallCenterClinic[]; now: Date; dayParam?: string | null }) {
  const { clinics, now } = input;
  const ids = clinics.map((c) => c.id);
  const today = dayInTz(now, TEAM_TIMEZONE);
  const rulesList = await Promise.all(clinics.map((c) => loadRules(c.id)));
  const rulesById = new Map(clinics.map((c, i) => [c.id, rulesList[i]]));
  const workDays = teamWorkDays(rulesList);
  const defaultDay = previousWorkDay(today, workDays);
  // A clinic further east can already be on tomorrow (its Report tab asks for it).
  const latest = rulesList.map((r) => dayInTz(now, r.timezone)).reduce((a, b) => (b > a ? b : a), today);
  const p = input.dayParam;
  const day: Day = p && /^\d{4}-\d{2}-\d{2}$/.test(p) && p <= latest ? p : defaultDay;
  const month = monthOf(day);
  const monthStart = `${month}-01`;

  const [acts, goals, callerGoals] = await Promise.all([
    ids.length
      ? prisma.leadActivity.findMany({
          where: { clinicId: { in: ids }, day: { gte: monthStart, lte: day } },
          select: { clinicId: true, userId: true, leadId: true, kind: true, outcome: true, touch: true, at: true, day: true },
          orderBy: { at: "asc" },
        })
      : [],
    ids.length ? prisma.callGoal.findMany({ where: { clinicId: { in: ids }, month } }) : [],
    loadCallerGoals(),
  ]);

  // Talk time: calls that started in the month so far, in each clinic's zone.
  const tzs = Array.from(new Set(rulesList.map((r) => r.timezone)));
  const starts = tzs.map((tz) => zonedTimeToUtc(`${monthStart}T00:00`, tz)!.getTime());
  const ends = tzs.map((tz) => zonedTimeToUtc(`${addDays(day, 1)}T00:00`, tz)!.getTime());
  const callRows = ids.length
    ? await prisma.leadCall.findMany({
        where: {
          clinicId: { in: ids },
          startedAt: { gte: new Date(Math.min(...starts)), lt: new Date(Math.max(...ends)) },
          bridgedAt: { not: null },
          endedAt: { not: null },
        },
        select: { clinicId: true, userId: true, startedAt: true, bridgedAt: true, endedAt: true },
      })
    : [];
  const calls: (TeamCall & { clinicId: string })[] = callRows
    .map((c) => ({
      clinicId: c.clinicId,
      userId: c.userId,
      day: dayInTz(c.startedAt, rulesById.get(c.clinicId)?.timezone ?? TEAM_TIMEZONE),
      talkSeconds: Math.max(0, (c.endedAt!.getTime() - c.bridgedAt!.getTime()) / 1000),
    }))
    .filter((c) => c.day >= monthStart && c.day <= day);

  const dayActs = acts.filter((a) => a.day === day);
  const dayCalls = calls.filter((c) => c.day === day);
  const dayTotals = callerTotals(dayActs, dayCalls);
  const monthTotals = callerTotals(acts, calls);
  const byClinicDay = new Map(
    ids.map((id) => [id, callerTotals(dayActs.filter((a) => a.clinicId === id), dayCalls.filter((c) => c.clinicId === id))]),
  );

  // Who dialed which days (for "days worked").
  const dialDays = new Map<string, Set<Day>>();
  for (const a of acts) {
    if (!a.userId || a.kind === "mark" || a.kind === "import" || a.kind === "flash" || a.kind === "sheet" || a.kind === "sms" || a.kind === "crm" || a.kind === "inbound" || a.outcome === "note") continue;
    const s = dialDays.get(a.userId) ?? new Set<Day>();
    s.add(a.day);
    dialDays.set(a.userId, s);
  }

  const monthShowed = await showsByBooker(acts);

  // Callers: anyone who dialed this month, plus every active agent on these
  // clinics (a caller with no dials is worth seeing). A director who only
  // logs the clinic's updates isn't a caller.
  const users = ids.length
    ? await prisma.user.findMany({
        where: {
          OR: [
            { id: { in: Array.from(dialDays.keys()) } },
            { role: "CALL_AGENT", isActive: true, isCallDirector: false, callCenterAccess: { some: { clinicId: { in: ids } } } },
          ],
        },
        select: { id: true, name: true, email: true, role: true },
      })
    : [];

  const teamDay = Array.from(dayTotals.values()).reduce(addTally, EMPTY_TALLY);
  const dayIsWorkDay = isWorkDay(day, workDays);
  const callers: TeamCaller[] = users
    .map((u) => {
      const d = dayTotals.get(u.id) ?? EMPTY_TALLY;
      return {
        userId: u.id,
        name: u.name || u.email,
        isAgent: u.role === "CALL_AGENT",
        day: d,
        dayByClinic: Object.fromEntries(ids.map((id) => [id, byClinicDay.get(id)?.get(u.id) ?? EMPTY_TALLY])),
        month: monthTotals.get(u.id) ?? EMPTY_TALLY,
        monthShowed: monthShowed.get(u.id) ?? 0,
        daysWorked: dialDays.get(u.id)?.size ?? 0,
        notes: dayIsWorkDay ? coachingNotes(d, teamDay, callerGoals) : [],
      };
    })
    .sort((a, b) => b.day.booked - a.day.booked || b.day.dials - a.day.dials || a.name.localeCompare(b.name));

  const goalById = new Map(goals.map((g) => [g.clinicId, g]));
  const clinicRows = clinics.map((c) => {
    const rules = rulesById.get(c.id)!;
    const cActs = acts.filter((a) => a.clinicId === c.id);
    const g = goalById.get(c.id);
    const base = { month, asOf: day, workDays: rules.workDays };
    const dayList = dayActs.filter((a) => a.clinicId === c.id);
    const talk = dayCalls.filter((x) => x.clinicId === c.id).reduce((s, x) => s + x.talkSeconds, 0);
    return {
      id: c.id,
      name: c.name,
      booked: monthPace({ ...base, goal: g?.booked, actual: cActs.filter((a) => a.outcome === "book").length }),
      showed: monthPace({ ...base, goal: g?.showed, actual: firstShows(cActs).length }),
      dayTally: { ...dayStats(dayList), talkSeconds: talk },
    };
  });

  return {
    today,
    day,
    defaultDay,
    workDays,
    month,
    prevDay: previousWorkDay(day, workDays),
    nextDay: (() => {
      const n = addDays(day, 1);
      let d = n;
      for (let i = 0; i < 7 && !isWorkDay(d, workDays); i++) d = addDays(d, 1);
      return d <= latest ? d : null;
    })(),
    clinics: clinicRows,
    booked: sumPaces(clinicRows.map((c) => c.booked)),
    showed: sumPaces(clinicRows.map((c) => c.showed)),
    noGoal: clinicRows.filter((c) => c.booked.goal === null).map((c) => c.name),
    callers,
    team: teamDay,
    callerGoals,
  };
}

export type TeamReport = Awaited<ReturnType<typeof buildTeamReport>>;

/**
 * Each lead's first show in these activities (sorted by time): the clinic's
 * "showed" mark or a flash report's Sold / Not sold. Once per lead, so a
 * consult the clinic marked and the implementor reported counts once.
 */
function firstShows<T extends { leadId: string; outcome: string }>(acts: T[]): T[] {
  const seen = new Set<string>();
  return acts.filter((a) => SHOW_OUTCOMES.has(a.outcome) && !seen.has(a.leadId) && !!seen.add(a.leadId));
}

/**
 * Shows in these activities, credited to whoever last booked that lead
 * before the show (the booking may be from an earlier month).
 */
async function showsByBooker(acts: { leadId: string; outcome: string; at: Date }[]): Promise<Map<string, number>> {
  const shows = firstShows(acts);
  const out = new Map<string, number>();
  if (shows.length === 0) return out;
  const books = await prisma.leadActivity.findMany({
    where: { leadId: { in: Array.from(new Set(shows.map((s) => s.leadId))) }, outcome: "book", userId: { not: null } },
    select: { leadId: true, userId: true, at: true },
    orderBy: { at: "asc" },
  });
  for (const s of shows) {
    let booker: string | null = null;
    for (const b of books) if (b.leadId === s.leadId && b.at <= s.at) booker = b.userId;
    if (booker) out.set(booker, (out.get(booker) ?? 0) + 1);
  }
  return out;
}

export function appUrl(): string {
  return (process.env.NEXT_PUBLIC_APP_URL || "https://revosportal.com").replace(/\/+$/, "");
}

/** The morning report text for a built Team report. */
export function teamReportText(r: TeamReport): string {
  return morningReportText({
    day: r.day,
    month: r.month,
    booked: r.booked,
    showed: r.showed,
    clinics: r.clinics,
    // Agents with nothing logged on a day off aren't news.
    callers: r.callers.filter((c) => c.day.dials > 0 || c.isAgent),
    team: r.team,
    url: `${appUrl()}/call-center/team?day=${r.day}`,
  });
}
