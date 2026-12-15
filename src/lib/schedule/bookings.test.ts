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
  assert.equal(clinicAction(b("not_needed", { changedAt: A })), "update", "a sheet booking (typed into the CRM) that moved");
  assert.equal(clinicAction(b("unknown")), "check", "a send with no clear answer: the clinic checks its CRM");
});

test("a booking stuck waiting to send, or mid-send, for over 15 minutes is for the clinic to check, never resent", () => {
  const now = new Date("2026-12-15T16:00:00Z");
  assert.equal(STALE_SENDING_MS, 15 * 60_000);
  const row = (crmStatus: string, ageMs: number, extra: Record<string, unknown> = {}) => ({
    crmStatus,
    changedAt: null,
    cancelledAt: null,
    updatedAt: new Date(now.getTime() - ageMs),
    ...extra,
  });
  for (const s of ["pending", "sending"]) {
    assert.equal(clinicAction(row(s, 60_000), now), null, `${s}, a minute`);
    assert.equal(clinicAction(row(s, STALE_SENDING_MS + 1000), now), "check", `${s}, stuck`);
  }
  // Cancelled while a send was stuck: it may be in the CRM, so cancel it there…
  assert.equal(clinicAction(row("sending", STALE_SENDING_MS + 1000, { cancelledAt: now }), now), "cancel");
  // …unless it was a no-show or a cancel the clinic reported.
  assert.equal(clinicAction(row("sending", STALE_SENDING_MS + 1000, { cancelledAt: now, cancelNeedsCrm: false }), now), null);
  assert.ok(!canRetry({ crmStatus: "sending", cancelledAt: null }));
});

test("'Send again' only after a send the CRM refused, never for bookings the clinic enters or that may have landed", () => {
  const b = (crmStatus: string, cancelledAt: Date | null = null) => ({ crmStatus, cancelledAt });
  assert.ok(canRetry(b("failed")));
  for (const s of ["pending", "to_enter", "unknown", "sent", "entered", "cancel_in_crm"]) assert.ok(!canRetry(b(s)), s);
  assert.ok(!canRetry(b("failed", A)), "cancelled");
});

test("patients show as first name and last initial", () => {
  assert.equal(shortName("jane", "doe"), "Jane D.");
  assert.equal(shortName("Mary Ann", "Smith-Jones"), "Mary S.");
  assert.equal(shortName(null, null), "Patient");
  assert.equal(shortName("Kim", null), "Kim");
});
