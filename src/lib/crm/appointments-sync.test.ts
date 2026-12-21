import crypto from "node:crypto";
import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../prisma";
import { isolatePrisma } from "../test-helpers/prisma";
import { memoryDb, type MemoryDb } from "../test-helpers/memory-db";
import { encryptField } from "../encryption";
import { ADAPTERS } from "./index";
import { http } from "./http";
import { isConsult, mindbodySignatureOk, syncIntegrationAppointments } from "./appointments-sync";
import { boulevardAuth, boulevardStatus } from "./boulevard";
import { mindbodyStatus } from "./mindbody";
import type { CrmAppointmentRecord } from "./types";

// Two-way CRM: what the clinic books in its own CRM comes into RevOS. Made-up
// people and ids; no real vendor is ever called.

process.env.FIELD_ENCRYPTION_KEY = process.env.FIELD_ENCRYPTION_KEY ?? crypto.randomBytes(32).toString("hex");

const MODELS = ["clinicIntegration", "crmAppointment", "consultBooking", "lead", "leadActivity", "auditLog", "callRules", "clinic", "customer"];
let db: MemoryDb;
let restorePrisma: () => void;
let appts: CrmAppointmentRecord[];
// Monday Dec 21, 2026, 10 AM Central.
const NOW = new Date("2026-12-21T16:00:00Z");

const appt = (over: Partial<CrmAppointmentRecord> = {}): CrmAppointmentRecord => ({
  externalId: "A1",
  startLocal: "2026-12-23T14:30",
  status: "booked",
  serviceId: "svc-consult",
  serviceName: "Body Contouring Consult",
  person: { externalId: "G1", firstName: "Pat", lastName: "Doe", email: null, phone: "(214) 555-0123" },
  ...over,
});

beforeEach(() => {
  restorePrisma = isolatePrisma();
  appts = [];
  db = memoryDb(MODELS, {
    now: () => NOW,
    seed: {
      clinic: [{ id: "clinic-a", name: "Oak Clinic", state: "TX" }],
      callRules: [{ clinicId: "clinic-a", timezone: "America/Chicago" }],
      clinicIntegration: [
        {
          id: "int-1",
          clinicId: "clinic-a",
          provider: "zenoti",
          status: "connected",
          appointmentsSync: true,
          credentials: encryptField(JSON.stringify({ apiKey: "k", centerId: "c" })),
          bookingConfig: { serviceId: "svc-consult" },
          updatedAt: new Date("2026-12-01T00:00:00Z"),
          appointmentsSyncingUntil: null,
        },
      ],
    },
  });
  mock.method(ADAPTERS.zenoti as Required<(typeof ADAPTERS)["zenoti"]>, "fetchAppointments", async () => appts);
});
afterEach(() => {
  mock.restoreAll();
  restorePrisma();
});

const lead = () => db.tables.lead.find((l) => l.phone === "2145550123");
const outcomes = () => db.tables.leadActivity.map((a) => a.outcome);

test("a consult booked in the CRM books the lead with that phone, once", async () => {
  db.tables.lead.push({ id: "lead-1", clinicId: "clinic-a", phone: "2145550123", stage: "cycle", apptAt: null });
  appts = [appt()];
  const c = (await syncIntegrationAppointments("int-1", NOW))!;
  assert.equal(c.booked, 1);
  assert.equal(lead()!.stage, "booked");
  assert.equal((lead()!.apptAt as Date).toISOString(), "2026-12-23T20:30:00.000Z");
  assert.equal(lead()!.bookedVia, "clinic_crm");
  // Nothing changed in the CRM: nothing happens.
  assert.equal((await syncIntegrationAppointments("int-1", NOW))!.unchanged, 1);
  assert.deepEqual(outcomes(), ["crm_booked"]);
});

test("someone new becomes a lead from that CRM; moves and cancels follow", async () => {
  appts = [appt()];
  const first = (await syncIntegrationAppointments("int-1", NOW))!;
  assert.equal(first.newLeads, 1);
  assert.equal(lead()!.source, "zenoti");
  assert.equal(lead()!.externalId, "G1");
  appts = [appt({ startLocal: "2026-12-24T09:00" })];
  assert.equal((await syncIntegrationAppointments("int-1", NOW))!.moved, 1);
  appts = [appt({ startLocal: "2026-12-24T09:00", status: "cancelled" })];
  assert.equal((await syncIntegrationAppointments("int-1", NOW))!.cancelled, 1);
  assert.equal(lead()!.stage, "resched");
  assert.equal(lead()!.apptAt, null);
  assert.deepEqual(outcomes(), ["crm_booked", "crm_moved", "crm_cancelled"]);
});

test("a change RevOS made isn't undone by the next sync while the CRM says the same", async () => {
  appts = [appt()];
  await syncIntegrationAppointments("int-1", NOW);
  // The call center cancels in RevOS; the clinic hasn't cancelled in its CRM yet.
  Object.assign(lead()!, { stage: "resched", apptAt: null });
  await syncIntegrationAppointments("int-1", NOW);
  assert.equal(lead()!.stage, "resched");
});

test("other visits are kept, not applied; a booking RevOS sent is only acted on when the clinic changes it", async () => {
  appts = [appt({ externalId: "B1", serviceId: "svc-facial", serviceName: "Facial" })];
  const c = (await syncIntegrationAppointments("int-1", NOW))!;
  assert.equal(c.notConsult, 1);
  assert.equal(db.tables.lead.length, 0);
  assert.equal(db.tables.crmAppointment[0].isConsult, false);

  db.tables.lead.push({ id: "lead-2", clinicId: "clinic-a", phone: "2145550123", stage: "booked", apptAt: new Date("2026-12-23T20:30:00Z") });
  db.tables.consultBooking.push({ id: "cb-1", clinicId: "clinic-a", leadId: "lead-2", crmProvider: "zenoti", crmExternalId: "R1" });
  appts = [appt({ externalId: "R1" })];
  assert.equal((await syncIntegrationAppointments("int-1", NOW))!.unchanged, 1);
  assert.equal(db.tables.crmAppointment.find((a) => a.externalId === "R1")!.fromRevos, true);
  appts = [appt({ externalId: "R1", status: "no_show" })];
  await syncIntegrationAppointments("int-1", NOW);
  assert.equal(lead()!.stage, "resched");
  assert.ok(outcomes().includes("crm_noshow"));
});

test("a do-not-call lead keeps its status; nothing happens while two-way is off", async () => {
  db.tables.lead.push({ id: "lead-3", clinicId: "clinic-a", phone: "2145550123", stage: "dnc", apptAt: null });
  appts = [appt()];
  await syncIntegrationAppointments("int-1", NOW);
  assert.equal(lead()!.stage, "dnc");
  db.tables.clinicIntegration[0].appointmentsSync = false;
  appts = [appt({ externalId: "Z9" })];
  assert.equal((await syncIntegrationAppointments("int-1", NOW))!.seen, 0);
});

test("consults: the clinic's consult service, or a service named consult", () => {
  assert.equal(isConsult({ serviceId: "x", serviceName: "Free Consultation" }, {}), true);
  assert.equal(isConsult({ serviceId: "svc-1", serviceName: "Visit" }, { serviceId: "svc-1" }), true);
  assert.equal(isConsult({ serviceId: "svc-2", serviceName: "Laser" }, { serviceId: "svc-1" }), false);
});

test("CRM status words map to RevOS's", () => {
  assert.deepEqual(["Booked", "Confirmed", "Arrived", "Completed", "NoShow", "LateCancelled", "Cancelled"].map(mindbodyStatus), [
    "booked",
    "booked",
    "arrived",
    "completed",
    "no_show",
    "cancelled",
    "cancelled",
  ]);
  assert.equal(boulevardStatus("BOOKED", true), "cancelled");
  assert.equal(boulevardStatus("FINAL", false), "completed");
});

test("Mindbody's webhook signature is checked; Boulevard requests are signed for the business", () => {
  const key = "secret-key";
  const body = JSON.stringify({ eventId: "appointmentBooking.created", eventData: { siteId: 123 } });
  const sig = `sha256=${crypto.createHmac("sha256", key).update(body, "utf8").digest("base64")}`;
  assert.equal(mindbodySignatureOk(body, sig, key), true);
  assert.equal(mindbodySignatureOk(body + " ", sig, key), false);
  assert.equal(mindbodySignatureOk(body, null, key), false);
  const auth = boulevardAuth("api-key", Buffer.from("s3cret").toString("base64"), "biz-1", 1_700_000_000);
  const decoded = Buffer.from(auth.replace(/^Basic /, ""), "base64").toString("utf8");
  assert.match(decoded, /^api-key:.+blvd-admin-v1biz-11700000000$/);
});

test("Zenoti: an appointment missing from the on-the-books list was cancelled (or a no-show once past)", async () => {
  mock.restoreAll();
  restorePrisma();
  restorePrisma = isolatePrisma();
  const calls: string[] = [];
  mock.method(http, "sleep", async () => {});
  mock.method(http, "fetch", async (url: string) => {
    calls.push(url);
    const all = url.includes("include_no_show_cancel=true");
    const rows = [
      { appointment_id: "keep", start_time: "2099-01-05T10:00:00", guest: { id: "g1", first_name: "A", mobile: { display_number: "+1 214 555 0100" } }, service: { id: "s", name: "Consult" } },
      ...(all ? [{ appointment_id: "gone", start_time: "2099-01-05T11:00:00", guest: { id: "g2", first_name: "B" }, service: { id: "s", name: "Consult" } }] : []),
    ];
    return new Response(JSON.stringify(rows), { status: 200 });
  });
  const out = await ADAPTERS.zenoti.fetchAppointments!({ apiKey: "k", centerId: "c" }, { fromDay: "2099-01-05", toDay: "2099-01-06", config: {}, nowLocal: "2099-01-01T09:00" });
  assert.deepEqual(
    out.map((a) => [a.externalId, a.status, a.startLocal]).sort(),
    [
      ["gone", "cancelled", "2099-01-05T11:00"],
      ["keep", "booked", "2099-01-05T10:00"],
    ],
  );
  assert.equal(calls.length, 2);
});

test("a past booking is recorded, never applied; nothing past makes a lead", async () => {
  appts = [appt({ startLocal: "2026-12-20T10:00", status: "completed" }), appt({ externalId: "A2", startLocal: "2026-12-20T11:00" })];
  const c = (await syncIntegrationAppointments("int-1", NOW))!;
  assert.equal(c.past, 1);
  assert.equal(db.tables.lead.length, 0);
});

test("a consult RevOS cancelled isn't revived by the CRM still showing it", async () => {
  db.tables.lead.push({ id: "lead-4", clinicId: "clinic-a", phone: "2145550123", stage: "resched", apptAt: null, bookedVia: "phone" });
  db.tables.consultBooking.push({ id: "cb-2", clinicId: "clinic-a", leadId: "lead-4", apptAt: new Date("2026-12-23T20:30:00Z"), crmStatus: "to_enter", cancelledAt: new Date("2026-12-21T15:00:00Z"), createdAt: new Date("2026-12-20T15:00:00Z") });
  appts = [appt()];
  const c = (await syncIntegrationAppointments("int-1", NOW))!;
  assert.equal(c.kept, 1);
  assert.equal(lead()!.stage, "resched");
});

test("a booking the desk made at another time isn't moved by a different CRM appointment", async () => {
  db.tables.lead.push({ id: "lead-5", clinicId: "clinic-a", phone: "2145550123", stage: "booked", apptAt: new Date("2026-12-28T16:00:00Z"), bookedVia: "phone", firstName: "Pat" });
  appts = [appt()];
  const c = (await syncIntegrationAppointments("int-1", NOW))!;
  assert.equal(c.kept, 1);
  assert.equal((lead()!.apptAt as Date).toISOString(), "2026-12-28T16:00:00.000Z");
});

test("a consult re-made at the same time ends booked, whatever order the CRM lists them", async () => {
  appts = [appt()];
  await syncIntegrationAppointments("int-1", NOW);
  // The clinic cancelled A1 and made A2 at the same time; A2 listed first.
  appts = [appt({ externalId: "A2" }), appt({ status: "cancelled" })];
  await syncIntegrationAppointments("int-1", NOW);
  assert.equal(lead()!.stage, "booked");
});

test("an existing patient booking a consult doesn't become a call-center lead", async () => {
  db.tables.customer.push({ id: "cust-1", clinicId: "clinic-a", phone: "2145550123" });
  appts = [appt()];
  const c = (await syncIntegrationAppointments("int-1", NOW))!;
  assert.equal(c.newLeads, 0);
  assert.equal(db.tables.lead.length, 0);
});

test("one sync at a time per integration", async () => {
  db.tables.clinicIntegration[0].appointmentsSyncingUntil = new Date(NOW.getTime() + 60_000);
  appts = [appt()];
  assert.equal(await syncIntegrationAppointments("int-1", NOW), null);
  assert.equal(db.tables.lead.length, 0);
});

test("a no-show or show is marked after the fact; a booking made in the past isn't", async () => {
  appts = [appt()];
  await syncIntegrationAppointments("int-1", NOW);
  const after = new Date("2026-12-23T22:00:00Z");
  appts = [appt({ status: "no_show" })];
  await syncIntegrationAppointments("int-1", after);
  assert.equal(lead()!.stage, "resched");
  assert.ok(outcomes().includes("crm_noshow"));
});

test("the clinic moving a call-center booking keeps it the call center's", async () => {
  db.tables.lead.push({ id: "lead-6", clinicId: "clinic-a", phone: "2145550123", stage: "booked", apptAt: new Date("2026-12-23T20:30:00Z"), bookedVia: "phone", firstName: "Pat" });
  db.tables.consultBooking.push({ id: "cb-6", clinicId: "clinic-a", leadId: "lead-6", apptAt: new Date("2026-12-23T20:30:00Z"), crmProvider: "zenoti", crmExternalId: "S1", crmStatus: "sent", cancelledAt: null, createdAt: NOW });
  appts = [appt({ externalId: "S1" })];
  await syncIntegrationAppointments("int-1", NOW);
  appts = [appt({ externalId: "S1", startLocal: "2026-12-24T10:00" })];
  await syncIntegrationAppointments("int-1", NOW);
  assert.equal((lead()!.apptAt as Date).toISOString(), "2026-12-24T16:00:00.000Z");
  assert.equal(lead()!.bookedVia, "phone");
  assert.equal((db.tables.consultBooking[0].apptAt as Date).toISOString(), "2026-12-24T16:00:00.000Z");
});

test("someone else's consult on a shared phone doesn't book this lead", async () => {
  db.tables.lead.push({ id: "lead-7", clinicId: "clinic-a", phone: "2145550123", stage: "cycle", apptAt: null, firstName: "Maria" });
  appts = [appt({ person: { externalId: "G9", firstName: "Sofia", lastName: "Doe", email: null, phone: "2145550123" } })];
  const c = (await syncIntegrationAppointments("int-1", NOW))!;
  assert.equal(c.kept, 1);
  assert.equal(lead()!.stage, "cycle");
});
