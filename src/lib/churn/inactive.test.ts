import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../prisma";
import { isolatePrisma } from "../test-helpers/prisma";
import { memoryDb, type MemoryDb } from "../test-helpers/memory-db";
import { markInactiveIfPlansEnded, runInactivePass } from "./inactive";

// The inactive rule: a patient whose plans have all ended goes inactive (and
// back to active when RevOS marked them and a plan starts again); never anyone
// with an active plan or anyone who never had a plan. In-memory database;
// made-up ids only.

const NOW = new Date("2027-01-20T11:00:00Z");
type Row = Record<string, unknown>;
let restore: () => void;
let db: MemoryDb;
let guardCalls: Row[];

/** Install the in-memory tables, plus customer.updateMany's "no active plan" guard (a relation filter in Postgres). */
function setup(seed: Record<string, Row[]>) {
  db = memoryDb(["customer", "subscription", "paymentSchedule", "churnSettings", "auditLog"], { now: () => NOW, seed });
  guardCalls = [];
  const customers = Reflect.get(prisma, "customer") as { update: (a: unknown) => Promise<unknown> };
  Reflect.set(customers, "updateMany", async (a: { where: Row & { subscriptions?: unknown; schedules?: unknown }; data: Row }) => {
    guardCalls.push(a.where);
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
const customer = (id: string, over: Row = {}) => ({ id, clinicId: "clinic-1", isActive: true, autoInactiveAt: null, ...over });
const sub = (id: string, customerId: string, status: string, over: Row = {}) => ({
  id,
  customerId,
  status,
  cancelReason: status === "cancelled" ? "manual" : null,
  cancelledAt: status === "cancelled" ? new Date("2027-01-10T00:00:00Z") : null,
  ...over,
});

beforeEach(() => {
  restore = isolatePrisma();
});
afterEach(() => restore());

test("the last plan ending marks the patient inactive, with an audit row saying why", async () => {
  setup({
    customer: [customer("c1")],
    subscription: [sub("s1", "c1", "cancelled", { cancelReason: "auto_failed" })],
    paymentSchedule: [{ id: "p1", customerId: "c1", status: "completed" }],
  });
  assert.equal(await markInactiveIfPlansEnded("c1", { trigger: "test", now: NOW }), "marked");
  const c = db.rows("customer", { id: "c1" })[0];
  assert.equal(c.isActive, false);
  assert.deepEqual(c.autoInactiveAt, NOW);
  const audit = db.rows("auditLog")[0];
  assert.equal(audit.action, "customer.deactivate.auto");
  assert.equal(audit.actorRole, "SYSTEM");
  const meta = JSON.parse(String(audit.metadata));
  assert.equal(meta.trigger, "test");
  assert.equal(meta.plans, 2);
  // The UPDATE itself re-checks that no plan is active (a plan created a moment ago wins).
  assert.deepEqual(guardCalls[0].subscriptions, { none: { status: "active" } });
  assert.deepEqual(guardCalls[0].schedules, { none: { status: "active" } });
});

test("never a patient with an active plan, and never one who never had a plan", async () => {
  setup({
    customer: [customer("live-sub"), customer("live-plan"), customer("new")],
    subscription: [sub("s1", "live-sub", "active"), sub("s2", "live-plan", "cancelled")],
    paymentSchedule: [{ id: "p1", customerId: "live-plan", status: "active" }],
  });
  assert.equal(await markInactiveIfPlansEnded("live-sub", { trigger: "t", now: NOW }), "has_active_plan");
  assert.equal(await markInactiveIfPlansEnded("live-plan", { trigger: "t", now: NOW }), "has_active_plan");
  assert.equal(await markInactiveIfPlansEnded("new", { trigger: "t", now: NOW }), "no_plans");
  assert.equal(db.rows("customer", { isActive: false }).length, 0);
  assert.equal(db.rows("auditLog").length, 0);
  // A decided cancel request ends it even for someone who never got a plan.
  assert.equal(await markInactiveIfPlansEnded("new", { trigger: "cancel_request", now: NOW, evenWithoutPlans: true }), "marked");
});

test("a plan that turns active between the check and the write keeps the patient active", async () => {
  setup({ customer: [customer("c1")], subscription: [sub("s1", "c1", "cancelled")] });
  // Someone restarts billing right after the read.
  const subs = Reflect.get(prisma, "subscription") as { findMany: (a: unknown) => Promise<Row[]> };
  const read = subs.findMany;
  Reflect.set(subs, "findMany", async (a: unknown) => {
    const rows = await read(a);
    db.tables.subscription.push(sub("s2", "c1", "active"));
    return rows;
  });
  assert.equal(await markInactiveIfPlansEnded("c1", { trigger: "t", now: NOW }), "unchanged");
  assert.equal(db.rows("customer", { id: "c1" })[0].isActive, true);
});

test("a person marking someone active sticks: the nightly pass leaves them until a later plan ends", async () => {
  setup({
    // Plan ended Jan 10; Lisa set them active again by hand on Jan 15.
    customer: [customer("kept", { activeSetByPersonAt: new Date("2027-01-15T00:00:00Z") })],
    subscription: [sub("s1", "kept", "cancelled")],
  });
  assert.equal((await runInactivePass({ now: NOW, dryRun: true })).toDeactivate, 0);
  const pass = await runInactivePass({ now: NOW });
  assert.equal(pass.deactivated, 0);
  assert.equal(await markInactiveIfPlansEnded("kept", { trigger: "t", now: NOW }), "set_by_person");
  assert.equal(db.rows("customer", { id: "kept" })[0].isActive, true);
  assert.equal(guardCalls.length, 0, "nothing even tried to write");

  // A newer plan that ends after her choice marks them again.
  db.tables.subscription.push(sub("s2", "kept", "cancelled", { cancelledAt: new Date("2027-01-18T00:00:00Z") }));
  const later = await runInactivePass({ now: NOW });
  assert.equal(later.deactivated, 1);
  assert.equal(db.rows("customer", { id: "kept" })[0].isActive, false);
  assert.deepEqual(guardCalls.at(-1)?.OR, [
    { activeSetByPersonAt: null },
    { activeSetByPersonAt: { lt: new Date("2027-01-18T00:00:00Z") } },
  ]);
});

test("the guarded update refuses when a person set them active between the read and the write", async () => {
  setup({ customer: [customer("c1")], subscription: [sub("s1", "c1", "cancelled")] });
  const subs = Reflect.get(prisma, "subscription") as { findMany: (a: unknown) => Promise<Row[]> };
  const read = subs.findMany;
  Reflect.set(subs, "findMany", async (a: unknown) => {
    const rows = await read(a);
    // A new row object, so the copy already read stays as it was.
    db.tables.customer[0] = { ...db.tables.customer[0], activeSetByPersonAt: new Date("2027-01-19T00:00:00Z") };
    return rows;
  });
  assert.equal(await markInactiveIfPlansEnded("c1", { trigger: "t", now: NOW }), "unchanged");
  assert.equal(db.rows("customer", { id: "c1" })[0].isActive, true);
});

test("a decided cancel request still marks someone a person set active earlier", async () => {
  setup({
    customer: [customer("c1", { activeSetByPersonAt: new Date("2027-01-15T00:00:00Z") })],
    subscription: [sub("s1", "c1", "cancelled")],
  });
  assert.equal(await markInactiveIfPlansEnded("c1", { trigger: "cancel_request", now: NOW, evenWithoutPlans: true }), "marked");
});

test("the setting turns it off", async () => {
  setup({
    customer: [customer("c1")],
    subscription: [sub("s1", "c1", "cancelled")],
    churnSettings: [{ id: "default", autoInactive: false, failedUnresolvedDays: 7, pushNoCardDays: 3, rmrToleranceDays: 5, cancelOpenDays: 3, cardNoPlanDays: 7, lookbackDays: 120 }],
  });
  assert.equal(await markInactiveIfPlansEnded("c1", { trigger: "t", now: NOW }), "disabled");
  const pass = await runInactivePass({ now: NOW });
  assert.equal(pass.enabled, false);
  assert.equal(pass.deactivated, 0);
  // A dry run still says what turning it on would do.
  assert.equal((await runInactivePass({ now: NOW, dryRun: true })).toDeactivate, 1);
  assert.equal(db.rows("customer", { id: "c1" })[0].isActive, true);
});

test("the nightly pass: ended plans go inactive, RevOS's own inactive patients with a new plan come back, people's choices stay", async () => {
  setup({
    customer: [
      customer("ended"),
      customer("still-on"),
      customer("never"),
      customer("auto-back", { isActive: false, autoInactiveAt: new Date("2026-12-01T00:00:00Z") }),
      customer("by-hand", { isActive: false, autoInactiveAt: null }),
    ],
    subscription: [
      sub("s1", "ended", "cancelled"),
      sub("s2", "still-on", "active"),
      sub("s3", "auto-back", "active"),
      sub("s4", "by-hand", "active"),
    ],
  });
  const dry = await runInactivePass({ now: NOW, dryRun: true });
  assert.deepEqual([dry.toDeactivate, dry.toReactivate, dry.deactivated, dry.reactivated], [1, 1, 0, 0]);
  assert.equal(db.rows("customer", { id: "ended" })[0].isActive, true, "a dry run changes nothing");

  const pass = await runInactivePass({ now: NOW });
  assert.deepEqual([pass.deactivated, pass.reactivated, pass.more], [1, 1, false]);
  const state = Object.fromEntries(db.rows("customer").map((c) => [c.id, c.isActive]));
  assert.deepEqual(state, { ended: false, "still-on": true, never: true, "auto-back": true, "by-hand": false });
  assert.equal(db.rows("customer", { id: "auto-back" })[0].autoInactiveAt, null);
  assert.deepEqual(
    db.rows("auditLog").map((a) => a.action).sort(),
    ["customer.activate.auto", "customer.deactivate.auto"],
  );
  // Running again changes nothing.
  const again = await runInactivePass({ now: NOW });
  assert.deepEqual([again.deactivated, again.reactivated], [0, 0]);
});
