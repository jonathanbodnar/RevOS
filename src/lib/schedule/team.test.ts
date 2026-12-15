/**
 * The team schedule grid: names, clinics, hours, "remote", "?", days off and
 * notes, laid out like the team's sheet. Names here are made up.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  acronym,
  guessColumnRoles,
  matchClinic,
  matchPerson,
  monthDays,
  parseClinicCell,
  parseScheduleGrid,
  shiftText,
  splitHours,
  weekStart,
  type ColumnRole,
  type Person,
} from "./team";

const people: Person[] = [
  { key: "u:ann", name: "Annabel Stone", userId: "ann", implementorId: "impl-ann" },
  { key: "u:jen", name: "Jenna Brook", userId: "jen", implementorId: null },
  { key: "u:mic", name: "Micah Hale", userId: "mic", implementorId: "impl-mic" },
  { key: "i:ray", name: "Raylee Ford", userId: null, implementorId: "ray" },
  { key: "u:lia", name: "Lia Moss", userId: "lia", implementorId: null },
];
const clinics = [
  { id: "c-sg", name: "Southern Grace MedSpa" },
  { id: "c-fbc", name: "Frisco Body Contouring" },
  { id: "c-ym", name: "Youthful Magnolia" },
  { id: "c-km", name: "Kalós & Muse" },
];

test("names: first names, short forms of one person, full names; ambiguous or unknown → null", () => {
  assert.equal(matchPerson("Annabel", people)?.key, "u:ann");
  assert.equal(matchPerson("Ann", people)?.key, "u:ann");
  assert.equal(matchPerson("jen", people)?.key, "u:jen");
  assert.equal(matchPerson("Mic", people)?.key, "u:mic");
  assert.equal(matchPerson("Raylee", people)?.key, "i:ray", "an implementor without a login still counts");
  assert.equal(matchPerson("Jenna Brook", people)?.key, "u:jen");
  assert.equal(matchPerson("Party", people), null);
  assert.equal(matchPerson("Li", people), null, "two letters is too short to guess");
  const twins = [...people, { key: "u:ann2", name: "Annabel Quinn", userId: "ann2", implementorId: null }];
  assert.equal(matchPerson("Annabel", twins), null, "two people with one first name");
  assert.equal(matchPerson("Annabel Q", twins)?.key, "u:ann2", "the last initial decides");
});

test("clinics: initials (CamelCase too), full names with accents, and the start of a name", () => {
  assert.equal(acronym("Southern Grace MedSpa"), "sgms");
  assert.equal(matchClinic("SGMS", clinics)?.id, "c-sg");
  assert.equal(matchClinic("FBC", clinics)?.id, "c-fbc");
  assert.equal(matchClinic("YM", clinics)?.id, "c-ym");
  assert.equal(matchClinic("Kalós & Muse", clinics)?.id, "c-km");
  assert.equal(matchClinic("Kalos and Muse", clinics), null);
  assert.equal(matchClinic("Frisco", clinics)?.id, "c-fbc");
  assert.equal(matchClinic("Misc", clinics), null);
});

test("hours come out of the text in the ways the sheet writes them", () => {
  assert.deepEqual(splitHours("Jenna 9-3"), { hours: "9-3", rest: "Jenna" });
  assert.deepEqual(splitHours("Jenna 4:30-6"), { hours: "4:30-6", rest: "Jenna" });
  assert.deepEqual(splitHours("Micah 1:30pm"), { hours: "1:30pm", rest: "Micah" });
  assert.deepEqual(splitHours("Mic & Jen AM"), { hours: "AM", rest: "Mic & Jen" });
  assert.deepEqual(splitHours("Annabel"), { hours: null, rest: "Annabel" });
});

test("a clinic cell: several people, remote, tentative, and parts that aren't people", () => {
  const two = parseClinicCell("Micah & Annabel 9-2", people);
  assert.deepEqual(
    two.map((e) => (e.type === "person" ? [e.person.key, e.hours, e.remote, e.tentative] : [e.type])),
    [
      ["u:mic", "9-2", false, false],
      ["u:ann", "9-2", false, false],
    ],
  );
  const three = parseClinicCell("Ann, Jen & Mic", people);
  assert.deepEqual(three.map((e) => e.type === "person" && e.person.key), ["u:ann", "u:jen", "u:mic"]);
  const remote = parseClinicCell("Annabel remote 12:30-3", people)[0];
  assert.ok(remote.type === "person" && remote.remote && remote.hours === "12:30-3");
  const maybe = parseClinicCell("Annabel?", people)[0];
  assert.ok(maybe.type === "person" && maybe.tentative);
  const event = parseClinicCell("15-min Pitch", people);
  assert.deepEqual(event, [{ type: "unknown", text: "15-min Pitch", hours: null, tentative: false }]);
  const mixed = parseClinicCell("Ann, Jen & Party 4-7", people);
  assert.equal(mixed.filter((e) => e.type === "person").length, 2);
  assert.deepEqual(mixed.at(-1), { type: "unknown", text: "Party 4-7", hours: null, tentative: false });
});

// A made-up sheet in the team's layout: date, clinic columns, Misc,
// checkboxes, then one column per person for days off.
const header = ["", "SGMS", "FBC", "YM", "Misc", "Zenoti", "AR", "Google", "Micah", "Jenna", "Lia"];
const grid = [
  header,
  ["2026-09-14", null, "Jenna", "Micah", null, null, null, null, null, null, "Lia OOTO"],
  ["2026-09-15", "Annabel remote", "Micah & Jenna 9-3", null, "Corp Pitch Prep", true, true, true, null, null, null],
  ["2026-09-16", null, "15-min Pitch", "Annabel?", null, false, false, false, "Micah OOTO", null, null],
  ["STILL CONFIRMING FROM HERE DOWN", null, null, null, null, null, null, null, null, null, null],
  ["2026-09-17", null, "Raylee", null, null, null, null, null, null, "Team OOTO", "Lia OOTO (tent)"],
  [null, null, null, "Jenna away Feb 12-15", null, null, null, null, null, null, null],
];

test("column roles are guessed: date, clinics, Misc as notes, checkboxes ignored, people's own columns", () => {
  const roles = guessColumnRoles(header, grid.slice(1), clinics, people);
  assert.deepEqual(roles, [
    { role: "date" },
    { role: "clinic", clinicId: "c-sg" },
    { role: "clinic", clinicId: "c-fbc" },
    { role: "clinic", clinicId: "c-ym" },
    { role: "notes" },
    { role: "ignore" },
    { role: "ignore" },
    { role: "ignore" },
    { role: "person", personKey: "u:mic" },
    { role: "person", personKey: "u:jen" },
    { role: "person", personKey: "u:lia" },
  ]);
});

test("the whole grid: lines per person and clinic, days off, notes, tentative rows, and what didn't match", () => {
  const roles = guessColumnRoles(header, grid.slice(1), clinics, people) as ColumnRole[];
  const out = parseScheduleGrid({ rows: grid, headerRow: 0, roles, people });
  const lines = out.shifts.map((s) => `${s.day} ${s.kind} ${s.personKey ?? "-"} ${s.clinicId ?? "-"} ${s.hours ?? "-"}${s.tentative ? " ?" : ""} [${s.label}]`);
  assert.deepEqual(lines, [
    "2026-09-14 on_site u:jen c-fbc - [Jenna Brook]",
    "2026-09-14 on_site u:mic c-ym - [Micah Hale]",
    "2026-09-14 out u:lia - - [Lia Moss]",
    "2026-09-15 remote u:ann c-sg - [Annabel Stone]",
    "2026-09-15 on_site u:mic c-fbc 9-3 [Micah Hale]",
    "2026-09-15 on_site u:jen c-fbc 9-3 [Jenna Brook]",
    "2026-09-15 note - - - [Corp Pitch Prep]",
    "2026-09-16 note - c-fbc - [15-min Pitch]",
    "2026-09-16 on_site u:ann c-ym - ? [Annabel Stone]",
    "2026-09-16 out u:mic - - [Micah Hale]",
    "2026-09-17 on_site i:ray c-fbc - ? [Raylee Ford]",
    "2026-09-17 out u:jen - - ? [Jenna Brook]",
    "2026-09-17 out u:lia - - ? [Lia Moss]",
  ]);
  assert.deepEqual(out.problems, [
    { row: 4, code: "unknown_name", detail: "15-min Pitch" },
    { row: 5, code: "tentative_from_here" },
    { row: 7, code: "no_date" },
  ]);
  assert.equal(out.firstDay, "2026-09-14");
  assert.equal(out.lastDay, "2026-09-17");
});

test("the same person twice in one clinic's cell on one day is one line", () => {
  const roles: ColumnRole[] = [{ role: "date" }, { role: "clinic", clinicId: "c-fbc" }];
  const out = parseScheduleGrid({ rows: [["d", "FBC"], ["2026-10-01", "Jenna & Jen"]], headerRow: 0, roles, people });
  assert.equal(out.shifts.length, 1);
});

test("views: weeks start Monday; a month view is whole weeks", () => {
  assert.equal(weekStart("2026-12-16"), "2026-12-14");
  assert.equal(weekStart("2026-12-20"), "2026-12-14", "Sunday belongs to the week before");
  const days = monthDays("2026-12");
  assert.equal(days[0], "2026-11-30");
  assert.equal(days.at(-1), "2027-01-03");
  assert.equal(days.length % 7, 0);
  assert.equal(shiftText({ kind: "remote", label: "Annabel Stone", hours: "12-3", tentative: true }), "Annabel Stone (remote) · 12-3?");
  assert.equal(shiftText({ kind: "out", label: "Lia Moss", hours: null, tentative: false }), "Lia Moss out");
});

test("a name in a clinic's column only matches someone allowed at that clinic (or the call center)", () => {
  const scoped: Person[] = [
    { key: "u:dana", name: "Dana Clinic", userId: "dana", implementorId: null, clinicIds: ["c-ym"] },
    { key: "u:cal", name: "Cal Center", userId: "cal", implementorId: null, clinicIds: null },
    { key: "u:bill", name: "Bill Ing", userId: "bill", implementorId: null, clinicIds: [] },
  ];
  const roles: ColumnRole[] = [{ role: "date" }, { role: "clinic", clinicId: "c-fbc" }, { role: "clinic", clinicId: "c-ym" }];
  const out = parseScheduleGrid({ rows: [["d", "FBC", "YM"], ["2026-10-01", "Dana & Cal & Bill", "Dana"]], headerRow: 0, roles, people: scoped });
  assert.deepEqual(
    out.shifts.map((s) => `${s.clinicId} ${s.kind} ${s.personKey ?? s.label}`),
    ["c-fbc on_site u:cal", "c-fbc note Dana Bill", "c-ym on_site u:dana"],
  );
  assert.deepEqual(out.problems, [{ row: 2, code: "unknown_name", detail: "Dana Bill" }]);
});
