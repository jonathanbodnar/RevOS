/**
 * Desk bookings → the clinic's CRM: what each desk result records, when RevOS
 * sends it, what a send records, and the clinic's "Entered in CRM". The
 * database and the CRM are mocked; ids are made up.
 */
import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../prisma";
import { isolatePrisma } from "../test-helpers/prisma";
import { encryptField } from "../encryption";
import { zenoti } from "../crm/zenoti";
import type { CrmBookingRequest } from "../crm/types";
import { CrmError } from "../crm/types";
import { bookingsAfterChange, bookingsToEnter, markDone, sendBooking } from "./bookings-server";

const NOW = new Date("2026-12-15T16:00:00Z");
const APPT = new Date("2026-12-16T16:00:00Z");
const LATER = new Date("2026-12-17T16:00:00Z");

let restorePrisma: () => void;
let audits: { action: string; metadata?: string }[];
beforeEach(() => {
  restorePrisma = isolatePrisma();
  audits = [];
  mock.method(prisma.auditLog, "create", async (a: { data: { action: string; metadata?: string } }) => {
    audits.push(a.data);
    return {};
  });
  mock.method(prisma.callRules, "findUnique", async () => ({ ...rulesRow }));
  mock.method(console, "error", () => {});
});
afterEach(() => {
  mock.restoreAll();
  restorePrisma();
});

const rulesRow = {
  clinicId: "clinic-a",
  timezone: "America/Chicago",
  dailyTarget: 200,
  maxAttempts: 4,
  spacingDays: 1,
  workDays: [1, 2, 3, 4, 5],
  freshDays: [2, 3, 4, 5],
  freshFloor: 40,
  callStartMinute: 540,
  callEndMinute: 1140,
  maxCallsPer24h: 3,
  doubleDial: true,
  rebookAttempts: 3,
  recycleDays: 0,
  confirm48h: true,
  confirm24h: true,
  confirmDayOf: true,
  ringSeconds: 25,
  skipVoicemail: false,
  autoDialConsentOnly: true,
  updatedById: null,
  updatedAt: NOW,
};

/** The clinic's CRM row: connected Zenoti, bookings on or off. */
function integration(bookingsEnabled: boolean | null) {
  mock.method(prisma.clinicIntegration, "findFirst", async () =>
    bookingsEnabled === null
      ? null
      : {
          id: "int-1",
          provider: "zenoti",
          credentials: encryptField(JSON.stringify({ apiKey: "zk_test", centerId: "center-1" })),
          bookingsEnabled,
          bookingConfig: { serviceId: "svc-1" },
        },
  );
}

const change = { clinicId: "clinic-a", leadId: "lead-1", userId: "agent-1", userRole: "CALL_AGENT", now: NOW };

test("a new booking with no CRM connected goes straight onto the clinic's list", async () => {
  integration(null);
  mock.method(prisma.consultBooking, "findFirst", async () => null);
  const create = mock.method(prisma.consultBooking, "create", async (a: { data: Record<string, unknown> }) => ({ id: "bk-1", crmStatus: a.data.crmStatus }));
  const send = await bookingsAfterChange({ ...change, apptBefore: null, apptAfter: APPT });
  assert.equal(send, null);
  const data = create.mock.calls[0].arguments[0]!.data;
  assert.deepEqual([data.crmStatus, data.crmProvider, data.source, data.bookedById, data.apptAt], ["to_enter", null, "desk", "agent-1", APPT]);
  assert.deepEqual(audits.map((a) => a.action), ["crm.booking.to_enter"]);
  assert.match(audits[0].metadata ?? "", /"reason":"no_crm"/);
});

test("a new booking for a CRM with bookings on is queued to send", async () => {
  integration(true);
  mock.method(prisma.consultBooking, "findFirst", async () => null);
  const create = mock.method(prisma.consultBooking, "create", async () => ({ id: "bk-2", crmStatus: "pending" }));
  const send = await bookingsAfterChange({ ...change, apptBefore: null, apptAfter: APPT });
  assert.equal(send, "bk-2");
  assert.equal(create.mock.calls[0].arguments[0]!.data.crmStatus, "pending");
  assert.equal(create.mock.calls[0].arguments[0]!.data.crmProvider, "zenoti");
});

test("bookings turned off: Zenoti is connected but the booking goes on the list", async () => {
  integration(false);
  mock.method(prisma.consultBooking, "findFirst", async () => null);
  const create = mock.method(prisma.consultBooking, "create", async () => ({ id: "bk-3", crmStatus: "to_enter" }));
  assert.equal(await bookingsAfterChange({ ...change, apptBefore: null, apptAfter: APPT }), null);
  assert.equal(create.mock.calls[0].arguments[0]!.data.crmStatus, "to_enter");
  assert.match(audits[0].metadata ?? "", /"reason":"bookings_off"/);
});

test("moved after it reached the CRM: the clinic is asked to change it; cancelled: to cancel it", async () => {
  const active = { id: "bk-4", crmStatus: "sent", apptAt: APPT, updatedAt: NOW };
  mock.method(prisma.consultBooking, "findFirst", async () => active);
  const update = mock.method(prisma.consultBooking, "update", async () => ({}));
  assert.equal(await bookingsAfterChange({ ...change, apptBefore: APPT, apptAfter: LATER }), null);
  assert.deepEqual(update.mock.calls[0].arguments[0]!.data, { apptAt: LATER, changedAt: NOW });
  assert.equal(await bookingsAfterChange({ ...change, apptBefore: LATER, apptAfter: null }), null);
  assert.deepEqual(update.mock.calls[1].arguments[0]!.data, { cancelledAt: NOW, crmStatus: "cancel_in_crm" });
  assert.deepEqual(audits.map((a) => a.action), ["crm.booking.moved", "crm.booking.cancelled"]);
});

test("moved or cancelled before it reached the CRM: just updated (and re-sent if it was waiting)", async () => {
  mock.method(prisma.consultBooking, "findFirst", async () => ({ id: "bk-5", crmStatus: "failed", apptAt: APPT }));
  const update = mock.method(prisma.consultBooking, "update", async () => ({}));
  assert.equal(await bookingsAfterChange({ ...change, apptBefore: APPT, apptAfter: LATER }), "bk-5");
  assert.deepEqual(update.mock.calls[0].arguments[0]!.data, { apptAt: LATER });
  assert.equal(await bookingsAfterChange({ ...change, apptBefore: LATER, apptAfter: null }), null);
  assert.deepEqual(update.mock.calls[1].arguments[0]!.data, { cancelledAt: NOW, crmStatus: "cancelled" });
});

test("no appointment change, or a database error, never touches bookings or throws", async () => {
  assert.equal(await bookingsAfterChange({ ...change, apptBefore: APPT, apptAfter: new Date(APPT) }), null);
  mock.method(prisma.consultBooking, "findFirst", async () => {
    throw new Error("db down");
  });
  assert.equal(await bookingsAfterChange({ ...change, apptBefore: null, apptAfter: APPT }), null);
});

const pending = { id: "bk-6", clinicId: "clinic-a", leadId: "lead-1", apptAt: APPT, crmStatus: "pending", updatedAt: NOW, cancelledAt: null };
/** zenoti.bookAppointment is optional on the adapter type; mock it through a typed view. */
const bookable = zenoti as unknown as { bookAppointment: (c: unknown, cfg: unknown, r: CrmBookingRequest) => Promise<{ externalId: string }> };

const lead = { firstName: "Test", lastName: "Person", phone: "5552010001", email: null, externalId: "g-1", source: "zenoti" };

test("sending: claimed first, booked in clinic time with the lead's Zenoti id, recorded as sent", async () => {
  integration(true);
  mock.method(prisma.consultBooking, "findUnique", async () => pending);
  const claim = mock.method(prisma.consultBooking, "updateMany", async () => ({ count: 1 }));
  const update = mock.method(prisma.consultBooking, "update", async () => ({}));
  mock.method(prisma.lead, "findFirst", async () => lead);
  const book = mock.method(bookable, "bookAppointment", async () => ({ externalId: "appt-1" }));
  const res = await sendBooking("bk-6", { id: "agent-1", role: "CALL_AGENT" }, NOW);
  assert.deepEqual(res, { ok: true });
  assert.deepEqual(claim.mock.calls[0].arguments[0], { where: { id: "bk-6", crmStatus: "pending", updatedAt: NOW }, data: { crmStatus: "sending" } });
  const args = book.mock.calls[0].arguments as unknown as [unknown, unknown, Record<string, unknown>];
  assert.deepEqual(args[1], { serviceId: "svc-1" });
  assert.equal(args[2].startLocal, "2026-12-16T10:00", "4 PM UTC is 10 AM in Central time");
  assert.equal(args[2].externalId, "g-1");
  const data = update.mock.calls[0].arguments[0]!.data;
  assert.deepEqual([data.crmStatus, data.crmExternalId, data.crmError], ["sent", "appt-1", null]);
  assert.deepEqual(data.crmAttempts, { increment: 1 });
  assert.deepEqual(audits.map((a) => a.action), ["crm.booking.sent"]);
});

test("a failed send records the short reason (never the vendor's response) and stays on the clinic's list", async () => {
  integration(true);
  mock.method(prisma.consultBooking, "findUnique", async () => pending);
  mock.method(prisma.consultBooking, "updateMany", async () => ({ count: 1 }));
  const update = mock.method(prisma.consultBooking, "update", async () => ({}));
  mock.method(prisma.lead, "findFirst", async () => ({ ...lead, source: "csv" }));
  const book = mock.method(bookable, "bookAppointment", async () => {
    throw new CrmError("That time isn't open in Zenoti. Book it there by hand.", "input");
  });
  const res = await sendBooking("bk-6", undefined, NOW);
  assert.equal(res.ok, false);
  assert.equal((book.mock.calls[0].arguments as unknown as [unknown, unknown, { externalId: string | null }])[2].externalId, null, "a lead from a file has no Zenoti id");
  const data = update.mock.calls[0].arguments[0]!.data;
  assert.deepEqual([data.crmStatus, data.crmError], ["failed", "That time isn't open in Zenoti. Book it there by hand."]);
  assert.match(audits[0].metadata ?? "", /"kind":"input"/);
});

test("a send that's already running, or a cancelled booking, isn't sent twice", async () => {
  mock.method(prisma.consultBooking, "findUnique", async () => pending);
  mock.method(prisma.consultBooking, "updateMany", async () => ({ count: 0 }));
  const book = mock.method(bookable, "bookAppointment", async () => ({ externalId: "x" }));
  assert.equal((await sendBooking("bk-6", undefined, NOW)).ok, false);
  mock.restoreAll();
  restorePrisma();
  restorePrisma = isolatePrisma();
  mock.method(prisma.consultBooking, "findUnique", async () => ({ ...pending, cancelledAt: NOW }));
  assert.equal((await sendBooking("bk-6", undefined, NOW)).ok, false);
  assert.equal(book.mock.callCount(), 0);
});

test("the clinic's list shows only what needs doing; marking it done records who and when", async () => {
  const rows = [
    { id: "a", leadId: "lead-1", clinicId: "clinic-a", apptAt: APPT, source: "desk", crmProvider: null, crmStatus: "to_enter", crmError: null, crmAttempts: 0, bookedById: "agent-1", bookedByName: null, bookedAt: NOW, changedAt: null, cancelledAt: null, updatedAt: NOW },
    { id: "b", leadId: "lead-2", clinicId: "clinic-a", apptAt: APPT, source: "desk", crmProvider: "zenoti", crmStatus: "sent", crmError: null, crmAttempts: 1, bookedById: null, bookedByName: null, bookedAt: NOW, changedAt: NOW, cancelledAt: null, updatedAt: NOW },
  ];
  mock.method(prisma.consultBooking, "findMany", async () => rows);
  mock.method(prisma.lead, "findMany", async () => [{ id: "lead-1", firstName: "Test", lastName: "Person", phone: "5552010001", email: null }]);
  mock.method(prisma.user, "findMany", async () => [{ id: "agent-1", name: "Agent One", email: "a@example.test" }]);
  const list = await bookingsToEnter("clinic-a");
  assert.deepEqual(list.map((b) => [b.id, b.action, b.bookedByName]), [
    ["a", "enter", "Agent One"],
    ["b", "update", null],
  ]);
  assert.equal(list[0].phone, "5552010001", "the clinic sees its own lead to enter it");

  mock.method(prisma.consultBooking, "findFirst", async () => rows[0]);
  const upd = mock.method(prisma.consultBooking, "updateMany", async () => ({ count: 1 }));
  const res = await markDone("clinic-a", "a", { id: "admin-1", role: "CLINIC_ADMIN" });
  assert.deepEqual(res, { ok: true, action: "enter" });
  const data = upd.mock.calls[0].arguments[0]!.data as Record<string, unknown>;
  assert.deepEqual([data.crmStatus, data.enteredById], ["entered", "admin-1"]);
  assert.deepEqual(upd.mock.calls[0].arguments[0]!.where, { id: "a", updatedAt: NOW });
  assert.equal(audits.at(-1)?.action, "crm.booking.entered");
});
