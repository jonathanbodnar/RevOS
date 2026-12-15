/**
 * Booking a consult and reading visit notes through the Zenoti and Mindbody
 * connectors (RevOS 2.0). Built to each vendor's public API docs; fetch is
 * mocked with recorded-style responses, no request leaves the process, and
 * every id, key and person below is made up.
 */
import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { http } from "./http";
import { CrmError, type CrmBookingRequest } from "./types";
import { zenoti, ZENOTI_US_COUNTRY_CODE } from "./zenoti";
import { mindbody } from "./mindbody";
import { aestheticRecord } from "./aesthetic-record";

type Call = { url: URL; init: RequestInit };
let calls: Call[];
let replies: Response[];

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const sent = (c: Call) => JSON.parse(String(c.init.body ?? "null")) as Record<string, unknown>;
const path = (c: Call) => `${c.init.method} ${c.url.pathname}`;

beforeEach(() => {
  calls = [];
  replies = [];
  process.env.MINDBODY_API_KEY = "mb-test-key";
  process.env.MINDBODY_SOURCE_NAME = "RevOSTest";
  process.env.MINDBODY_SOURCE_PASSWORD = "not-a-real-password";
  mock.method(http, "fetch", async (url: string, init: RequestInit) => {
    calls.push({ url: new URL(url), init });
    const next = replies.shift();
    if (!next) throw new Error(`unexpected request ${url}`);
    return next;
  });
  mock.method(http, "sleep", async () => {});
});
afterEach(() => {
  mock.restoreAll();
  delete process.env.MINDBODY_API_KEY;
  delete process.env.MINDBODY_SOURCE_NAME;
  delete process.env.MINDBODY_SOURCE_PASSWORD;
});

const req: CrmBookingRequest = {
  externalId: null,
  firstName: "Test",
  lastName: "Person",
  phone: "5552010001",
  email: "test.person@example.test",
  startLocal: "2026-12-16T10:00",
  durationMinutes: 60,
  notes: "Booked by the RevOS call center (Premier Wellness).",
};
const ZCREDS = { apiKey: "zk_test", centerId: "center-1" };

test("Zenoti: find the guest by phone, then create, slot, reserve and confirm the booking", async () => {
  replies.push(
    json({ guests: [{ id: "g-9", personal_info: { mobile_phone: { number: "5552010001" } } }], error: null }),
    json({ id: "bk-1", error: null }),
    json({ slots: [{ Time: "2026-12-16T09:00:00", Available: true }, { Time: "2026-12-16T10:00:00", Available: true }], error: null }),
    json({ is_reserved: true, reservation_id: "r-1", error: null }),
    json({ is_confirmed: true, invoice: { id: "inv-1", invoice_items: [{ appointment_id: "appt-77" }] }, error: null }),
  );
  const out = await zenoti.bookAppointment!(ZCREDS, { serviceId: "svc-consult" }, req);
  assert.deepEqual(out, { externalId: "appt-77" });
  assert.deepEqual(calls.map(path), [
    "GET /v1/guests/search",
    "POST /v1/bookings",
    "GET /v1/bookings/bk-1/slots",
    "POST /v1/bookings/bk-1/slots/reserve",
    "POST /v1/bookings/bk-1/slots/confirm",
  ]);
  assert.equal(calls[0].url.searchParams.get("phone"), "5552010001");
  assert.equal(calls[0].url.searchParams.get("center_id"), "center-1");
  assert.deepEqual(sent(calls[1]), {
    center_id: "center-1",
    date: "2026-12-16",
    is_only_catalog_employees: false,
    guests: [{ id: "g-9", items: [{ item: { id: "svc-consult" } }] }],
  });
  assert.equal(calls[1].url.searchParams.get("is_double_booking_enabled"), "false");
  assert.deepEqual(sent(calls[3]), { slot_time: "2026-12-16T10:00:00" });
  assert.equal(sent(calls[4]).notes, req.notes);
  assert.equal((calls[1].init.headers as Record<string, string>).Authorization, "apikey zk_test");
});

test("Zenoti: a lead from Zenoti keeps its guest id; a new person is created as a guest with a US number", async () => {
  replies.push(json({ id: "bk-2" }), json({ slots: [{ Time: "2026-12-16T10:00:00" }] }), json({ is_reserved: true }), json({ is_confirmed: true, invoice: { id: "inv-2" } }));
  const known = await zenoti.bookAppointment!(ZCREDS, { serviceId: "svc", therapistId: "t-1" }, { ...req, externalId: "g-known" });
  assert.equal(known.externalId, "inv-2", "the invoice id when no appointment id comes back");
  assert.equal(calls[0].url.pathname, "/v1/bookings");
  assert.deepEqual((sent(calls[0]).guests as unknown[])[0], { id: "g-known", items: [{ item: { id: "svc" }, therapist: { id: "t-1" } }] });

  calls = [];
  replies.push(
    // The only guest the phone search finds has another number: not this person.
    json({ guests: [{ id: "OTHER", personal_info: { mobile_phone: { number: "5559999999" } } }] }),
    json({ id: "g-new" }),
    json({ id: "bk-3" }),
    json({ slots: [{ Time: "2026-12-16T10:00:00", Available: true }] }),
    json({ is_reserved: true }),
    json({ is_confirmed: true, invoice: { invoice_items: [{ appointment_id: "appt-3" }] } }),
  );
  await zenoti.bookAppointment!(ZCREDS, { serviceId: "svc" }, req);
  assert.deepEqual(calls.slice(0, 2).map(path), ["GET /v1/guests/search", "POST /v1/guests"], "no email search");
  assert.equal(((sent(calls[2]).guests as Record<string, unknown>[])[0]).id, "g-new", "never the other person's guest");
  assert.deepEqual(sent(calls[1]), {
    center_id: "center-1",
    personal_info: { first_name: "Test", last_name: "Person", email: req.email, mobile_phone: { country_code: ZENOTI_US_COUNTRY_CODE, number: "5552010001" } },
  });
});

test("Zenoti: a time that isn't open, a missing service, or a rejected key never books anything", async () => {
  replies.push(json({ id: "bk-4" }), json({ slots: [{ Time: "2026-12-16T10:00:00", Available: false }] }));
  await assert.rejects(zenoti.bookAppointment!(ZCREDS, { serviceId: "svc" }, { ...req, externalId: "g" }), (e: CrmError) => e.kind === "input" && /isn't open/.test(e.message));
  assert.equal(calls.length, 2, "no reserve or confirm after a closed slot");
  await assert.rejects(zenoti.bookAppointment!(ZCREDS, {}, req), (e: CrmError) => e.kind === "input" && /consult service/.test(e.message));
  replies.push(json({ message: "Unauthorized" }, 401));
  await assert.rejects(zenoti.bookAppointment!(ZCREDS, { serviceId: "svc" }, { ...req, externalId: "g" }), (e: CrmError) => e.kind === "auth");
});

test("Zenoti: booking settings list the center's services", async () => {
  replies.push(json({ services: [{ id: "svc-1", name: "Venus Bliss consult" }, { id: "svc-2", code: "FAC" }] }));
  const fields = await zenoti.bookingFields!(ZCREDS);
  assert.equal(calls[0].url.pathname, "/v1/centers/center-1/services");
  assert.deepEqual(fields[0].options, [
    { value: "svc-1", label: "Venus Bliss consult" },
    { value: "svc-2", label: "FAC" },
  ]);
  assert.equal(fields[0].required, true);
  assert.equal(fields[1].name, "therapistId");
});

test("Zenoti: a guest's notes, newest first, skipping empty ones", async () => {
  replies.push(
    json({ guests: [{ id: "g-5", personal_info: { mobile_phone: { number: "15552010001" } } }] }),
    json({
      notes: [
        { id: "n-1", note: "Older note", created_date: "2026-10-01T10:00:00", created_by: { first_name: "Pro", last_name: "Vider" } },
        { id: "n-2", note: "", created_date: "2026-10-02T10:00:00" },
        { id: "n-3", notes: "Newer note", created_on: "2026-11-01T10:00:00", created_by: { name: "Staff A" } },
      ],
    }),
  );
  const notes = await zenoti.fetchNotes!(ZCREDS, { externalId: null, phone: "5552010001", email: null, firstName: null, lastName: null }, { limit: 10 });
  assert.equal(calls[1].url.pathname, "/v1/guests/g-5/notes");
  assert.deepEqual(
    notes.map((n) => [n.externalId, n.body, n.author]),
    [
      ["n-3", "Newer note", "Staff A"],
      ["n-1", "Older note", "Pro Vider"],
    ],
  );
  replies.push(json({ guests: [] }));
  await assert.rejects(
    zenoti.fetchNotes!(ZCREDS, { externalId: null, phone: "5552010002", email: null, firstName: null, lastName: null }, { limit: 10 }),
    (e: CrmError) => e.kind === "not_found",
  );
});

test("Mindbody: find the client by phone, then AddAppointment with the clinic's location, type and provider", async () => {
  replies.push(
    json({ AccessToken: "staff-token" }),
    json({ Clients: [{ Id: "100015", MobilePhone: "(555) 201-0001" }] }),
    json({ Appointment: { Id: 987654 } }),
  );
  const out = await mindbody.bookAppointment!({ siteId: "-99" }, { locationId: "1", sessionTypeId: "12", staffId: "100000001" }, req);
  assert.deepEqual(out, { externalId: "987654" });
  assert.deepEqual(calls.map(path), ["POST /public/v6/usertoken/issue", "GET /public/v6/client/clients", "POST /public/v6/appointment/addappointment"]);
  assert.equal(calls[1].url.searchParams.get("request.searchText"), "5552010001");
  assert.deepEqual(sent(calls[2]), {
    ClientId: "100015",
    LocationId: 1,
    SessionTypeId: 12,
    StaffId: 100000001,
    StartDateTime: "2026-12-16T10:00:00",
    Notes: req.notes,
    SendEmail: false,
    ApplyPayment: false,
  });
  const h = calls[2].init.headers as Record<string, string>;
  assert.equal(h.Authorization, "Bearer staff-token");
  assert.equal(h.SiteId, "-99");
});

test("Mindbody: a new person is added as a client first; missing settings stop before any call", async () => {
  replies.push(
    json({ AccessToken: "t" }),
    // Same email (a family member), different phone: not this person.
    json({ Clients: [{ Id: "100050", MobilePhone: "5559999999", Email: req.email }] }),
    json({ Client: { Id: "100099" } }),
    json({ Appointment: { Id: 5 } }),
  );
  await mindbody.bookAppointment!({ siteId: "-99" }, { locationId: "1", sessionTypeId: "12", staffId: "7" }, req);
  assert.deepEqual(calls.map(path).slice(1, 3), ["GET /public/v6/client/clients", "POST /public/v6/client/addclient"], "one phone search, no email search");
  assert.deepEqual(sent(calls[2]), { FirstName: "Test", LastName: "Person", MobilePhone: "5552010001", Email: req.email });
  assert.equal(sent(calls[3]).ClientId, "100099");
  calls = [];
  await assert.rejects(mindbody.bookAppointment!({ siteId: "-99" }, { locationId: "1" }, req), (e: CrmError) => e.kind === "input");
  assert.equal(calls.length, 0);
});

test("Mindbody: booking settings come from locations, appointment types and staff; formula notes are the visit notes", async () => {
  replies.push(
    json({ AccessToken: "t" }),
    json({ Locations: [{ Id: 1, Name: "Main" }] }),
    json({ SessionTypes: [{ Id: 12, Name: "Consult", Type: "Appointment" }, { Id: 3, Name: "Yoga", Type: "Class" }] }),
    json({ StaffMembers: [{ Id: 7, FirstName: "Pro", LastName: "Vider" }] }),
  );
  const fields = await mindbody.bookingFields!({ siteId: "-99" });
  assert.deepEqual(
    fields.map((f) => [f.name, f.options]),
    [
      ["locationId", [{ value: "1", label: "Main" }]],
      ["sessionTypeId", [{ value: "12", label: "Consult" }]],
      ["staffId", [{ value: "7", label: "Pro Vider" }]],
    ],
  );
  calls = [];
  replies.push(
    json({ AccessToken: "t" }),
    json({ Clients: [{ Id: "100015", MobilePhone: "5552010001" }] }),
    json({ FormulaNotes: [{ Id: 11, EntryDate: "2026-10-05T12:00:00", Note: "Visit note" }, { Id: 12, EntryDate: "bad", Note: "x" }] }),
  );
  const notes = await mindbody.fetchNotes!({ siteId: "-99" }, { externalId: null, phone: "5552010001", email: null, firstName: null, lastName: null }, { limit: 50 });
  assert.equal(calls[2].url.pathname, "/public/v6/client/clientformulanotes");
  assert.equal(calls[2].url.searchParams.get("request.clientId"), "100015");
  assert.deepEqual(notes.map((n) => [n.externalId, n.body]), [["11", "Visit note"]]);
});

test("Aesthetic Record takes no bookings and gives no notes: the clinic enters bookings and uploads an export", () => {
  assert.equal(aestheticRecord.bookAppointment, undefined);
  assert.equal(aestheticRecord.fetchNotes, undefined);
});

const person = (over: Record<string, unknown> = {}) => ({ externalId: null, phone: "5552010001", email: null, firstName: null, lastName: null, ...over });

test("Zenoti notes never come from someone else: a guest whose phone doesn't match, or an email alone, finds nobody", async () => {
  // The phone search returns another person (e.g. a fuzzy match): no notes are read.
  replies.push(json({ guests: [{ id: "OTHER-PERSON", personal_info: { mobile_phone: { number: "5559999999" } } }] }));
  await assert.rejects(zenoti.fetchNotes!(ZCREDS, person({ email: "shared@example.test" }), { limit: 10 }), (e: CrmError) => e.kind === "not_found");
  assert.deepEqual(calls.map(path), ["GET /v1/guests/search"], "no email search, no notes call");
  calls = [];
  // No phone: nothing is searched at all.
  await assert.rejects(zenoti.fetchNotes!(ZCREDS, person({ phone: null, email: "shared@example.test" }), { limit: 10 }), (e: CrmError) => e.kind === "not_found");
  assert.equal(calls.length, 0);
  // Two guests share the number: refused rather than guessed.
  replies.push(
    json({
      guests: [
        { id: "g-a", personal_info: { mobile_phone: { number: "5552010001" } } },
        { id: "g-b", personal_info: { home_phone: { number: "5552010001" } } },
      ],
    }),
  );
  await assert.rejects(zenoti.fetchNotes!(ZCREDS, person(), { limit: 10 }), (e: CrmError) => e.kind === "input" && /More than one guest/.test(e.message));
});

test("Mindbody notes never come from a family member who shares the email", async () => {
  replies.push(json({ AccessToken: "t" }), json({ Clients: [{ Id: "100050", MobilePhone: "5559999999", Email: "shared@example.test" }] }));
  await assert.rejects(
    mindbody.fetchNotes!({ siteId: "-99" }, person({ email: "shared@example.test" }), { limit: 10 }),
    (e: CrmError) => e.kind === "not_found",
  );
  assert.ok(!calls.some((c) => c.url.pathname.endsWith("clientformulanotes")));
});

test("no clear answer to the call that makes the appointment is 'maybe booked'; a clear refusal isn't", async () => {
  const ok = () => [json({ id: "bk-9" }), json({ slots: [{ Time: "2026-12-16T10:00:00" }] }), json({ is_reserved: true })];
  replies.push(...ok(), json({ message: "Bad gateway" }, 502));
  await assert.rejects(zenoti.bookAppointment!(ZCREDS, { serviceId: "svc" }, { ...req, externalId: "g" }), (e: CrmError) => e.maybeBooked === true);
  replies.push(...ok(), json({ message: "Unauthorized" }, 401));
  await assert.rejects(zenoti.bookAppointment!(ZCREDS, { serviceId: "svc" }, { ...req, externalId: "g" }), (e: CrmError) => e.kind === "auth" && !e.maybeBooked);
  replies.push(json({ AccessToken: "t" }), json({ Clients: [{ Id: "100015", MobilePhone: "5552010001" }] }), json({ Error: { Code: "InternalError" } }, 500));
  await assert.rejects(
    mindbody.bookAppointment!({ siteId: "-99" }, { locationId: "1", sessionTypeId: "12", staffId: "7" }, req),
    (e: CrmError) => e.maybeBooked === true,
  );
});

test("before booking again, each CRM is checked for an appointment at that time", async () => {
  replies.push(
    json({ guests: [{ id: "g-5", personal_info: { mobile_phone: { number: "5552010001" } } }] }),
    json({
      appointments: [
        // 10:00 in UTC is 4 AM at the center: not this one.
        { appointment_id: "a-0", start_time: "2026-12-16T10:00:00", start_time_in_center: "2026-12-16T04:00:00" },
        { appointment_id: "a-1", start_time: "2026-12-16T15:00:00", start_time_in_center: "2026-12-16T09:00:00" },
        // The center time is on the service.
        { appointment_id: "a-2", start_time: "2026-12-16T16:00:00", appointment_services: [{ start_time_in_center: "2026-12-16T10:00:00" }] },
      ],
    }),
  );
  assert.equal(await zenoti.findAppointment!(ZCREDS, { serviceId: "svc" }, req), "a-2");
  assert.equal(calls[1].url.pathname, "/v1/guests/g-5/appointments");
  assert.equal(calls[1].url.searchParams.get("start_date"), "2026-12-16");
  calls = [];
  replies.push(
    json({ guests: [{ id: "g-5", personal_info: { mobile_phone: { number: "5552010001" } } }] }),
    // No center time given: the plain start time is the fallback.
    json({ appointments: [{ appointment_id: "a-3", start_time: "2026-12-16T10:00:00" }] }),
  );
  assert.equal(await zenoti.findAppointment!(ZCREDS, { serviceId: "svc" }, req), "a-3");
  calls = [];
  replies.push(
    json({ AccessToken: "t" }),
    json({ Clients: [{ Id: "100015", MobilePhone: "5552010001" }] }),
    json({
      Appointments: [
        { Id: 70, ClientId: "100099", StartDateTime: "2026-12-16T10:00:00", Status: "Booked" },
        { Id: 77, ClientId: "100015", StartDateTime: "2026-12-16T10:00:00", Status: "Booked" },
      ],
    }),
  );
  assert.equal(await mindbody.findAppointment!({ siteId: "-99" }, {}, req), "77", "never another client's appointment");
  assert.equal(calls[2].url.pathname, "/public/v6/appointment/staffappointments");
  assert.equal(calls[2].url.searchParams.get("request.clientId"), "100015", "the documented v6 parameter");
  calls = [];
  replies.push(json({ guests: [] }));
  assert.equal(await zenoti.findAppointment!(ZCREDS, {}, req), null, "a guest Zenoti doesn't have can't have the appointment");
});
