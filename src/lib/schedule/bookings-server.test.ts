/**
 * Desk bookings → the clinic's CRM: what each desk result records, when RevOS
 * sends it (once), what a send records, what happens when the booking moves
 * or is cancelled mid-send, retries that check the CRM first, and the
 * clinic's list. Bookings live in an in-memory table; the CRM is mocked;
 * ids are made up.
 */
import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../prisma";
import { isolatePrisma } from "../test-helpers/prisma";
import { encryptField } from "../encryption";
import { zenoti } from "../crm/zenoti";
import { CrmError, type CrmBookingRequest } from "../crm/types";
import { clinicAction as clinicActionOf } from "./bookings";
import { bookingsAfterChange, bookingsToEnter, markDone, sendBooking } from "./bookings-server";

const NOW = new Date("2026-12-15T16:00:00Z");
const APPT = new Date("2026-12-16T16:00:00Z");
const LATER = new Date("2026-12-17T16:00:00Z");

let restorePrisma: () => void;
let audits: { action: string; metadata?: string }[];
type Row = Record<string, any>;
let rows: Map<string, Row>;

beforeEach(() => {
  restorePrisma = isolatePrisma();
  audits = [];
  mock.method(prisma.auditLog, "create", async (a: { data: { action: string; metadata?: string } }) => {
    audits.push(a.data);
    return {};
  });
  mock.method(prisma.callRules, "findUnique", async () => null);
  mock.method(prisma.clinic, "findUnique", async () => ({ state: "TX" }));
  mock.method(console, "error", () => {});
  rows = store();
});
afterEach(() => {
  mock.restoreAll();
  restorePrisma();
});

/** An in-memory ConsultBooking table: where-clauses on plain fields, Dates, `in`, `not: null`, `gte`. */
function store() {
  const table = new Map<string, Row>();
  let n = 0;
  let tick = 0;
  const eq = (a: unknown, b: unknown) => (b instanceof Date ? a instanceof Date && a.getTime() === b.getTime() : a === b);
  const test = (r: Row, w: Row): boolean =>
    Object.entries(w ?? {}).every(([k, v]) => {
      if (k === "OR") return (v as Row[]).some((x) => test(r, x));
      if (v && typeof v === "object" && !(v instanceof Date)) {
        if ("in" in v) return (v.in as unknown[]).includes(r[k]);
        if ("not" in v) return r[k] !== v.not;
        if ("gte" in v) return r[k] >= v.gte;
      }
      return eq(r[k], v);
    });
  const bump = (r: Row, data: Row) => {
    for (const [k, v] of Object.entries(data)) r[k] = v && typeof v === "object" && "increment" in v ? (r[k] ?? 0) + v.increment : v;
    r.updatedAt = new Date(NOW.getTime() + ++tick);
  };
  mock.method(prisma.consultBooking, "findMany", async (a: Row) => [...table.values()].filter((r) => test(r, a.where)).map((r) => ({ ...r })));
  mock.method(prisma.consultBooking, "findFirst", async (a: Row) => {
    const hit = [...table.values()].filter((r) => test(r, a.where)).at(-1);
    return hit ? { ...hit } : null;
  });
  mock.method(prisma.consultBooking, "findUnique", async (a: Row) => (table.get(a.where.id) ? { ...table.get(a.where.id) } : null));
  mock.method(prisma.consultBooking, "create", async (a: Row) => {
    const id = `bk-${++n}`;
    table.set(id, {
      id,
      source: "desk",
      cancelledAt: null,
      changedAt: null,
      crmAttempts: 0,
      crmError: null,
      bookedById: null,
      bookedByName: null,
      bookedAt: NOW,
      createdAt: new Date(NOW.getTime() + n),
      updatedAt: new Date(NOW.getTime() + ++tick),
      ...a.data,
    });
    return { id, crmStatus: a.data.crmStatus };
  });
  mock.method(prisma.consultBooking, "update", async (a: Row) => {
    bump(table.get(a.where.id)!, a.data);
    return {};
  });
  mock.method(prisma.consultBooking, "updateMany", async (a: Row) => {
    const r = table.get(a.where.id);
    if (!r || !test(r, a.where)) return { count: 0 };
    bump(r, a.data);
    return { count: 1 };
  });
  return table;
}

/** The clinic's CRM row: connected Zenoti with bookings on or off, or none. */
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

/** zenoti's booking functions are optional on the adapter type; mock them through a typed view. */
const crm = zenoti as unknown as {
  bookAppointment: (c: unknown, cfg: unknown, r: CrmBookingRequest) => Promise<{ externalId: string }>;
  findAppointment: (c: unknown, cfg: unknown, r: CrmBookingRequest) => Promise<string | null>;
};
const lead = { firstName: "Test", lastName: "Person", phone: "5552010001", email: null, externalId: "g-1", source: "zenoti" };
const change = { clinicId: "clinic-a", leadId: "lead-1", userId: "agent-1", userRole: "CALL_AGENT", now: NOW };
const only = () => [...rows.values()][0];
const clinicAction = (r: Row) => clinicActionOf(r as Parameters<typeof clinicActionOf>[0]);

test("a new booking with no CRM connected goes straight onto the clinic's list", async () => {
  integration(null);
  assert.equal(await bookingsAfterChange({ ...change, apptBefore: null, apptAfter: APPT }), null);
  const r = only();
  assert.deepEqual([r.crmStatus, r.crmProvider, r.source, r.bookedById], ["to_enter", null, "desk", "agent-1"]);
  assert.equal(clinicAction(r), "enter");
  assert.match(audits[0].metadata ?? "", /"reason":"no_crm"/);
});

test("a new booking for a CRM with bookings on is queued to send; with sending off it goes on the list", async () => {
  integration(true);
  const id = await bookingsAfterChange({ ...change, apptBefore: null, apptAfter: APPT });
  assert.equal(rows.get(id!)!.crmStatus, "pending");
  integration(false);
  assert.equal(await bookingsAfterChange({ ...change, leadId: "lead-2", apptBefore: null, apptAfter: APPT }), null);
  assert.equal([...rows.values()][1].crmStatus, "to_enter");
});

test("a desk move of a consult RevOS never recorded is never sent: the clinic changes it in its CRM", async () => {
  for (const on of [true, false]) {
    rows.clear();
    integration(on);
    assert.equal(await bookingsAfterChange({ ...change, apptBefore: APPT, apptAfter: LATER }), null, "nothing to send");
    const r = only();
    assert.deepEqual([r.crmStatus, r.apptAt, r.changedAt instanceof Date], ["entered", LATER, true]);
    assert.equal(clinicAction(r), "update", "New time: change it in your CRM");
  }
});

test("a move finds the booking from the Consults Booked sheet too, and asks the clinic to change it", async () => {
  integration(true);
  rows.set("sheet-1", { id: "sheet-1", clinicId: "clinic-a", leadId: "lead-1", apptAt: APPT, source: "sheet", crmStatus: "not_needed", cancelledAt: null, changedAt: null, createdAt: NOW, updatedAt: NOW });
  assert.equal(await bookingsAfterChange({ ...change, apptBefore: APPT, apptAfter: LATER }), null);
  const r = rows.get("sheet-1")!;
  assert.deepEqual([rows.size, r.crmStatus, r.apptAt], [1, "entered", LATER]);
  assert.equal(clinicAction(r), "update");
});

test("moved after it reached the CRM: the clinic changes it; cancelled by the patient: the clinic cancels it", async () => {
  rows.set("bk-sent", { id: "bk-sent", clinicId: "clinic-a", leadId: "lead-1", apptAt: APPT, source: "desk", crmStatus: "sent", cancelledAt: null, changedAt: null, createdAt: NOW, updatedAt: NOW });
  await bookingsAfterChange({ ...change, apptBefore: APPT, apptAfter: LATER });
  assert.equal(clinicAction(rows.get("bk-sent")!), "update");
  await bookingsAfterChange({ ...change, apptBefore: LATER, apptAfter: null });
  assert.equal(clinicAction(rows.get("bk-sent")!), "cancel");
});

test("a no-show or a cancel the clinic reported never asks the clinic to cancel it in its CRM", async () => {
  rows.set("bk-sent", { id: "bk-sent", clinicId: "clinic-a", leadId: "lead-1", apptAt: APPT, source: "desk", crmStatus: "sent", cancelledAt: null, changedAt: null, createdAt: NOW, updatedAt: NOW });
  await bookingsAfterChange({ ...change, apptBefore: APPT, apptAfter: null, crmCancel: false });
  const r = rows.get("bk-sent")!;
  assert.equal(r.crmStatus, "cancelled");
  assert.equal(clinicAction(r), null);
  rows.clear();
  await bookingsAfterChange({ ...change, apptBefore: APPT, apptAfter: null, crmCancel: false });
  assert.equal(rows.size, 0, "an unrecorded no-show records nothing");
});

test("moved while waiting for its first send: re-sent with the new time; a failed or clinic-entered one is never re-sent", async () => {
  rows.set("p", { id: "p", clinicId: "clinic-a", leadId: "lead-1", apptAt: APPT, crmStatus: "pending", cancelledAt: null, changedAt: null, createdAt: NOW, updatedAt: NOW });
  assert.equal(await bookingsAfterChange({ ...change, apptBefore: APPT, apptAfter: LATER }), "p");
  for (const s of ["failed", "to_enter"]) {
    rows.clear();
    rows.set("x", { id: "x", clinicId: "clinic-a", leadId: "lead-1", apptAt: APPT, crmStatus: s, cancelledAt: null, changedAt: null, createdAt: NOW, updatedAt: NOW });
    assert.equal(await bookingsAfterChange({ ...change, apptBefore: APPT, apptAfter: LATER }), null, s);
    assert.equal(rows.get("x")!.apptAt, LATER);
  }
});

test("no appointment change, or a database error, never touches bookings or throws", async () => {
  assert.equal(await bookingsAfterChange({ ...change, apptBefore: APPT, apptAfter: new Date(APPT) }), null);
  mock.method(prisma.consultBooking, "findMany", async () => {
    throw new Error("db down");
  });
  assert.equal(await bookingsAfterChange({ ...change, apptBefore: APPT, apptAfter: null }), null);
});

/** A pending booking, ready for its first send. */
async function pendingBooking() {
  integration(true);
  mock.method(prisma.lead, "findFirst", async () => lead);
  return (await bookingsAfterChange({ ...change, apptBefore: null, apptAfter: APPT }))!;
}

test("sending: claimed first, booked in clinic time with the lead's Zenoti id, recorded as sent", async () => {
  const id = await pendingBooking();
  const book = mock.method(crm, "bookAppointment", async () => ({ externalId: "appt-1" }));
  assert.deepEqual(await sendBooking(id, { id: "agent-1", role: "CALL_AGENT" }, NOW), { ok: true });
  const req = book.mock.calls[0].arguments[2]!;
  assert.equal(req.startLocal, "2026-12-16T10:00", "4 PM UTC is 10 AM in Central time");
  assert.equal(req.externalId, "g-1");
  const r = rows.get(id)!;
  assert.deepEqual([r.crmStatus, r.crmExternalId, r.crmError, r.crmAttempts], ["sent", "appt-1", null, 1]);
  assert.equal(audits.at(-1)?.action, "crm.booking.sent");
  assert.equal((await sendBooking(id, undefined, NOW)).ok, false, "never sent twice");
  assert.equal(book.mock.callCount(), 1);
});

test("cancelled on the desk while the send is in flight: it lands as 'cancel it in your CRM'", async () => {
  const id = await pendingBooking();
  mock.method(crm, "bookAppointment", async () => {
    await bookingsAfterChange({ ...change, apptBefore: APPT, apptAfter: null });
    return { externalId: "z-appt-1" };
  });
  await sendBooking(id, undefined, NOW);
  const r = rows.get(id)!;
  assert.equal(r.crmStatus, "cancel_in_crm");
  assert.equal(r.crmExternalId, "z-appt-1");
  assert.equal(clinicAction(r), "cancel");
});

test("moved on the desk while the send is in flight: the CRM has the old time, so the clinic changes it", async () => {
  const id = await pendingBooking();
  let sentStart = "";
  mock.method(crm, "bookAppointment", async (_c: unknown, _cfg: unknown, req: CrmBookingRequest) => {
    sentStart = req.startLocal;
    await bookingsAfterChange({ ...change, apptBefore: APPT, apptAfter: LATER });
    return { externalId: "z-appt-1" };
  });
  await sendBooking(id, undefined, NOW);
  const r = rows.get(id)!;
  assert.equal(sentStart, "2026-12-16T10:00");
  assert.deepEqual([r.crmStatus, r.apptAt, r.changedAt instanceof Date], ["sent", LATER, true]);
  assert.equal(clinicAction(r), "update");
});

test("a send the CRM refused is 'failed' (the clinic enters it); one with no clear answer is 'unknown' (the clinic checks)", async () => {
  const id = await pendingBooking();
  mock.method(crm, "bookAppointment", async () => {
    throw new CrmError("That time isn't open in Zenoti. Book it there by hand.", "input");
  });
  assert.equal((await sendBooking(id, undefined, NOW)).ok, false);
  assert.deepEqual([rows.get(id)!.crmStatus, rows.get(id)!.crmError], ["failed", "That time isn't open in Zenoti. Book it there by hand."]);
  assert.match(audits.at(-1)?.metadata ?? "", /"kind":"input"/);

  const id2 = (await bookingsAfterChange({ ...change, leadId: "lead-2", apptBefore: null, apptAfter: APPT }))!;
  mock.method(crm, "bookAppointment", async () => {
    throw new CrmError("Zenoti didn't answer when confirming.", "upstream", true);
  });
  await sendBooking(id2, undefined, NOW);
  assert.equal(rows.get(id2)!.crmStatus, "unknown");
  assert.equal(clinicAction(rows.get(id2)!), "check");
  assert.equal((await sendBooking(id2, undefined, NOW, { retry: true })).ok, false, "a send that may have landed is never sent again");
  assert.equal(audits.filter((a) => a.action === "crm.booking.unknown").length, 1);
});

test("'Send again' checks the CRM first: found → recorded as sent without booking again", async () => {
  const id = await pendingBooking();
  mock.method(crm, "bookAppointment", async () => {
    throw new CrmError("Zenoti is busy right now.", "rate");
  });
  await sendBooking(id, undefined, NOW);
  assert.equal(rows.get(id)!.crmStatus, "failed");
  const find = mock.method(crm, "findAppointment", async () => "appt-existing");
  const book = mock.method(crm, "bookAppointment", async () => ({ externalId: "dup" }));
  assert.deepEqual(await sendBooking(id, { id: "agent-1", role: "CALL_AGENT" }, NOW, { retry: true }), { ok: true });
  assert.equal(find.mock.callCount(), 1);
  assert.equal(book.mock.callCount(), 0);
  assert.deepEqual([rows.get(id)!.crmStatus, rows.get(id)!.crmExternalId], ["sent", "appt-existing"]);
  assert.match(audits.at(-1)?.metadata ?? "", /"foundExisting":true/);
});

test("'Send again' when the CRM can't be checked: nothing is booked", async () => {
  const id = await pendingBooking();
  mock.method(crm, "bookAppointment", async () => {
    throw new CrmError("Zenoti is busy right now.", "rate");
  });
  await sendBooking(id, undefined, NOW);
  mock.method(crm, "findAppointment", async () => {
    throw new CrmError("Couldn't reach Zenoti.", "upstream");
  });
  const book = mock.method(crm, "bookAppointment", async () => ({ externalId: "dup" }));
  assert.equal((await sendBooking(id, undefined, NOW, { retry: true })).ok, false);
  assert.equal(book.mock.callCount(), 0);
  assert.equal(rows.get(id)!.crmStatus, "failed");
});

test("'Send again' is refused for bookings the clinic enters, cancelled ones, and first sends", async () => {
  integration(true);
  rows.set("t", { id: "t", clinicId: "clinic-a", leadId: "lead-1", apptAt: APPT, crmStatus: "to_enter", cancelledAt: null, changedAt: null, createdAt: NOW, updatedAt: NOW });
  rows.set("c", { id: "c", clinicId: "clinic-a", leadId: "lead-2", apptAt: APPT, crmStatus: "failed", cancelledAt: NOW, changedAt: null, createdAt: NOW, updatedAt: NOW });
  rows.set("p", { id: "p", clinicId: "clinic-a", leadId: "lead-3", apptAt: APPT, crmStatus: "pending", cancelledAt: null, changedAt: null, createdAt: NOW, updatedAt: NOW });
  const book = mock.method(crm, "bookAppointment", async () => ({ externalId: "x" }));
  for (const id of ["t", "c", "p"]) assert.equal((await sendBooking(id, undefined, NOW, { retry: true })).ok, false, id);
  assert.equal(book.mock.callCount(), 0);
});

test("a desk cancel never overwrites a send that started after it read the booking: it retries on the fresh row", async () => {
  rows.set("b", { id: "b", clinicId: "clinic-a", leadId: "lead-1", apptAt: APPT, crmStatus: "pending", cancelledAt: null, changedAt: null, createdAt: NOW, updatedAt: NOW });
  // The send claims the booking right after the desk reads it.
  const real = prisma.consultBooking.findUnique;
  let reads = 0;
  mock.method(prisma.consultBooking, "findUnique", async (a: Row) => {
    const out = await (real as unknown as (a: Row) => Promise<Row | null>)(a);
    if (++reads === 1) Object.assign(rows.get("b")!, { crmStatus: "sending", updatedAt: new Date(NOW.getTime() + 999) });
    return out;
  });
  await bookingsAfterChange({ ...change, apptBefore: APPT, apptAfter: null });
  const r = rows.get("b")!;
  assert.equal(r.crmStatus, "sending", "the send's own final write decides");
  assert.ok(r.cancelledAt instanceof Date);
  assert.equal(r.cancelNeedsCrm, true);
});

test("a no-show marked while the send is in flight lands as cancelled, with nothing for the clinic to cancel", async () => {
  const id = await pendingBooking();
  mock.method(crm, "bookAppointment", async () => {
    await bookingsAfterChange({ ...change, apptBefore: APPT, apptAfter: null, crmCancel: false });
    return { externalId: "z-appt-1" };
  });
  await sendBooking(id, undefined, NOW);
  const r = rows.get(id)!;
  assert.equal(r.crmStatus, "cancelled");
  assert.equal(clinicAction(r), null);
});

test("moved while the result is unknown: 'It's in our CRM' still leaves the new time to change", async () => {
  rows.set("u", { id: "u", clinicId: "clinic-a", leadId: "lead-1", apptAt: APPT, crmStatus: "unknown", cancelledAt: null, changedAt: null, createdAt: NOW, updatedAt: NOW });
  await bookingsAfterChange({ ...change, apptBefore: APPT, apptAfter: LATER });
  assert.deepEqual([rows.get("u")!.apptAt, clinicAction(rows.get("u")!)], [LATER, "check"]);
  assert.deepEqual(await markDone("clinic-a", "u", { id: "admin-1", role: "CLINIC_ADMIN" }, NOW), { ok: true, action: "check" });
  assert.equal(rows.get("u")!.crmStatus, "entered");
  assert.equal(clinicAction(rows.get("u")!), "update", "New time: change it in your CRM");
});

test("the clinic's list: only what needs doing, from a week back, upcoming first; marking it done records who", async () => {
  const add = (id: string, apptAt: Date, crmStatus: string, extra: Row = {}) =>
    rows.set(id, { id, clinicId: "clinic-a", leadId: `lead-${id}`, apptAt, source: "desk", crmStatus, crmError: null, crmAttempts: 0, bookedById: null, bookedByName: null, bookedAt: NOW, changedAt: null, cancelledAt: null, createdAt: NOW, updatedAt: NOW, ...extra });
  add("soon", new Date("2026-12-16T15:00:00Z"), "to_enter");
  add("later", new Date("2026-12-20T15:00:00Z"), "unknown");
  add("lastweek", new Date("2026-12-12T15:00:00Z"), "to_enter");
  add("yesterday", new Date("2026-12-14T15:00:00Z"), "sent", { changedAt: NOW });
  add("old", new Date("2026-11-01T15:00:00Z"), "to_enter");
  add("done", new Date("2026-12-18T15:00:00Z"), "sent");
  add("stuck", new Date("2026-12-19T15:00:00Z"), "pending", { updatedAt: new Date(NOW.getTime() - 20 * 60_000) });
  add("fresh", new Date("2026-12-19T16:00:00Z"), "pending", { updatedAt: NOW });
  mock.method(prisma.lead, "findMany", async () => []);
  mock.method(prisma.user, "findMany", async () => []);
  const list = await bookingsToEnter("clinic-a", NOW);
  assert.deepEqual(list.map((b) => [b.id, b.action]), [
    ["soon", "enter"],
    ["stuck", "check"],
    ["later", "check"],
    ["yesterday", "update"],
    ["lastweek", "enter"],
  ]);

  const res = await markDone("clinic-a", "soon", { id: "admin-1", role: "CLINIC_ADMIN" }, NOW);
  assert.deepEqual(res, { ok: true, action: "enter" });
  assert.deepEqual([rows.get("soon")!.crmStatus, rows.get("soon")!.enteredById], ["entered", "admin-1"]);
  assert.equal(audits.at(-1)?.action, "crm.booking.entered");
  assert.equal((await markDone("clinic-b", "later", { id: "admin-1", role: "CLINIC_ADMIN" }, NOW)).ok, false, "another clinic's booking");
});
