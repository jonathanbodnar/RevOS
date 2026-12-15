/**
 * The booking and flash-report anomaly checks. The database is mocked; ids
 * are made up.
 */
import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../prisma";
import { isolatePrisma } from "../test-helpers/prisma";
import { allChecks } from "./index";
import { bookingNotInCrm, bookingStuck, outsidePaymentNotLogged, scheduleChecks, soldNoPlan } from "./schedule";

const NOW = new Date("2026-12-15T16:00:00Z");

let restorePrisma: () => void;
beforeEach(() => {
  restorePrisma = isolatePrisma();
  mock.method(prisma.scheduleSettings, "findUnique", async () => null);
  mock.method(prisma.clinic, "findMany", async () => [{ id: "clinic-a", name: "Frisco Body Contouring" }]);
});
afterEach(() => {
  mock.restoreAll();
  restorePrisma();
});

test("the three checks are exported for the queue, each with a kind and a label", () => {
  assert.deepEqual(
    scheduleChecks.map((c) => c.kind),
    ["booking_not_in_crm", "booking_stuck", "sold_no_plan", "outside_payment_not_logged"],
  );
  assert.ok(scheduleChecks.every((c) => c.label.length > 10));
  // Registered with the queue, so they run.
  const kinds = allChecks.map((c) => c.kind);
  for (const c of scheduleChecks) assert.ok(kinds.includes(c.kind), c.kind);
});

test("booking not in the CRM: only desk bookings still not in it after the grace hours", async () => {
  const find = mock.method(prisma.consultBooking, "findMany", async () => [
    {
      id: "bk-1",
      clinicId: "clinic-a",
      leadId: "lead-1",
      apptAt: new Date("2026-12-16T16:00:00Z"),
      bookedAt: new Date("2026-12-13T16:00:00Z"),
      createdAt: new Date("2026-12-13T16:00:00Z"),
      crmStatus: "failed",
      crmError: "That time isn't open in Zenoti. Book it there by hand.",
    },
  ]);
  mock.method(prisma.lead, "findMany", async () => [{ id: "lead-1", customerId: "cust-1" }]);
  const items = await bookingNotInCrm.run(NOW);
  const where = find.mock.calls[0].arguments[0]!.where as Record<string, unknown>;
  assert.deepEqual(where.crmStatus, { in: ["failed", "unknown", "to_enter"] }, "stuck sends are booking_stuck");
  assert.equal(where.source, "desk");
  assert.equal(where.cancelledAt, null);
  assert.deepEqual(where.createdAt, { lte: new Date(NOW.getTime() - 24 * 3_600_000) }, "24 hours by default");
  assert.equal(items.length, 1);
  assert.equal(items[0].customerId, "cust-1");
  assert.equal(items[0].href, "/clinic/customers/cust-1", "keyed by the patient");
  assert.match(items[0].detail, /Couldn't send/);
  assert.match(items[0].detail, /Wed, Dec 16/, "absolute dates");
  assert.match(items[0].title, /Frisco Body Contouring/);
});

test("a booking stuck waiting to send for over 15 minutes is its own item, keyed by the booking when there's no patient", async () => {
  const find = mock.method(prisma.consultBooking, "findMany", async () => [
    {
      id: "bk-9",
      clinicId: "clinic-a",
      leadId: "lead-9",
      apptAt: new Date("2026-12-16T16:00:00Z"),
      bookedAt: new Date("2026-12-15T15:00:00Z"),
      updatedAt: new Date("2026-12-15T15:30:00Z"),
      crmStatus: "sending",
      cancelledAt: null,
    },
  ]);
  mock.method(prisma.lead, "findMany", async () => [{ id: "lead-9", customerId: null }]);
  const items = await bookingStuck.run(NOW);
  const where = find.mock.calls[0].arguments[0]!.where as Record<string, unknown>;
  assert.deepEqual(where.crmStatus, { in: ["pending", "sending"] });
  assert.deepEqual(where.updatedAt, { lt: new Date(NOW.getTime() - 15 * 60_000) });
  assert.equal(items.length, 1);
  assert.equal(items[0].href, "/call-center/clinic-a/bookings?booking=bk-9");
  assert.ok(!/Lena|Lead/.test(items[0].title + items[0].detail), "no patient names");
});

const consult = (id: string, customerId: string | null, extra: Record<string, unknown> = {}) => ({
  id,
  customerId,
  method: "revos",
  methodOther: null,
  downPaymentDay: "2026-12-01",
  report: { id: `rep-${id}`, day: "2026-12-01", clinicId: "clinic-a" },
  ...extra,
});

test("sold with no plan: a sale whose patient has no plan since the week before, or no patient at all", async () => {
  const find = mock.method(prisma.flashConsult, "findMany", async () => [
    consult("c-plan", "cust-plan"),
    consult("c-old-plan", "cust-old"),
    consult("c-none", null),
  ]);
  mock.method(prisma.subscription, "findMany", async () => [
    { customerId: "cust-plan", createdAt: new Date("2026-12-02T16:00:00Z") },
    { customerId: "cust-old", createdAt: new Date("2025-01-02T16:00:00Z") },
  ]);
  mock.method(prisma.paymentSchedule, "findMany", async () => []);
  const items = await soldNoPlan.run(NOW);
  assert.deepEqual(items.map((i) => [i.customerId, i.title]), [
    ["cust-old", "Sold, but no plan in RevOS"],
    [null, "Sold, but no patient in RevOS"],
  ]);
  const where = find.mock.calls[0].arguments[0]!.where as { report: { day: unknown } };
  assert.deepEqual(where.report.day, { gte: "2026-10-16", lte: "2026-12-12" }, "60 days back, 3 days' grace");
  assert.equal(items[0].href, "/clinic/customers/cust-old");
  assert.equal(items[1].href, "/admin/flash-reports/rep-c-none?consult=c-none", "no patient: one item per sale");
});

test("outside payment not logged: a Cherry or Care Credit sale with nothing logged near its day", async () => {
  mock.method(prisma.flashConsult, "findMany", async () => [
    consult("c-logged", "cust-1", { method: "care_credit" }),
    consult("c-missing", "cust-2", { method: "cherry" }),
  ]);
  mock.method(prisma.careCredit, "findMany", async () => [{ customerId: "cust-1", collectedOn: new Date("2026-12-03T16:00:00Z") }]);
  const items = await outsidePaymentNotLogged.run(NOW);
  assert.equal(items.length, 1);
  assert.equal(items[0].customerId, "cust-2");
  assert.equal(items[0].title, "Paid outside RevOS (Cherry), not logged");
});
