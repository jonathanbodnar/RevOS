import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { isolatePrisma } from "../test-helpers/prisma";
import { memoryDb } from "../test-helpers/memory-db";
import {
  cancelBillingRunningCheck,
  cancelMissingDetailsCheck,
  cardNoPlanCheck,
  churnChecks,
  duplicatePersonCheck,
  failedUnresolvedCheck,
  inactiveStillBillingCheck,
  pushNoCardCheck,
  rmrStartCheck,
} from "./churn";
import type { AnomalyItem } from "./types";

// Each churn/billing anomaly check against an in-memory database: what it
// finds, and the look-alikes it must leave alone. Made-up rows only; default
// settings (7 / 3 / 5 / 3 / 7 days, 120-day lookback).

const NOW = new Date("2027-01-20T15:00:00Z");
const d = (s: string) => new Date(`${s}T00:00:00Z`);
type Row = Record<string, unknown>;
const MODELS = [
  "customer",
  "subscription",
  "paymentSchedule",
  "charge",
  "careCredit",
  "flashConsult",
  "flashReport",
  "cancellationRequest",
  "paymentMethod",
  "lead",
  "clinic",
  "churnSettings",
];
let restore: () => void;
beforeEach(() => {
  restore = isolatePrisma();
});
afterEach(() => restore());

const seed = (tables: Record<string, Row[]>) => memoryDb(MODELS, { now: () => NOW, seed: tables });
const customer = (id: string, over: Row = {}) => ({ id, clinicId: "clinic-1", isActive: true, phone: null, email: null, autoInactiveAt: null, createdAt: d("2026-10-01"), updatedAt: d("2026-10-01"), ...over });
const sub = (id: string, customerId: string, over: Row = {}) => ({
  id,
  customerId,
  clinicId: "clinic-1",
  status: "active",
  amountCents: 26014,
  frequency: "monthly",
  startOn: null,
  nextPaymentOn: d("2027-02-01"),
  restartedFromId: null,
  createdAt: d("2026-10-01"),
  ...over,
});
const charge = (customerId: string, at: string, over: Row = {}) => ({ id: `ch-${customerId}-${at}`, customerId, clinicId: "clinic-1", status: "paid", amountCents: 150000, refundedCents: 0, followUpStatus: "new", createdAt: d(at), ...over });
const byCustomer = (items: AnomalyItem[]) => Object.fromEntries(items.map((i) => [i.customerId ?? i.href, i]));

test("every check has its own kind and a label", () => {
  assert.equal(new Set(churnChecks.map((c) => c.kind)).size, churnChecks.length);
  for (const c of churnChecks) assert.ok(c.label.length > 5, c.kind);
});

test("rmr_start: the first monthly payment must start about 30 days after the down payment", async () => {
  seed({
    customer: [customer("late"), customer("on-time"), customer("no-plan"), customer("gone", { isActive: false }), customer("care-credit")],
    charge: [charge("late", "2026-12-01"), charge("on-time", "2026-12-01"), charge("no-plan", "2026-12-05"), charge("gone", "2026-12-05")],
    careCredit: [{ id: "cc1", customerId: "care-credit", clinicId: "clinic-1", collectedOn: d("2026-11-01") }],
    subscription: [
      sub("s-late", "late", { startOn: d("2027-01-15") }),
      sub("s-on", "on-time", { startOn: d("2026-12-31") }),
      sub("s-cc", "care-credit", { startOn: d("2026-12-03") }),
    ],
  });
  const items = byCustomer(await rmrStartCheck.run(NOW));
  assert.deepEqual(Object.keys(items).sort(), ["late", "no-plan"]);
  assert.equal(items.late.title, "First monthly payment off schedule");
  assert.match(items.late.detail, /Down payment Dec 1, 2026\. First monthly payment Jan 15, 2027, 15 days late \(due about Dec 31, 2026\)/);
  assert.equal(items.late.href, "/clinic/customers/late");
  assert.equal(items["no-plan"].title, "No monthly plan after the down payment");
  assert.deepEqual(items["no-plan"].since, d("2027-01-04"));
});

test("cancel_billing_running: charged after asking, waiting too long, or decided but still billing", async () => {
  seed({
    customer: ["charged", "waiting", "fresh", "decided", "came-back"].map((id) => customer(id)),
    cancellationRequest: [
      { id: "r1", customerId: "charged", clinicId: "clinic-1", status: "open", outcome: null, receivedAt: d("2027-01-10"), decidedAt: null },
      { id: "r2", customerId: "waiting", clinicId: "clinic-1", status: "save_attempt", outcome: null, receivedAt: d("2027-01-10"), decidedAt: null },
      { id: "r3", customerId: "fresh", clinicId: "clinic-1", status: "open", outcome: null, receivedAt: d("2027-01-19"), decidedAt: null },
      { id: "r4", customerId: "decided", clinicId: "clinic-1", status: "closed", outcome: "cancelled", receivedAt: d("2027-01-02"), decidedAt: d("2027-01-05") },
      { id: "r5", customerId: "came-back", clinicId: "clinic-1", status: "closed", outcome: "cancelled", receivedAt: d("2027-01-02"), decidedAt: d("2027-01-05") },
    ],
    subscription: [
      sub("s1", "charged"),
      sub("s2", "waiting"),
      sub("s3", "fresh"),
      sub("s4", "decided"),
      sub("s5", "came-back", { createdAt: d("2027-01-15") }),
    ],
    paymentSchedule: [],
    charge: [charge("charged", "2027-01-12", { amountCents: 26014 }), charge("charged", "2026-12-12", { amountCents: 26014 })],
  });
  const items = byCustomer(await cancelBillingRunningCheck.run(NOW));
  assert.deepEqual(Object.keys(items).sort(), ["charged", "decided", "waiting"]);
  assert.equal(items.charged.detail, "Asked to cancel Jan 10, 2027. Charged $260.14 since (1 payment).");
  assert.equal(items.waiting.title, "Cancel request waiting, billing still on");
  assert.match(items.waiting.detail, /1 plan still billing; next payment Feb 1, 2027/);
  assert.equal(items.decided.detail, "Cancel decided Jan 5, 2027. Still active: $260.14 monthly.");
});

test("cancel_missing_details: a cancellation needs a written-notice date and a refund decision", async () => {
  seed({
    cancellationRequest: [
      { id: "r1", customerId: "no-notice", clinicId: "clinic-1", reason: "push", outcome: "cancelled", writtenNoticeOn: null, refundDecision: "none", receivedAt: d("2027-01-02"), decidedAt: d("2027-01-03") },
      { id: "r2", customerId: "both", clinicId: "clinic-1", reason: "cancellation", outcome: "cancelled", writtenNoticeOn: null, refundDecision: null, receivedAt: d("2027-01-02"), decidedAt: null },
      { id: "r3", customerId: "complete", clinicId: "clinic-1", reason: "cancellation", outcome: "cancelled", writtenNoticeOn: d("2027-01-01"), refundDecision: "full", receivedAt: d("2027-01-02"), decidedAt: d("2027-01-03") },
      { id: "r4", customerId: "kept", clinicId: "clinic-1", reason: "cancellation", outcome: "kept", writtenNoticeOn: null, refundDecision: null, receivedAt: d("2027-01-02"), decidedAt: d("2027-01-03") },
    ],
  });
  const items = byCustomer(await cancelMissingDetailsCheck.run(NOW));
  assert.deepEqual(Object.keys(items).sort(), ["both", "no-notice"]);
  assert.equal(items["no-notice"].detail, "Cancelled Jan 3, 2027 (Push (no card)). Missing: written-notice date.");
  assert.equal(items.both.detail, "Cancelled Jan 2, 2027 (Cancellation). Missing: written-notice date and refund decision.");
});

test("inactive_still_billing: an inactive patient with a plan still active", async () => {
  seed({
    customer: [customer("billing", { isActive: false, autoInactiveAt: d("2027-01-01") }), customer("ended", { isActive: false }), customer("active")],
    subscription: [sub("s1", "billing"), sub("s2", "ended", { status: "cancelled" }), sub("s3", "active")],
    paymentSchedule: [],
  });
  const items = byCustomer(await inactiveStillBillingCheck.run(NOW));
  assert.deepEqual(Object.keys(items), ["billing"]);
  assert.equal(items.billing.detail, "Marked inactive, but still active: $260.14 monthly. Next payment Feb 1, 2027.");
  assert.deepEqual(items.billing.since, d("2027-01-01"));
});

test("card_no_plan: a card saved a week ago with no plan running", async () => {
  seed({
    customer: [customer("idle"), customer("new-card"), customer("on-plan"), customer("left", { isActive: false })],
    paymentMethod: [
      { id: "pm1", customerId: "idle", isActive: true, createdAt: d("2027-01-01") },
      { id: "pm2", customerId: "new-card", isActive: true, createdAt: d("2027-01-18") },
      { id: "pm3", customerId: "on-plan", isActive: true, createdAt: d("2027-01-01") },
      { id: "pm4", customerId: "left", isActive: true, createdAt: d("2027-01-01") },
    ],
    subscription: [sub("s1", "on-plan")],
    paymentSchedule: [],
  });
  const items = byCustomer(await cardNoPlanCheck.run(NOW));
  assert.deepEqual(Object.keys(items), ["idle"]);
  assert.equal(items.idle.detail, "Card saved Jan 1, 2027. No plan is running.");
});

test("failed_unresolved: a decline with no follow-up and no payment since", async () => {
  seed({
    charge: [
      charge("open", "2027-01-05", { status: "failed", amountCents: 26014 }),
      charge("open", "2027-01-08", { status: "failed", amountCents: 26014 }),
      charge("paid-since", "2027-01-05", { status: "failed" }),
      charge("paid-since", "2027-01-08"),
      charge("recovered", "2027-01-05", { status: "failed", followUpStatus: "recovered" }),
      charge("recent", "2027-01-18", { status: "failed" }),
    ],
  });
  const items = byCustomer(await failedUnresolvedCheck.run(NOW));
  assert.deepEqual(Object.keys(items), ["open"]);
  assert.equal(items.open.detail, "2 failed payments since Jan 5, 2027 (latest $260.14). No payment since.");
});

test("duplicate_person: patients sharing a phone or email, and an unlinked lead with a patient's number", async () => {
  seed({
    clinic: [
      { id: "clinic-1", name: "North" },
      { id: "clinic-2", name: "South" },
    ],
    customer: [
      customer("a1", { phone: "(214) 555-0101", createdAt: d("2026-09-01") }),
      customer("a2", { phone: "2145550101", clinicId: "clinic-2", createdAt: d("2026-12-01") }),
      customer("b1", { email: "Pat@Example.com", createdAt: d("2026-09-01") }),
      customer("b2", { email: "pat@example.com ", createdAt: d("2026-11-01") }),
      customer("solo", { phone: "123", email: "nobody" }),
      customer("lead-match", { phone: "4695550199" }),
    ],
    lead: [
      { id: "l1", clinicId: "clinic-1", phone: "4695550199", customerId: null, createdAt: d("2026-12-10") },
      { id: "l2", clinicId: "clinic-2", phone: "4695550199", customerId: null, createdAt: d("2026-12-10") },
    ],
  });
  const items = byCustomer(await duplicatePersonCheck.run(NOW));
  assert.deepEqual(Object.keys(items).sort(), ["a1", "b1", "lead-match"]);
  assert.equal(items.a1.detail, "2 patient records share a phone number (North, South).");
  assert.deepEqual(items.a1.since, d("2026-12-01"));
  assert.equal(items.b1.detail, "2 patient records share an email (North).");
  assert.equal(items["lead-match"].title, "Lead not linked to the patient");
});

test("push_no_card: sold (or Push) on a flash report with no card after 3 days, and plans running with no card", async () => {
  seed({
    customer: [customer("sold-no-card"), customer("sold-card"), customer("plan-no-card")],
    flashReport: [
      { id: "fr1", clinicId: "clinic-1", day: "2027-01-10" },
      { id: "fr2", clinicId: "clinic-1", day: "2027-01-19" },
    ],
    flashConsult: [
      { id: "fc1", reportId: "fr1", customerId: "sold-no-card", status: "sold", time: "10:00" },
      { id: "fc2", reportId: "fr1", customerId: "sold-card", status: "sold", time: "11:00" },
      { id: "fc3", reportId: "fr1", customerId: null, status: "push", time: "14:30" },
      { id: "fc4", reportId: "fr2", customerId: null, status: "push", time: "09:00" },
      { id: "fc5", reportId: "fr1", customerId: null, status: "not_sold", time: "15:00" },
    ],
    paymentMethod: [{ id: "pm1", customerId: "sold-card", isActive: true, createdAt: d("2027-01-10") }],
    subscription: [sub("s1", "plan-no-card", { createdAt: d("2026-12-01") })],
  });
  const items = byCustomer(await pushNoCardCheck.run(NOW));
  assert.deepEqual(Object.keys(items).sort(), ["/admin/flash-reports/fr1#consult-fc3", "plan-no-card", "sold-no-card"]);
  assert.equal(items["sold-no-card"].detail, "Sold on the Jan 10, 2027 flash report. No card on file.");
  const push = items["/admin/flash-reports/fr1#consult-fc3"];
  assert.equal(push.customerId, null);
  assert.equal(push.detail, "Push on the Jan 10, 2027 flash report (14:30 consult). No patient record with a card yet.");
  assert.equal(items["plan-no-card"].title, "Plan running without a card");
});

test("the settings move the thresholds", async () => {
  seed({
    churnSettings: [{ id: "default", autoInactive: true, failedUnresolvedDays: 30, pushNoCardDays: 3, rmrToleranceDays: 20, cancelOpenDays: 3, cardNoPlanDays: 7, lookbackDays: 120 }],
    customer: [customer("late")],
    charge: [charge("late", "2026-12-01"), charge("open", "2027-01-05", { status: "failed" })],
    subscription: [sub("s-late", "late", { startOn: d("2027-01-15") })],
  });
  assert.equal((await rmrStartCheck.run(NOW)).length, 0, "15 days off is inside a 20-day tolerance");
  assert.equal((await failedUnresolvedCheck.run(NOW)).length, 0, "15 days is under a 30-day wait");
});
