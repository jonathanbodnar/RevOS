import { test } from "node:test";
import assert from "node:assert/strict";
import { bookingChange, canRetry, clinicAction, shortName, startingStatus, STALE_SENDING_MS } from "./bookings";

const A = new Date("2026-12-16T16:00:00Z");
const B = new Date("2026-12-17T16:00:00Z");

test("what a desk result did to the appointment", () => {
  assert.deepEqual(bookingChange(null, A), { kind: "new", at: A });
  assert.deepEqual(bookingChange(A, B), { kind: "moved", from: A, to: B });
  assert.deepEqual(bookingChange(A, null), { kind: "cancelled", from: A });
  assert.deepEqual(bookingChange(A, new Date(A)), { kind: "none" });
  assert.deepEqual(bookingChange(undefined, undefined), { kind: "none" });
});

test("a booking goes to the CRM when it can, else straight onto the clinic's list", () => {
  assert.equal(startingStatus(true), "pending");
  assert.equal(startingStatus(false), "to_enter");
});

test("what the clinic still has to do in its CRM", () => {
  const b = (crmStatus: string, extra: { changedAt?: Date | null; cancelledAt?: Date | null } = {}) => ({
    crmStatus,
    changedAt: extra.changedAt ?? null,
    cancelledAt: extra.cancelledAt ?? null,
  });
  assert.equal(clinicAction(b("to_enter")), "enter");
  assert.equal(clinicAction(b("failed")), "enter", "a failed send is entered by hand");
  assert.equal(clinicAction(b("sent")), null);
  assert.equal(clinicAction(b("sent", { changedAt: A })), "update");
  assert.equal(clinicAction(b("entered", { changedAt: A })), "update");
  assert.equal(clinicAction(b("cancel_in_crm", { cancelledAt: A })), "cancel");
  assert.equal(clinicAction(b("cancelled", { cancelledAt: A })), null);
  assert.equal(clinicAction(b("to_enter", { cancelledAt: A })), null, "cancelled before it reached the CRM: nothing to do");
  assert.equal(clinicAction(b("not_needed")), null);
});

test("a send can be retried unless it's cancelled or another send is still running", () => {
  const now = new Date("2026-12-15T16:00:00Z");
  const b = (crmStatus: string, ageMs = 0, cancelledAt: Date | null = null) => ({ crmStatus, updatedAt: new Date(now.getTime() - ageMs), cancelledAt });
  assert.ok(canRetry(b("failed"), now));
  assert.ok(canRetry(b("to_enter"), now));
  assert.ok(!canRetry(b("sent"), now));
  assert.ok(!canRetry(b("sending", 1000), now));
  assert.ok(canRetry(b("sending", STALE_SENDING_MS + 1000), now), "a send stuck for minutes can be taken over");
  assert.ok(!canRetry(b("failed", 0, now), now));
});

test("patients show as first name and last initial", () => {
  assert.equal(shortName("jane", "doe"), "Jane D.");
  assert.equal(shortName("Mary Ann", "Smith-Jones"), "Mary S.");
  assert.equal(shortName(null, null), "Patient");
  assert.equal(shortName("Kim", null), "Kim");
});
