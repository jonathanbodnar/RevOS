/**
 * Who can reach each RevOS 2.0 schedule route: signed out, each role, other
 * clinics, bad path params, and the token-only calendar link. Runs the real
 * route handlers with the session and database mocked.
 */
import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { NextRequest } from "next/server";
import { prisma } from "../prisma";
import { isolatePrisma } from "../test-helpers/prisma";
import { GET as shiftsGET, POST as shiftsPOST } from "../../app/api/schedule/shifts/route";
import { DELETE as shiftDELETE, PATCH as shiftPATCH } from "../../app/api/schedule/shifts/[id]/route";
import { POST as importPOST } from "../../app/api/schedule/import/route";
import { GET as importsGET } from "../../app/api/schedule/imports/route";
import { POST as importUndoPOST } from "../../app/api/schedule/imports/[id]/undo/route";
import { DELETE as feedsDELETE, GET as feedsGET, POST as feedsPOST } from "../../app/api/schedule/feeds/route";
import { GET as settingsGET, POST as settingsPOST } from "../../app/api/schedule/settings/route";
import { POST as eventsPOST } from "../../app/api/schedule/events/route";
import { GET as calendarGET } from "../../app/api/calendar/[token]/route";
import { GET as bookingsGET } from "../../app/api/call-center/[clinicId]/bookings/route";
import { POST as bookingSendPOST } from "../../app/api/call-center/[clinicId]/bookings/[bookingId]/send/route";
import { GET as bookingSettingsGET, POST as bookingSettingsPOST } from "../../app/api/call-center/[clinicId]/bookings/settings/route";
import { GET as sheetImportsGET, POST as sheetImportsPOST } from "../../app/api/call-center/[clinicId]/sheet-imports/route";
import { POST as sheetUndoPOST } from "../../app/api/call-center/[clinicId]/sheet-imports/[importId]/undo/route";
import { POST as bookingDonePOST } from "../../app/api/clinic/bookings/[id]/done/route";
import { POST as clinicNotesPOST } from "../../app/api/clinic/customers/[id]/clinic-notes/route";
import { FEED_LIMITS, newFeedToken } from "./feeds-server";

const nextAuth = createRequire(import.meta.url)("next-auth/next");
type Route = (r: NextRequest, c: never) => Promise<Response>;
const req = (method: string, body?: unknown, url = "http://localhost/api/test") =>
  new NextRequest(url, body === undefined ? { method } : { method, body: JSON.stringify(body), headers: { "content-type": "application/json" } });
const ctx = (p: Record<string, unknown>) => ({ params: Promise.resolve(p) }) as never;
const as = (role: string | null, extra: Record<string, unknown> = {}) =>
  mock.method(nextAuth, "getServerSession", async () => (role ? { user: { id: `${role.toLowerCase()}-1`, originalRole: role, effectiveClinicId: null, ...extra } } : null));

let restorePrisma: () => void;
beforeEach(() => {
  restorePrisma = isolatePrisma();
  mock.method(prisma.auditLog, "create", async () => ({}));
  mock.method(prisma.clinic, "findUnique", async () => ({ id: "clinic-a", isActive: true, name: "Clinic A" }));
  mock.method(prisma.callCenterAccess, "findUnique", async () => null);
});
afterEach(() => {
  mock.restoreAll();
  restorePrisma();
});

// [name, handler, method, params, body]
const everyRoute: [string, Route, string, Record<string, unknown>, unknown][] = [
  ["shifts GET", shiftsGET as unknown as Route, "GET", {}, undefined],
  ["shifts POST", shiftsPOST as unknown as Route, "POST", {}, {}],
  ["shift PATCH", shiftPATCH as unknown as Route, "PATCH", { id: "s-1" }, {}],
  ["shift DELETE", shiftDELETE as unknown as Route, "DELETE", { id: "s-1" }, undefined],
  ["import", importPOST as unknown as Route, "POST", {}, {}],
  ["imports", importsGET as unknown as Route, "GET", {}, undefined],
  ["import undo", importUndoPOST as unknown as Route, "POST", { id: "imp-1" }, undefined],
  ["feeds GET", feedsGET as unknown as Route, "GET", {}, undefined],
  ["feeds POST", feedsPOST as unknown as Route, "POST", {}, { kind: "user" }],
  ["feeds DELETE", feedsDELETE as unknown as Route, "DELETE", {}, { kind: "user" }],
  ["settings GET", settingsGET as unknown as Route, "GET", {}, undefined],
  ["settings POST", settingsPOST as unknown as Route, "POST", {}, {}],
  ["events", eventsPOST as unknown as Route, "POST", {}, { action: "ui.team_schedule.range" }],
  ["bookings", bookingsGET as unknown as Route, "GET", { clinicId: "clinic-a" }, undefined],
  ["booking send", bookingSendPOST as unknown as Route, "POST", { clinicId: "clinic-a", bookingId: "bk-1" }, undefined],
  ["booking settings GET", bookingSettingsGET as unknown as Route, "GET", { clinicId: "clinic-a" }, undefined],
  ["booking settings POST", bookingSettingsPOST as unknown as Route, "POST", { clinicId: "clinic-a" }, {}],
  ["sheet imports GET", sheetImportsGET as unknown as Route, "GET", { clinicId: "clinic-a" }, undefined],
  ["sheet imports POST", sheetImportsPOST as unknown as Route, "POST", { clinicId: "clinic-a" }, {}],
  ["sheet undo", sheetUndoPOST as unknown as Route, "POST", { clinicId: "clinic-a", importId: "imp-1" }, undefined],
  ["booking done", bookingDonePOST as unknown as Route, "POST", { id: "bk-1" }, undefined],
  ["clinic notes", clinicNotesPOST as unknown as Route, "POST", { id: "cust-1" }, undefined],
];

test("signed out: every schedule route says 401 before touching anything", async () => {
  as(null);
  for (const [name, route, method, params, body] of everyRoute) {
    const res = await route(req(method, body), ctx(params));
    assert.equal(res.status, 401, name);
  }
});

test("the team schedule: call center and super admins read it; nobody else does; only super admins change it", async () => {
  const schedule = ["shifts GET"];
  const adminOnly = ["shifts POST", "shift PATCH", "shift DELETE", "import", "imports", "import undo", "settings GET", "settings POST"];
  for (const role of ["CLINIC_ADMIN", "PROVIDER", "IMPLEMENTOR", "BILLING_DEPT"]) {
    as(role, { effectiveClinicId: "clinic-a" });
    for (const [name, route, method, params, body] of everyRoute.filter(([n]) => schedule.includes(n) || adminOnly.includes(n))) {
      const res = await route(req(method, body, "http://localhost/api/test?from=2026-12-14&to=2026-12-20"), ctx(params));
      assert.equal(res.status, 403, `${role} ${name}`);
    }
  }
  as("CALL_AGENT");
  for (const [name, route, method, params, body] of everyRoute.filter(([n]) => adminOnly.includes(n))) {
    const res = await route(req(method, body), ctx(params));
    assert.equal(res.status, 403, `CALL_AGENT ${name}`);
  }
  mock.method(prisma.teamShift, "findMany", async () => []);
  const ok = await shiftsGET(req("GET", undefined, "http://localhost/api/schedule/shifts?from=2026-12-14&to=2026-12-20"));
  assert.equal(ok.status, 200);
  const tooLong = await shiftsGET(req("GET", undefined, "http://localhost/api/schedule/shifts?from=2026-01-01&to=2026-12-20"));
  assert.equal(tooLong.status, 400);
});

test("call-center clinic routes: other roles 403, other clinics 404; settings and imports are super admin only", async () => {
  const clinicRoutes = everyRoute.filter(([n]) => n.startsWith("booking") && n !== "booking done").concat(everyRoute.filter(([n]) => n.startsWith("sheet")));
  as("CLINIC_ADMIN", { effectiveClinicId: "clinic-a" });
  for (const [name, route, method, params, body] of clinicRoutes) {
    assert.equal((await route(req(method, body), ctx(params)))?.status, 403, `CLINIC_ADMIN ${name}`);
  }
  as("CALL_AGENT");
  for (const [name, route, method, params, body] of clinicRoutes) {
    assert.equal((await route(req(method, body), ctx(params)))?.status, 404, `agent without the clinic: ${name}`);
  }
  mock.method(prisma.callCenterAccess, "findUnique", async () => ({ clinicId: "clinic-a" }));
  for (const [name, route, method, params, body] of clinicRoutes.filter(([n]) => n.includes("settings") || n.startsWith("sheet"))) {
    assert.equal((await route(req(method, body), ctx(params)))?.status, 403, `agent with the clinic: ${name}`);
  }
  mock.method(prisma.consultBooking, "findMany", async () => []);
  assert.equal((await bookingsGET(req("GET"), ctx({ clinicId: "clinic-a" })))?.status, 200);
  mock.method(prisma.consultBooking, "findFirst", async () => null);
  assert.equal((await bookingSendPOST(req("POST"), ctx({ clinicId: "clinic-a", bookingId: "bk-other" })))?.status, 404, "a booking from another clinic");
});

test("path params that aren't strings are refused before any lookup", async () => {
  as("SUPER_ADMIN");
  for (const bad of [{ not: "" }, ["x"], null, 123, ""]) {
    assert.equal((await shiftPATCH(req("PATCH", {}), ctx({ id: bad })))?.status, 400);
    assert.equal((await shiftDELETE(req("DELETE"), ctx({ id: bad })))?.status, 400);
    assert.equal((await importUndoPOST(req("POST"), ctx({ id: bad })))?.status, 400);
    assert.equal((await bookingsGET(req("GET"), ctx({ clinicId: bad })))?.status, 400);
    assert.equal((await sheetUndoPOST(req("POST"), ctx({ clinicId: "clinic-a", importId: bad })))?.status, 400);
  }
  as("CLINIC_ADMIN", { effectiveClinicId: "clinic-a" });
  assert.equal((await bookingDonePOST(req("POST"), ctx({ id: { not: "" } })))?.status, 400);
  assert.equal((await clinicNotesPOST(req("POST"), ctx({ id: ["x"] })))?.status, 400);
});

test("the clinic's bookings list: clinic admins only, and only their own clinic's bookings", async () => {
  for (const role of ["PROVIDER", "CALL_AGENT", "IMPLEMENTOR", "BILLING_DEPT"]) {
    as(role, { effectiveClinicId: "clinic-a" });
    assert.equal((await bookingDonePOST(req("POST"), ctx({ id: "bk-1" })))?.status, 403, role);
  }
  as("CLINIC_ADMIN");
  assert.equal((await bookingDonePOST(req("POST"), ctx({ id: "bk-1" })))?.status, 400, "no clinic on the session");
  as("CLINIC_ADMIN", { effectiveClinicId: "clinic-a" });
  const find = mock.method(prisma.consultBooking, "findFirst", async () => null);
  assert.equal((await bookingDonePOST(req("POST"), ctx({ id: "bk-other-clinic" })))?.status, 404);
  assert.deepEqual(find.mock.calls[0].arguments[0], { where: { id: "bk-other-clinic", clinicId: "clinic-a" } });
});

test("clinic notes: providers only for their assigned patients", async () => {
  as("PROVIDER", { effectiveClinicId: "clinic-a" });
  const find = mock.method(prisma.customer, "findFirst", async () => null);
  assert.equal((await clinicNotesPOST(req("POST"), ctx({ id: "cust-unassigned" })))?.status, 404);
  const where = find.mock.calls[0].arguments[0]!.where as Record<string, unknown>;
  assert.equal(where.id, "cust-unassigned");
  assert.ok(JSON.stringify(where).includes("providerAssignments"), "scoped to the provider's patients");
});

test("calendar links: each person's own; a clinic link only for that clinic's staff; roles without links refused", async () => {
  const login = (role: string, clinicId: string | null = null, isActive = true) =>
    mock.method(prisma.user, "findUnique", async () => ({ id: `${role.toLowerCase()}-1`, role, clinicId, isActive }));
  as("CALL_AGENT");
  login("CALL_AGENT");
  assert.equal((await feedsGET(req("GET", undefined, "http://localhost/api/schedule/feeds?kind=clinic&clinicId=clinic-a")))?.status, 404);
  as("CLINIC_ADMIN", { effectiveClinicId: "clinic-b" });
  login("CLINIC_ADMIN", "clinic-b");
  mock.method(prisma.clinicMembership, "findUnique", async () => null);
  assert.equal((await feedsPOST(req("POST", { kind: "clinic", clinicId: "clinic-a" })))?.status, 404);
  // A provider who is a clinic admin there only through a membership still gets one.
  mock.method(prisma.clinicMembership, "findUnique", async () => ({ role: "CLINIC_ADMIN" }));
  mock.method(prisma.calendarFeed, "findUnique", async () => null);
  as("PROVIDER", { effectiveClinicId: "clinic-a" });
  login("PROVIDER", "clinic-b");
  assert.equal((await feedsGET(req("GET", undefined, "http://localhost/api/schedule/feeds?kind=clinic&clinicId=clinic-a")))?.status, 200);
  const mine = await feedsGET(req("GET", undefined, "http://localhost/api/schedule/feeds?kind=user"));
  assert.equal(mine.status, 200);
  assert.deepEqual(await mine.json(), { data: null });
  for (const [role, active] of [["BILLING_DEPT", true], ["CALL_AGENT", false]] as const) {
    as(role);
    login(role, null, active);
    assert.equal((await feedsPOST(req("POST", { kind: "user" })))?.status, 403, `${role} active=${active}`);
  }
});

test("the calendar link needs only its token: malformed or unknown is a 404, and it's rate limited", async () => {
  assert.equal((await calendarGET(req("GET"), ctx({ token: "nope.ics" })))?.status, 404);
  const token = newFeedToken();
  mock.method(prisma.calendarFeed, "findUnique", async () => null);
  assert.equal((await calendarGET(req("GET"), ctx({ token: `${token}.ics` })))?.status, 404);
  const ip = new NextRequest("http://localhost/api/calendar/x.ics", { headers: { "x-real-ip": "203.0.113.9" } });
  let last = 0;
  for (let i = 0; i <= FEED_LIMITS.perIp.limit; i++) last = (await calendarGET(ip, ctx({ token: "bad" }))).status;
  assert.equal(last, 429);
});

test("events: only listed actions, and long digit runs are dropped from the detail", async () => {
  as("CALL_AGENT");
  assert.equal((await eventsPOST(req("POST", { action: "ui.not_a_thing" })))?.status, 400);
  const create = mock.method(prisma.auditLog, "create", async () => ({}));
  const res = await eventsPOST(req("POST", { action: "ui.team_schedule.error", detail: "Couldn't save 5552010001" }));
  assert.equal(res.status, 204);
  assert.match(String((create.mock.calls[0].arguments[0] as { data: { metadata: string } }).data.metadata), /Couldn't save #/);
});
