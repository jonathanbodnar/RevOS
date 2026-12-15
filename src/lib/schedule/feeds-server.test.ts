/**
 * Calendar links: what a clinic link and a person's own link hold (first
 * name and last initial, never a phone), that every fetch re-checks the
 * owner (deactivated, or lost the clinic → nothing), that personal links only
 * show clinics the person can access, and that "New link" twice leaves one
 * working link. The database is mocked; people are made up.
 */
import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { Prisma } from "@prisma/client";
import { prisma } from "../prisma";
import { isolatePrisma } from "../test-helpers/prisma";
import { createFeed, feedCalendar, hashFeedToken, isFeedToken, liveKeyOf, newFeedToken } from "./feeds-server";

const NOW = new Date("2026-12-15T16:00:00Z");
const TOKEN = newFeedToken();

let restorePrisma: () => void;
let audits: string[];
beforeEach(() => {
  restorePrisma = isolatePrisma();
  audits = [];
  mock.method(prisma.auditLog, "create", async (a: { data: { action: string } }) => {
    audits.push(a.data.action);
    return {};
  });
  mock.method(prisma.scheduleSettings, "findUnique", async () => null);
  mock.method(prisma.clinic, "findMany", async () => [
    { id: "clinic-a", name: "Frisco Body Contouring", isActive: true },
    { id: "clinic-b", name: "Youthful Magnolia", isActive: true },
  ]);
  mock.method(prisma.calendarFeed, "update", async () => ({}));
});
afterEach(() => {
  mock.restoreAll();
  restorePrisma();
});

const lead = (id: string, clinicId: string, apptAt: string) => ({ id, firstName: "jane", lastName: "doe", apptAt: new Date(apptAt), clinicId, stage: "booked", phone: "5552010001" });
const feed = (over: Record<string, unknown>) =>
  mock.method(prisma.calendarFeed, "findUnique", async () => ({ id: "feed-1", kind: "clinic", clinicId: "clinic-a", userId: "agent-1", revokedAt: null, lastFetchedAt: null, ...over }));
const owner = (over: Record<string, unknown>) =>
  mock.method(prisma.user, "findUnique", async () => ({ id: "agent-1", role: "CALL_AGENT", clinicId: null, isActive: true, implementorId: null, ...over }));

test("tokens are 43 url-safe characters and looked up only by their hash", () => {
  assert.ok(isFeedToken(TOKEN));
  assert.ok(!isFeedToken("short"));
  assert.ok(!isFeedToken(`${TOKEN.slice(0, 42)}/`));
  assert.equal(hashFeedToken(TOKEN).length, 64);
  assert.notEqual(newFeedToken(), TOKEN);
});

test("a clinic link: the clinic's consults (first name + last initial) and its team's days; no phone numbers", async () => {
  const find = feed({});
  owner({});
  mock.method(prisma.callCenterAccess, "findUnique", async () => ({ clinicId: "clinic-a" }));
  mock.method(prisma.teamShift, "findMany", async () => [
    { id: "s-1", day: "2026-12-16", kind: "on_site", label: "Imp One", hours: "9-3", tentative: false, clinic: { name: "Frisco Body Contouring" } },
  ]);
  mock.method(prisma.lead, "findMany", async () => [lead("lead-1", "clinic-a", "2026-12-16T16:00:00Z")]);
  const out = await feedCalendar(TOKEN, NOW);
  assert.ok(out);
  assert.deepEqual(find.mock.calls[0].arguments[0], { where: { tokenHash: hashFeedToken(TOKEN) } });
  assert.match(out.ics, /X-WR-CALNAME:Frisco Body Contouring · RevOS/);
  assert.match(out.ics, /SUMMARY:Consult: Jane D\./);
  assert.match(out.ics, /SUMMARY:Imp One · 9-3 at Frisco Body Contouring/);
  assert.ok(!out.ics.includes("5552010001") && !/doe/i.test(out.ics), "no phone or full last name");
  assert.deepEqual(audits, ["calendar_feed.fetch"]);
});

test("a clinic link stops working the moment its owner leaves: deactivated, or no longer at the clinic", async () => {
  feed({});
  owner({ isActive: false });
  assert.equal(await feedCalendar(TOKEN, NOW), null, "deactivated");
  owner({});
  mock.method(prisma.callCenterAccess, "findUnique", async () => null);
  assert.equal(await feedCalendar(TOKEN, NOW), null, "the agent lost the clinic");
  feed({ userId: "admin-1" });
  owner({ id: "admin-1", role: "CLINIC_ADMIN", clinicId: "clinic-b" });
  mock.method(prisma.clinicMembership, "findUnique", async () => null);
  assert.equal(await feedCalendar(TOKEN, NOW), null, "a clinic admin of another clinic");
  feed({ userId: "billing-1", kind: "user", clinicId: null });
  owner({ id: "billing-1", role: "BILLING_DEPT" });
  assert.equal(await feedCalendar(TOKEN, NOW), null, "a role that can't have links");
});

test("a person's own link: their days, consults where they work those days (only clinics they can access), and ones they booked", async () => {
  feed({ kind: "user", clinicId: null, userId: "imp-1", lastFetchedAt: NOW });
  owner({ id: "imp-1", role: "IMPLEMENTOR", implementorId: "impl-1" });
  // Their flash-report clinics: only clinic-a.
  mock.method(prisma.flashAccess, "findMany", async () => [{ clinicId: "clinic-a" }]);
  mock.method(prisma.teamShift, "findMany", async () => [
    { id: "s-1", day: "2026-12-16", kind: "on_site", label: "Imp One", hours: null, tentative: false, clinicId: "clinic-a", clinic: { name: "Frisco Body Contouring" } },
    { id: "s-2", day: "2026-12-17", kind: "on_site", label: "Imp One", hours: null, tentative: false, clinicId: "clinic-b", clinic: { name: "Youthful Magnolia" } },
    { id: "s-3", day: "2026-12-18", kind: "out", label: "Imp One", hours: null, tentative: true, clinicId: null, clinic: null },
  ]);
  const leadQueries: unknown[] = [];
  mock.method(prisma.lead, "findMany", async (a: { where: unknown }) => {
    leadQueries.push(a.where);
    return leadQueries.length === 1
      ? [lead("lead-on-day", "clinic-a", "2026-12-16T16:00:00Z"), lead("lead-other-day", "clinic-a", "2026-12-17T16:00:00Z")]
      : [lead("lead-booked", "clinic-a", "2026-12-20T15:00:00Z")];
  });
  const booked = mock.method(prisma.consultBooking, "findMany", async () => [{ leadId: "lead-booked" }]);
  const out = await feedCalendar(TOKEN, NOW);
  assert.ok(out);
  assert.match(out.ics, /consult-lead-on-day@/);
  assert.ok(!out.ics.includes("lead-other-day"), "not a day they're working there");
  assert.match(out.ics, /consult-lead-booked@/);
  assert.match(out.ics, /SUMMARY:Imp One out\?/);
  assert.deepEqual((leadQueries[0] as { clinicId: unknown }).clinicId, { in: ["clinic-a"] }, "never clinic-b's consults");
  assert.deepEqual((booked.mock.calls[0].arguments[0] as { where: { clinicId: unknown } }).where.clinicId, { in: ["clinic-a"] });
  assert.deepEqual(audits, [], "fetched within the hour: not logged again");
});

test("a provider's own link has their days and no consults (providers only see their assigned patients)", async () => {
  feed({ kind: "user", clinicId: null, userId: "pro-1" });
  owner({ id: "pro-1", role: "PROVIDER", clinicId: "clinic-a" });
  mock.method(prisma.teamShift, "findMany", async () => [
    { id: "s-1", day: "2026-12-16", kind: "on_site", label: "Pro One", hours: null, tentative: false, clinicId: "clinic-a", clinic: { name: "Frisco Body Contouring" } },
  ]);
  const leads = mock.method(prisma.lead, "findMany", async () => []);
  const out = await feedCalendar(TOKEN, NOW);
  assert.ok(out);
  assert.match(out.ics, /SUMMARY:Pro One at Frisco Body Contouring/);
  assert.equal(leads.mock.callCount(), 0);
});

test("a turned-off link or a made-up token shows nothing", async () => {
  feed({ revokedAt: NOW });
  assert.equal(await feedCalendar(TOKEN, NOW), null);
  assert.equal(await feedCalendar("not-a-token", NOW), null);
});

test("'New link' pressed twice at once: one working link per person and clinic, the clash is retried", async () => {
  const owner = { kind: "clinic" as const, userId: "admin-1", clinicId: "clinic-a" };
  assert.equal(liveKeyOf(owner), "clinic|admin-1|clinic-a");
  const revokes = mock.method(prisma.calendarFeed, "updateMany", async () => ({ count: 1 }));
  const creates = mock.method(prisma.calendarFeed, "create", async (a: { data: Record<string, unknown> }) => ({ id: "feed-2", createdAt: NOW, ...a.data }));
  let tries = 0;
  mock.method(prisma, "$transaction", async (ops: Promise<unknown>[]) => {
    const done = await Promise.all(ops);
    // The other press's link holds the live key the first time round.
    if (++tries === 1) throw new Prisma.PrismaClientKnownRequestError("Unique constraint failed on liveKey", { code: "P2002", clientVersion: "test" });
    return done;
  });
  const out = await createFeed(owner, { id: "admin-1", role: "CLINIC_ADMIN" });
  assert.equal(out.id, "feed-2");
  assert.equal(tries, 2, "retried after the clash");
  for (const c of revokes.mock.calls) {
    assert.deepEqual(c.arguments[0], { where: { liveKey: "clinic|admin-1|clinic-a" }, data: { liveKey: null, revokedAt: (c.arguments[0] as { data: { revokedAt: Date } }).data.revokedAt } });
  }
  assert.equal((creates.mock.calls.at(-1)!.arguments[0] as { data: { liveKey: string; userId: string } }).data.liveKey, "clinic|admin-1|clinic-a");
});
