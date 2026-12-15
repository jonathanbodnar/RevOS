import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../prisma";
import { isolatePrisma } from "../test-helpers/prisma";
import { memoryDb, type MemoryDb } from "../test-helpers/memory-db";
import { closeCancelRequest, createCancelRequest, decideCancelRequest, startSaveAttempt } from "./requests";

// Cancel requests end to end in memory: forward, save attempt, decide (keep,
// or cancel the plans with a refund decision), close. Fortis plans only, so no
// processor is called; made-up rows.

const NOW = new Date("2027-01-20T16:00:00Z");
const staff = { id: "lisa", role: "SUPER_ADMIN" };
const clinicUser = { id: "front-desk", role: "CLINIC_ADMIN" };
type Row = Record<string, unknown>;
let restore: () => void;
let db: MemoryDb;

function setup(seed: Record<string, Row[]> = {}) {
  db = memoryDb(
    ["cancellationRequest", "customer", "subscription", "paymentSchedule", "lead", "leadActivity", "callRules", "clinic", "auditLog", "churnSettings"],
    {
      now: () => NOW,
      seed: {
        clinic: [{ id: "clinic-1", name: "North", state: "TX" }],
        customer: [{ id: "c1", clinicId: "clinic-1", firstName: "Pat", lastName: "Doe", email: "pat@example.com", phone: "(214) 555-0101", isActive: true, autoInactiveAt: null }],
        subscription: [{ id: "s1", customerId: "c1", clinicId: "clinic-1", status: "active", processor: "fortis", cancelReason: null, cancelledAt: null }],
        paymentSchedule: [{ id: "p1", customerId: "c1", clinicId: "clinic-1", status: "active", processor: "fortis" }],
        ...seed,
      },
    },
  );
  // customer.updateMany's "no active plan" guard is a relation filter in Postgres.
  const customers = Reflect.get(prisma, "customer") as { update: (a: unknown) => Promise<unknown> };
  Reflect.set(customers, "updateMany", async (a: { where: Row & { subscriptions?: unknown; schedules?: unknown }; data: Row }) => {
    const { subscriptions, schedules, ...where } = a.where;
    const hits = db.rows("customer", where).filter(
      (c) =>
        (!subscriptions || !db.rows("subscription", { customerId: c.id, status: "active" }).length) &&
        (!schedules || !db.rows("paymentSchedule", { customerId: c.id, status: "active" }).length),
    );
    for (const h of hits) await customers.update({ where: { id: h.id }, data: a.data });
    return { count: hits.length };
  });
}
const forward = () =>
  createCancelRequest({
    customerId: "c1",
    clinicId: "clinic-1",
    reason: "cancellation",
    channel: "clinic",
    writtenNoticeOn: null,
    notes: "Moving away",
    source: "clinic",
    actor: clinicUser,
    now: NOW,
  });
const actions = () => db.rows("auditLog").map((a) => a.action);

beforeEach(() => {
  restore = isolatePrisma();
});
afterEach(() => {
  mock.restoreAll();
  restore();
});

test("a clinic forwards a request: open, with the plans it's about; a second one waits for the first", async () => {
  setup();
  const res = await forward();
  assert.ok(res.ok);
  const req = db.rows("cancellationRequest")[0];
  assert.equal(req.status, "open");
  assert.equal(req.source, "clinic");
  assert.deepEqual(req.subscriptionIds, ["s1"]);
  assert.deepEqual(req.scheduleIds, ["p1"]);
  assert.equal(req.requestedById, "front-desk");
  assert.deepEqual(actions(), ["cancel_request.create"]);
  // Billing is untouched until someone decides.
  assert.equal(db.rows("subscription", { id: "s1" })[0].status, "active");

  const again = await forward();
  assert.equal(again.ok, false);
  assert.equal(!again.ok && again.status, 409);
  assert.equal(!again.ok && again.requestId, req.id);
});

test("save attempt: the patient goes on the clinic's call desk as a priority call back due now", async () => {
  setup();
  const res = await forward();
  assert.ok(res.ok);
  const saved = await startSaveAttempt(res.id, staff, NOW);
  assert.ok(saved.ok);
  const lead = db.rows("lead")[0];
  assert.equal(lead.phone, "2145550101");
  assert.equal(lead.stage, "nurture");
  assert.deepEqual(lead.callbackAt, NOW);
  assert.equal(lead.priority, true);
  assert.equal(lead.customerId, "c1");
  assert.match(String(lead.lastNote), /Offer a pause first/);
  const activity = db.rows("leadActivity")[0];
  assert.equal(activity.outcome, "note");
  assert.equal(activity.day, "2027-01-20");
  assert.equal(db.rows("cancellationRequest")[0].status, "save_attempt");
  assert.equal(db.rows("cancellationRequest")[0].saveLeadId, lead.id);
});

test("save attempt refuses a Do not call number, a patient with no phone, and a decided request", async () => {
  setup({ lead: [{ id: "l1", clinicId: "clinic-1", phone: "2145550101", stage: "dnc", customerId: null }] });
  const res = await forward();
  assert.ok(res.ok);
  const dnc = await startSaveAttempt(res.id, staff, NOW);
  assert.equal(!dnc.ok && dnc.status, 409);

  db.tables.lead.length = 0;
  db.rows("customer", { id: "c1" })[0].phone = null;
  const noPhone = await startSaveAttempt(res.id, staff, NOW);
  assert.equal(!noPhone.ok && noPhone.error, "There's no 10-digit phone number on file for this patient.");

  await decideCancelRequest(res.id, { outcome: "kept", plans: [], refundDecision: null, refundCents: null }, staff, NOW);
  const decided = await startSaveAttempt(res.id, staff, NOW);
  assert.equal(!decided.ok && decided.status, 409);
});

test("decide to cancel with no refund: billing stops for the plans picked, the request closes, the patient goes inactive", async () => {
  setup({ subscription: [
    { id: "s1", customerId: "c1", clinicId: "clinic-1", status: "active", processor: "fortis", cancelReason: null, cancelledAt: null },
    { id: "other-patient", customerId: "c2", clinicId: "clinic-1", status: "active", processor: "fortis", cancelReason: null, cancelledAt: null },
  ] });
  const res = await forward();
  assert.ok(res.ok);
  const out = await decideCancelRequest(
    res.id,
    { outcome: "cancelled", plans: ["subscription:s1", "schedule:p1", "subscription:other-patient"], refundDecision: "none", refundCents: null, writtenNoticeOn: new Date("2027-01-19T00:00:00Z"), note: "Called to confirm" },
    staff,
    NOW,
  );
  assert.ok(out.ok);
  assert.equal(out.status, "closed");
  assert.equal(out.cancelled, 2);
  assert.equal(out.inactive, "marked");
  const sub = db.rows("subscription", { id: "s1" })[0];
  assert.deepEqual([sub.status, sub.cancelReason], ["cancelled", "manual"]);
  assert.equal(db.rows("paymentSchedule", { id: "p1" })[0].status, "cancelled");
  assert.equal(db.rows("subscription", { id: "other-patient" })[0].status, "active", "another patient's plan is never touched");
  const req = db.rows("cancellationRequest")[0];
  assert.deepEqual([req.status, req.outcome, req.refundDecision, req.decidedById], ["closed", "cancelled", "none", "lisa"]);
  assert.deepEqual(req.cancelledPlans, ["subscription:s1", "schedule:p1"]);
  assert.match(String(req.notes), /Moving away\n1\/20: Called to confirm/);
  assert.equal(db.rows("customer", { id: "c1" })[0].isActive, false);
  assert.deepEqual(actions(), [
    "cancel_request.create",
    "subscription.cancel",
    "installment_schedule.cancel",
    "customer.deactivate.auto",
    "cancel_request.decide",
  ]);
});

test("a refund to issue keeps the request as decided until someone closes it", async () => {
  setup();
  const res = await forward();
  assert.ok(res.ok);
  assert.equal(!(await closeCancelRequest(res.id, staff, NOW)).ok, true, "an open request can't be closed");
  const out = await decideCancelRequest(res.id, { outcome: "cancelled", plans: ["subscription:s1"], refundDecision: "partial", refundCents: 26014 }, staff, NOW);
  assert.ok(out.ok);
  assert.equal(out.status, "decided");
  assert.equal(out.inactive, "has_active_plan", "the installment plan is still running");
  assert.equal(db.rows("cancellationRequest")[0].refundCents, 26014);
  assert.ok((await closeCancelRequest(res.id, staff, NOW)).ok);
  assert.equal(db.rows("cancellationRequest")[0].status, "closed");
});

test("keep: closed as kept, nothing cancelled, the patient stays active", async () => {
  setup();
  const res = await forward();
  assert.ok(res.ok);
  const out = await decideCancelRequest(res.id, { outcome: "kept", plans: ["subscription:s1"], refundDecision: null, refundCents: null }, staff, NOW);
  assert.ok(out.ok);
  assert.equal(out.status, "closed");
  assert.equal(db.rows("cancellationRequest")[0].outcome, "kept");
  assert.equal(db.rows("subscription", { id: "s1" })[0].status, "active");
  assert.equal(db.rows("customer", { id: "c1" })[0].isActive, true);
});

test("a decision needs a refund choice (and an amount for a partial one), and only one decision", async () => {
  setup();
  const res = await forward();
  assert.ok(res.ok);
  const none = await decideCancelRequest(res.id, { outcome: "cancelled", plans: [], refundDecision: null, refundCents: null }, staff, NOW);
  assert.equal(!none.ok && none.status, 400);
  const partial = await decideCancelRequest(res.id, { outcome: "cancelled", plans: [], refundDecision: "partial", refundCents: null }, staff, NOW);
  assert.equal(!partial.ok && partial.status, 400);
  assert.equal(db.rows("subscription", { id: "s1" })[0].status, "active");
  // Cancelling with no plan picked while billing runs is refused (that's Keep).
  const nothingPicked = await decideCancelRequest(res.id, { outcome: "cancelled", plans: ["subscription:not-theirs"], refundDecision: "full", refundCents: null }, staff, NOW);
  assert.equal(!nothingPicked.ok && nothingPicked.status, 400);
  assert.equal(db.rows("cancellationRequest")[0].status, "open");
  assert.ok((await decideCancelRequest(res.id, { outcome: "cancelled", plans: ["subscription:s1", "schedule:p1"], refundDecision: "full", refundCents: null }, staff, NOW)).ok);
  const twice = await decideCancelRequest(res.id, { outcome: "kept", plans: [], refundDecision: null, refundCents: null }, staff, NOW);
  assert.equal(!twice.ok && twice.status, 409);
});

test("a patient with no plan left can be cancelled with nothing picked (a Push)", async () => {
  setup({ subscription: [], paymentSchedule: [] });
  const res = await forward();
  assert.ok(res.ok);
  const out = await decideCancelRequest(res.id, { outcome: "cancelled", plans: [], refundDecision: "none", refundCents: null }, staff, NOW);
  assert.ok(out.ok);
  assert.equal(out.inactive, "marked");
});

test("two people deciding at once: the second gets a 409 and changes nothing", async () => {
  setup();
  const res = await forward();
  assert.ok(res.ok);
  // Someone else decides it between this decision's read and its write.
  const requests = Reflect.get(prisma, "cancellationRequest") as { findUnique: (a: unknown) => Promise<Row | null> };
  const read = requests.findUnique;
  Reflect.set(requests, "findUnique", async (a: unknown) => {
    const row = await read(a);
    db.tables.cancellationRequest[0] = { ...db.tables.cancellationRequest[0], status: "closed", outcome: "kept" };
    return row;
  });
  const out = await decideCancelRequest(res.id, { outcome: "cancelled", plans: ["subscription:s1"], refundDecision: "full", refundCents: null }, staff, NOW);
  assert.equal(!out.ok && out.status, 409);
  assert.equal(db.rows("cancellationRequest")[0].outcome, "kept", "the other decision stands");
  assert.equal(db.rows("subscription", { id: "s1" })[0].status, "active", "billing wasn't touched: the claim failed first");
});

test("the decision is claimed before billing stops, and only the claimer stops it", async () => {
  setup();
  const res = await forward();
  assert.ok(res.ok);
  const seen: Row[] = [];
  const subs = Reflect.get(prisma, "subscription") as { update: (a: unknown) => Promise<unknown> };
  const stop = subs.update;
  Reflect.set(subs, "update", async (a: unknown) => {
    seen.push({ ...db.rows("cancellationRequest")[0] });
    return stop(a);
  });
  const out = await decideCancelRequest(res.id, { outcome: "cancelled", plans: ["subscription:s1"], refundDecision: "partial", refundCents: 5000 }, staff, NOW);
  assert.ok(out.ok);
  assert.deepEqual([seen[0].status, seen[0].decidedById], ["deciding", "lisa"], "claimed while billing stopped");
  assert.equal(db.rows("cancellationRequest")[0].status, "decided");
});

test("someone else's fresh claim refuses the decision; a claim over 10 minutes old can be taken over", async () => {
  setup();
  const res = await forward();
  assert.ok(res.ok);
  const claimedBy = (minutesAgo: number) =>
    (db.tables.cancellationRequest[0] = {
      ...db.tables.cancellationRequest[0],
      status: "deciding",
      decidedById: "someone",
      decidedAt: new Date(NOW.getTime() - minutesAgo * 60_000),
    });
  const decision = { outcome: "cancelled" as const, plans: ["subscription:s1", "schedule:p1"], refundDecision: "none" as const, refundCents: null };

  claimedBy(2);
  const busy = await decideCancelRequest(res.id, decision, staff, NOW);
  assert.equal(!busy.ok && busy.status, 409);
  assert.match(!busy.ok ? busy.error : "", /Someone is deciding/);
  assert.equal(db.rows("subscription", { id: "s1" })[0].status, "active");
  assert.equal(!(await startSaveAttempt(res.id, staff, NOW)).ok, true, "no save attempt while it's being decided");

  claimedBy(11);
  const taken = await decideCancelRequest(res.id, decision, staff, NOW);
  assert.ok(taken.ok);
  const req = db.rows("cancellationRequest")[0];
  assert.deepEqual([req.status, req.outcome, req.decidedById], ["closed", "cancelled", "lisa"]);
  assert.equal(db.rows("subscription", { id: "s1" })[0].status, "cancelled");
});

test("if the claim is taken over mid-decision, this decision's outcome isn't written", async () => {
  setup();
  const res = await forward();
  assert.ok(res.ok);
  const subs = Reflect.get(prisma, "subscription") as { update: (a: unknown) => Promise<unknown> };
  const stop = subs.update;
  Reflect.set(subs, "update", async (a: unknown) => {
    db.tables.cancellationRequest[0] = { ...db.tables.cancellationRequest[0], decidedById: "someone", decidedAt: new Date(NOW.getTime() + 1) };
    return stop(a);
  });
  const out = await decideCancelRequest(res.id, { outcome: "cancelled", plans: ["subscription:s1"], refundDecision: "full", refundCents: null }, staff, NOW);
  assert.equal(!out.ok && out.status, 409);
  const req = db.rows("cancellationRequest")[0];
  assert.deepEqual([req.status, req.decidedById, req.outcome ?? null], ["deciding", "someone", null]);
});

test("if billing won't stop for a plan, the request stays open and says so", async () => {
  setup();
  const res = await forward();
  assert.ok(res.ok);
  const schedules = Reflect.get(prisma, "paymentSchedule") as { update: unknown };
  const stop = schedules.update;
  Reflect.set(schedules, "update", async () => {
    throw new Error("LunarPay didn't confirm the cancel.");
  });
  const decision = { outcome: "cancelled" as const, plans: ["subscription:s1", "schedule:p1"], refundDecision: "none" as const, refundCents: null };
  const out = await decideCancelRequest(res.id, decision, staff, NOW);
  assert.equal(!out.ok && out.status, 502);
  assert.match(!out.ok ? out.error : "", /LunarPay didn't confirm the cancel\. The request is still open/);
  const req = db.rows("cancellationRequest")[0];
  assert.deepEqual([req.status, req.decidedById, req.decidedAt], ["open", null, null], "the claim is given back");
  assert.deepEqual(req.cancelledPlans, ["subscription:s1"], "what did stop is remembered");
  assert.equal(db.rows("customer", { id: "c1" })[0].isActive, true);

  // Decided again once LunarPay answers.
  Reflect.set(schedules, "update", stop);
  const again = await decideCancelRequest(res.id, decision, staff, NOW);
  assert.ok(again.ok);
  assert.deepEqual(db.rows("cancellationRequest")[0].cancelledPlans, ["subscription:s1", "schedule:p1"]);
});

test("a failed decision after a save attempt goes back to save attempt", async () => {
  setup();
  const res = await forward();
  assert.ok(res.ok);
  assert.ok((await startSaveAttempt(res.id, staff, NOW)).ok);
  const subs = Reflect.get(prisma, "subscription") as { update: unknown };
  Reflect.set(subs, "update", async () => {
    throw new Error("LunarPay didn't confirm the cancel.");
  });
  const out = await decideCancelRequest(res.id, { outcome: "cancelled", plans: ["subscription:s1"], refundDecision: "none", refundCents: null }, staff, NOW);
  assert.equal(!out.ok && out.status, 502);
  assert.equal(db.rows("cancellationRequest")[0].status, "save_attempt");
});
