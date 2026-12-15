/**
 * Calendar links: what a clinic's and a person's calendar hold (first name
 * and last initial, never a phone), and that a wrong or turned-off token
 * shows nothing. The database is mocked; people are made up.
 */
import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../prisma";
import { isolatePrisma } from "../test-helpers/prisma";
import { feedCalendar, hashFeedToken, isFeedToken, newFeedToken } from "./feeds-server";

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
});
afterEach(() => {
  mock.restoreAll();
  restorePrisma();
});

const lead = (id: string, clinicId: string, apptAt: string) => ({ id, firstName: "jane", lastName: "doe", apptAt: new Date(apptAt), clinicId, stage: "booked", phone: "5552010001" });

test("tokens are 43 url-safe characters and looked up only by their hash", () => {
  assert.ok(isFeedToken(TOKEN));
  assert.ok(!isFeedToken("short"));
  assert.ok(!isFeedToken(`${TOKEN.slice(0, 42)}/`));
  assert.equal(hashFeedToken(TOKEN).length, 64);
  assert.notEqual(newFeedToken(), TOKEN);
});

test("a clinic's calendar: its consults (first name + last initial) and its team's days; no phone numbers", async () => {
  const find = mock.method(prisma.calendarFeed, "findUnique", async () => ({ id: "feed-1", kind: "clinic", clinicId: "clinic-a", userId: null, revokedAt: null, lastFetchedAt: null }));
  mock.method(prisma.teamShift, "findMany", async () => [
    { id: "s-1", day: "2026-12-16", kind: "on_site", label: "Imp One", hours: "9-3", tentative: false, clinic: { name: "Frisco Body Contouring" } },
  ]);
  mock.method(prisma.lead, "findMany", async () => [lead("lead-1", "clinic-a", "2026-12-16T16:00:00Z")]);
  const touch = mock.method(prisma.calendarFeed, "update", async () => ({}));
  const out = await feedCalendar(TOKEN, NOW);
  assert.ok(out);
  assert.deepEqual(find.mock.calls[0].arguments[0], { where: { tokenHash: hashFeedToken(TOKEN) } });
  assert.match(out.ics, /X-WR-CALNAME:Frisco Body Contouring · RevOS/);
  assert.match(out.ics, /SUMMARY:Consult: Jane D\./);
  assert.match(out.ics, /DTSTART:20261216T160000Z/);
  assert.match(out.ics, /SUMMARY:Imp One · 9-3 at Frisco Body Contouring/);
  assert.ok(!out.ics.includes("5552010001") && !/doe/i.test(out.ics), "no phone or full last name");
  assert.equal(touch.mock.callCount(), 1, "last fetched is recorded");
  assert.deepEqual(audits, ["calendar_feed.fetch"]);
});

test("a person's calendar: their days, the consults where they're working those days, and the ones they booked", async () => {
  mock.method(prisma.calendarFeed, "findUnique", async () => ({ id: "feed-2", kind: "user", clinicId: null, userId: "imp-1", revokedAt: null, lastFetchedAt: NOW }));
  mock.method(prisma.user, "findUnique", async () => ({ id: "imp-1", isActive: true, name: "Imp One", implementorId: "impl-1" }));
  mock.method(prisma.teamShift, "findMany", async () => [
    { id: "s-1", day: "2026-12-16", kind: "on_site", label: "Imp One", hours: null, tentative: false, clinicId: "clinic-a", clinic: { name: "Frisco Body Contouring" } },
    { id: "s-2", day: "2026-12-18", kind: "out", label: "Imp One", hours: null, tentative: true, clinicId: null, clinic: null },
  ]);
  let leadCalls = 0;
  mock.method(prisma.lead, "findMany", async () => {
    leadCalls += 1;
    // 1: consults at the clinics they work (one on their day, one on another day); 2: ones they booked.
    return leadCalls === 1
      ? [lead("lead-on-day", "clinic-a", "2026-12-16T16:00:00Z"), lead("lead-other-day", "clinic-a", "2026-12-17T16:00:00Z")]
      : [lead("lead-booked", "clinic-b", "2026-12-20T15:00:00Z")];
  });
  mock.method(prisma.consultBooking, "findMany", async () => [{ leadId: "lead-booked" }]);
  const out = await feedCalendar(TOKEN, NOW);
  assert.ok(out);
  assert.match(out.ics, /consult-lead-on-day@/);
  assert.ok(!out.ics.includes("lead-other-day"), "not a day they're working there");
  assert.match(out.ics, /consult-lead-booked@/);
  assert.match(out.ics, /SUMMARY:Imp One out\?/);
  assert.deepEqual(audits, [], "fetched within the hour: not logged again");
});

test("a turned-off link, a deactivated person, or a made-up token shows nothing", async () => {
  mock.method(prisma.calendarFeed, "findUnique", async () => ({ id: "feed-3", kind: "user", clinicId: null, userId: "u-1", revokedAt: NOW, lastFetchedAt: null }));
  assert.equal(await feedCalendar(TOKEN, NOW), null);
  mock.method(prisma.calendarFeed, "findUnique", async () => ({ id: "feed-4", kind: "user", clinicId: null, userId: "u-1", revokedAt: null, lastFetchedAt: null }));
  mock.method(prisma.user, "findUnique", async () => ({ id: "u-1", isActive: false, name: null, implementorId: null }));
  assert.equal(await feedCalendar(TOKEN, NOW), null);
  assert.equal(await feedCalendar("not-a-token", NOW), null);
});
