import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../prisma";
import { isolatePrisma } from "../test-helpers/prisma";
import { assignmentFor, implementorAssignments, setImplementorDays } from "./assignments";
import { hashFlashToken, linkDayAllowed } from "./flash-link";

// Where an implementor is each day: their usual clinic on work days, unless
// the team schedule says otherwise. Made-up names.

const plan = { defaultClinicId: "oak", workDays: [1, 2, 3, 4, 5] };
const shift = (over: Record<string, unknown>) => ({ id: "s1", day: "2026-12-21", kind: "on_site", clinicId: "elm", hours: null, clinic: { name: "Elm Spa" }, ...over });

test("a work day with no schedule line: their usual clinic; a weekend: nowhere", () => {
  // Monday Dec 21, Saturday Dec 26.
  assert.deepEqual(
    [assignmentFor("2026-12-21", plan, "Oak Clinic", []).clinicId, assignmentFor("2026-12-21", plan, "Oak Clinic", []).source],
    ["oak", "default"],
  );
  assert.equal(assignmentFor("2026-12-26", plan, "Oak Clinic", []).source, "none");
});

test("the schedule wins: another clinic for the day, or off", () => {
  const moved = assignmentFor("2026-12-21", plan, "Oak Clinic", [shift({})]);
  assert.equal(moved.clinicId, "elm");
  assert.equal(moved.source, "schedule");
  const off = assignmentFor("2026-12-21", plan, "Oak Clinic", [shift({ kind: "out", clinicId: null, clinic: null })]);
  assert.equal(off.clinicId, null);
  assert.equal(off.source, "off");
  // A Saturday shift makes it a day at that clinic.
  assert.equal(assignmentFor("2026-12-26", plan, "Oak Clinic", [shift({ day: "2026-12-26" })]).clinicId, "elm");
});

let restorePrisma: () => void;
let shifts: Record<string, unknown>[];
beforeEach(() => {
  restorePrisma = isolatePrisma();
  shifts = [];
  mock.method(prisma.implementor, "findUnique", async () => ({
    id: "imp-1",
    name: "Sam Rivera",
    isActive: true,
    defaultClinicId: "oak",
    workDays: [1, 2, 3, 4, 5],
    defaultClinic: { name: "Oak Clinic" },
    users: [{ id: "u-1", email: "sam@example.com", isActive: true, role: "IMPLEMENTOR" }],
  }));
  mock.method(prisma.teamShift, "findMany", async () => shifts);
  mock.method(prisma, "$transaction", async (fn: (tx: typeof prisma) => Promise<unknown>) => fn(prisma));
  mock.method(prisma.teamShift, "deleteMany", async ({ where }: { where: { day: { in: string[] } } }) => {
    const before = shifts.length;
    shifts = shifts.filter((s) => !where.day.in.includes(String(s.day)));
    return { count: before - shifts.length };
  });
  mock.method(prisma.teamShift, "createMany", async ({ data }: { data: Record<string, unknown>[] }) => {
    shifts.push(...data.map((d, i) => ({ id: `n${i}`, hours: null, clinic: d.clinicId ? { name: "Elm Spa" } : null, ...d })));
    return { count: data.length };
  });
});
afterEach(() => {
  mock.restoreAll();
  restorePrisma();
});

test("moving an implementor for a few days replaces those days only; 'default' puts them back", async () => {
  await setImplementorDays({ implementorId: "imp-1", from: "2026-12-22", to: "2026-12-23", to_: "elm", actorId: "admin" });
  let days = await implementorAssignments("imp-1", "2026-12-21", "2026-12-24");
  assert.deepEqual(
    days.map((d) => `${d.day.slice(8)}:${d.clinicId}:${d.source}`),
    ["21:oak:default", "22:elm:schedule", "23:elm:schedule", "24:oak:default"],
  );
  await setImplementorDays({ implementorId: "imp-1", from: "2026-12-23", to: "2026-12-23", to_: "off", actorId: "admin" });
  days = await implementorAssignments("imp-1", "2026-12-23", "2026-12-23");
  assert.equal(days[0].source, "off");
  await setImplementorDays({ implementorId: "imp-1", from: "2026-12-22", to: "2026-12-23", to_: "default", actorId: "admin" });
  days = await implementorAssignments("imp-1", "2026-12-22", "2026-12-23");
  assert.deepEqual(days.map((d) => d.clinicId), ["oak", "oak"]);
  await assert.rejects(setImplementorDays({ implementorId: "imp-1", from: "2026-01-01", to: "2026-12-31", to_: "elm", actorId: "admin" }), /3 months/);
  // Never loops on an impossible range.
  await assert.rejects(setImplementorDays({ implementorId: "imp-1", from: "9999-12-31", to: "9999-12-31", to_: "elm", actorId: "admin" }));
  await assert.rejects(setImplementorDays({ implementorId: "imp-1", from: "2026-02-31", to: "2026-03-01", to_: "elm", actorId: "admin" }), /real days/);
  // Their login is on the rows, so the team sheet's lines for them match.
  await setImplementorDays({ implementorId: "imp-1", from: "2026-12-28", to: "2026-12-28", to_: "elm", actorId: "admin" });
  assert.equal(shifts.find((s) => s.day === "2026-12-28")!.userId, "u-1");
});

test("a flash link opens today and yesterday only; tokens are stored hashed", () => {
  assert.equal(linkDayAllowed("2026-12-21", "2026-12-21"), true);
  assert.equal(linkDayAllowed("2026-12-20", "2026-12-21"), true);
  assert.equal(linkDayAllowed("2026-12-19", "2026-12-21"), false);
  assert.equal(linkDayAllowed("2026-12-22", "2026-12-21"), false);
  assert.match(hashFlashToken("abc"), /^[0-9a-f]{64}$/);
});
