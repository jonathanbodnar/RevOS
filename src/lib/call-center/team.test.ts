import { test } from "node:test";
import assert from "node:assert/strict";
import {
  addMonths,
  callerTotals,
  coachingNotes,
  EMPTY_TALLY,
  monthPace,
  morningReportText,
  previousWorkDay,
  sumPaces,
  workDaysInMonth,
  type CallerTally,
  type TeamActivity,
} from "./team";

const MON_FRI = [1, 2, 3, 4, 5];
let seq = 0;
const act = (o: Partial<TeamActivity>): TeamActivity => ({
  leadId: `lead-${++seq}`,
  kind: "fresh",
  outcome: "na",
  touch: null,
  at: new Date("2026-11-10T15:00:00Z"),
  userId: "amy",
  day: "2026-11-10",
  ...o,
});
const tally = (o: Partial<CallerTally>): CallerTally => ({ ...EMPTY_TALLY, ...o });

test("work days in a month follow the clinic's calling days", () => {
  // November 2026 starts on a Sunday: 21 weekdays.
  assert.equal(workDaysInMonth("2026-11", MON_FRI).length, 21);
  // Saturdays added, Sundays never.
  assert.equal(workDaysInMonth("2026-11", [0, 1, 2, 3, 4, 5, 6]).length, 25);
});

test("the morning report covers the last work day", () => {
  assert.equal(previousWorkDay("2026-11-24", MON_FRI), "2026-11-23"); // Tue → Mon
  assert.equal(previousWorkDay("2026-11-23", MON_FRI), "2026-11-20"); // Mon → Fri
  assert.equal(previousWorkDay("2026-11-23", [1, 2, 3, 4, 5, 6]), "2026-11-21"); // Mon → Sat
});

test("month pace: on pace, behind, hit, and no goal", () => {
  // Through Tue Nov 10: 7 of 21 work days, so 70 of 210 by now.
  const base = { goal: 210, month: "2026-11", asOf: "2026-11-10", workDays: MON_FRI };
  const on = monthPace({ ...base, actual: 70 });
  assert.equal(on.elapsed, 7);
  assert.equal(on.remaining, 14);
  assert.equal(on.expected, 70);
  assert.equal(on.projected, 210);
  assert.equal(on.status, "on");

  const behind = monthPace({ ...base, actual: 60 });
  assert.equal(behind.status, "behind");
  assert.equal(behind.projected, 180);
  assert.equal(behind.perDayNeeded, 11); // 150 left over 14 days

  const hit = monthPace({ ...base, actual: 215 });
  assert.equal(hit.status, "hit");
  assert.equal(hit.perDayNeeded, null);

  const none = monthPace({ ...base, goal: null, actual: 12 });
  assert.equal(none.status, "none");
  assert.equal(none.projected, 36);
});

test("month pace before the first work day expects nothing yet", () => {
  const p = monthPace({ goal: 100, actual: 0, month: "2026-11", asOf: "2026-11-01", workDays: MON_FRI });
  assert.equal(p.elapsed, 0);
  assert.equal(p.expected, 0);
  assert.equal(p.projected, null);
  assert.equal(p.status, "on");
});

test("team pace counts only clinics with a goal", () => {
  const base = { month: "2026-11", asOf: "2026-11-10", workDays: MON_FRI };
  const total = sumPaces([
    monthPace({ ...base, goal: 210, actual: 60 }),
    monthPace({ ...base, goal: 105, actual: 40 }),
    monthPace({ ...base, goal: null, actual: 99 }),
  ]);
  assert.equal(total.goal, 315);
  assert.equal(total.actual, 100);
  assert.equal(total.expected, 105);
  assert.equal(total.status, "behind");
  assert.equal(sumPaces([monthPace({ ...base, goal: null, actual: 5 })]).status, "none");
});

test("caller totals sum each day's flash tally and skip rows with no caller", () => {
  const lead = "lead-x";
  const rows = [
    // Mon: one person dialed twice (double-dial) and booked.
    act({ leadId: lead, day: "2026-11-09", outcome: "vm" }),
    act({ leadId: lead, day: "2026-11-09", outcome: "book" }),
    // Tue: the same person again, plus a confirmation and a clinic mark.
    act({ leadId: lead, day: "2026-11-10", outcome: "cb" }),
    act({ kind: "confirm", outcome: "conf", touch: "d1" }),
    act({ kind: "mark", outcome: "showed" }),
    act({ userId: null, outcome: "book" }),
    act({ userId: "bo", outcome: "na" }),
  ];
  const t = callerTotals(rows, [
    { userId: "amy", day: "2026-11-09", talkSeconds: 300 },
    { userId: null, day: "2026-11-09", talkSeconds: 999 },
  ]);
  const amy = t.get("amy")!;
  assert.equal(amy.dials, 4);
  assert.equal(amy.people, 2); // one a day: daily uniques, summed
  assert.equal(amy.talked, 2);
  assert.equal(amy.booked, 1);
  assert.equal(amy.callbacks, 1);
  assert.equal(amy.confirms, 1);
  assert.equal(amy.talkSeconds, 300);
  assert.equal(t.get("bo")!.dials, 1);
  assert.equal(t.size, 2);
});

test("coaching notes: nothing when on track, gaps against goals and the team", () => {
  const team = tally({ dials: 600, people: 400, talked: 100, booked: 20 });
  const goals = { dials: 180, booked: 5 };
  assert.deepEqual(coachingNotes(tally({ dials: 200, people: 150, talked: 40, booked: 8 }), team, goals), []);
  assert.deepEqual(coachingNotes(EMPTY_TALLY, team, goals), ["No dials"]);
  assert.deepEqual(coachingNotes(tally({ dials: 120, people: 100, talked: 10, booked: 1 }), team, goals), [
    "120 of 180 dials",
    "1 of 5 booked",
    "Reached 10% of people called (team 25%)",
    "Booked 10% of conversations (team 20%)",
  ]);
  // Too few conversations to judge the booking rate.
  assert.deepEqual(coachingNotes(tally({ dials: 200, people: 15, talked: 5, booked: 0 }), team, { dials: null, booked: null }), []);
});

test("months roll over the year", () => {
  assert.equal(addMonths("2026-12", 1), "2027-01");
  assert.equal(addMonths("2026-01", -1), "2025-12");
});

test("the morning report text has counts and caller names only, escaped for Slack", () => {
  const base = { month: "2026-11", asOf: "2026-11-23", workDays: MON_FRI };
  const text = morningReportText({
    day: "2026-11-23",
    month: "2026-11",
    booked: monthPace({ ...base, goal: 200, actual: 150 }),
    showed: monthPace({ ...base, goal: null, actual: 40 }),
    clinics: [{ name: "Smith & Co <Dallas>", booked: monthPace({ ...base, goal: 200, actual: 150 }), showed: monthPace({ ...base, goal: null, actual: 40 }), dayTally: EMPTY_TALLY }],
    callers: [
      { name: "Amy", day: tally({ dials: 190, people: 150, talked: 30, booked: 6, talkSeconds: 4200 }), notes: [] },
      { name: "Bo", day: EMPTY_TALLY, notes: ["No dials"] },
    ],
    team: tally({ dials: 190, people: 150, talked: 30, booked: 6 }),
    url: "https://revosportal.com/call-center/team?day=2026-11-23",
  });
  assert.match(text, /Call center morning report · Mon, Nov 23/);
  // Through Mon Nov 23: 16 of 21 work days, so 152 by now.
  assert.match(text, /Booked: 150 of 200 consults · behind \(152 by now\) · need 10 a day for the 5 work days left/);
  assert.match(text, /Showed: 40 shows, no goal set/);
  assert.match(text, /Smith &amp; Co &lt;Dallas&gt;/);
  assert.match(text, /• Amy: 190 dials · 30 talked to · 6 booked · 1h 10m talk — on track/);
  assert.match(text, /• Bo: 0 dials .* — No dials/);
  assert.match(text, /Team: 190 dials · 30 talked to \(20%\) · 6 booked \(20% of conversations\)/);
  assert.match(text, /<https:\/\/revosportal\.com\/call-center\/team\?day=2026-11-23\|Open the Team report>/);
});
