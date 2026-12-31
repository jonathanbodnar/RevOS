import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../prisma";
import { isolatePrisma } from "../test-helpers/prisma";
import { memoryDb, type MemoryDb } from "../test-helpers/memory-db";
import { applyDisputeBilling, patientHolds, resumePlan, stillBillingFor, unblockCard } from "./billing-hold";

// Holding billing on a disputed card, against an in-memory database. Made-up ids only.

type Row = Record<string, unknown>;
let db: MemoryDb;
let restore: () => void;
const NOW = new Date("2027-01-05T15:00:00Z");
const lisa = { id: "u-lisa", role: "SUPER_ADMIN" };

beforeEach(() => {
  restore = isolatePrisma();
  db = memoryDb(["dispute", "charge", "paymentMethod", "subscription", "paymentSchedule", "billingAttempt", "auditLog"], { now: () => NOW });
  // memoryDb ignores select/include: the joins these reads use.
  const card = (id: unknown) => db.tables.paymentMethod.find((p) => p.id === id) ?? null;
  const findDispute = prisma.dispute.findUnique.bind(prisma.dispute);
  mock.method(prisma.dispute, "findUnique", async (a: Row) => {
    const d = (await findDispute(a as never)) as Row | null;
    return d ? { ...d, charge: db.tables.charge.find((c) => c.id === d.chargeId) ?? null } : null;
  });
  for (const model of ["subscription", "paymentSchedule"] as const) {
    const delegate = prisma[model] as unknown as { findMany: (a: Row) => Promise<Row[]> };
    const base = delegate.findMany.bind(delegate);
    mock.method(delegate, "findMany", async (a: Row = {}) => (await base(a)).map((r) => ({ ...r, paymentMethod: card(r.paymentMethodId) })));
  }
  const findCard = prisma.paymentMethod.findUnique.bind(prisma.paymentMethod);
  mock.method(prisma.paymentMethod, "findUnique", async (a: Row) => {
    const r = (await findCard(a as never)) as Row | null;
    return r ? { ...r, customer: { clinicId: "clinic-a" } } : null;
  });

  db.tables.paymentMethod.push(
    { id: "pm-1", customerId: "cust-1", lastDigits: "4242", expMonth: "09", expYear: "28", isActive: true, blockedAt: null, fortisAccountVaultId: "v1" },
    // The same card saved twice before Dec 2026.
    { id: "pm-1b", customerId: "cust-1", lastDigits: "4242", expMonth: "09", expYear: "28", isActive: true, blockedAt: null, fortisAccountVaultId: null },
    { id: "pm-2", customerId: "cust-1", lastDigits: "1111", expMonth: "01", expYear: "30", isActive: true, blockedAt: null, fortisAccountVaultId: "v2" },
  );
  db.tables.charge.push({ id: "ch-1", customerId: "cust-1", paymentMethodId: "pm-1", fortisTransactionId: "t-1", paymentLinkId: null });
  db.tables.subscription.push(
    // The plan the charge came from, since moved to the other card.
    { id: "sub-src", customerId: "cust-1", clinicId: "clinic-a", status: "active", heldAt: null, paymentMethodId: "pm-2", amountCents: 26014, frequency: "monthly", nextPaymentOn: new Date("2027-01-09T00:00:00Z") },
    { id: "sub-dup", customerId: "cust-1", clinicId: "clinic-a", status: "active", heldAt: null, paymentMethodId: "pm-1b", amountCents: 26014, frequency: "monthly", nextPaymentOn: new Date("2027-01-20T00:00:00Z") },
    { id: "sub-other", customerId: "cust-1", clinicId: "clinic-a", status: "active", heldAt: null, paymentMethodId: "pm-2", amountCents: 10000, frequency: "monthly", nextPaymentOn: new Date("2027-01-15T00:00:00Z") },
    { id: "sub-old", customerId: "cust-1", clinicId: "clinic-a", status: "cancelled", heldAt: null, paymentMethodId: "pm-1", amountCents: 26014, frequency: "monthly", nextPaymentOn: null },
  );
  db.tables.billingAttempt.push({ id: "att-1", kind: "subscription", targetId: "sub-src", chargeId: "ch-1", fortisTransactionId: "t-1" });
});
afterEach(() => {
  mock.restoreAll();
  restore();
});

const dispute = (over: Row = {}): Row => {
  const d: Row = { id: `d-${db.tables.dispute.length + 1}`, caseNumber: `c-${db.tables.dispute.length + 1}`, chargeId: "ch-1", customerId: "cust-1", clinicId: "clinic-a", last4: "4242", status: "OPEN", firstImport: false, billingAction: null, ...over };
  db.tables.dispute.push(d);
  return d;
};
const sub = (id: string) => db.tables.subscription.find((s) => s.id === id)!;
const card = (id: string) => db.tables.paymentMethod.find((p) => p.id === id)!;
const audits = (action: string) => db.tables.auditLog.filter((a) => a.action === action);

test("a new case holds the plan it came from and every plan on the disputed card, blocks the card and its copies, once", async () => {
  const d = dispute();
  const o = await applyDisputeBilling(d.id as string, { historic: false, now: NOW });
  assert.equal(o.action, "held");
  assert.deepEqual(o.held.map((p) => p.id).sort(), ["sub-dup", "sub-src"]);
  assert.deepEqual(o.blockedCardIds.sort(), ["pm-1", "pm-1b"]);
  assert.deepEqual(o.stillBilling.map((p) => [p.id, p.last4]), [["sub-other", "1111"]]);
  assert.equal(sub("sub-src").heldReason, "card_disputed");
  assert.equal(sub("sub-src").heldDisputeId, d.id);
  assert.equal(sub("sub-other").heldAt, null, "another card keeps billing");
  assert.equal(sub("sub-old").heldAt, null, "a cancelled plan isn't touched");
  assert.equal(card("pm-2").blockedAt, null);
  assert.equal(db.tables.dispute[0].billingAction, "held");
  const meta = JSON.parse(String(audits("dispute.billing_held")[0].metadata));
  assert.deepEqual([meta.subscriptionIds.sort(), meta.cardIds.sort()], [["sub-dup", "sub-src"], ["pm-1", "pm-1b"]]);
  assert.equal(audits("dispute.card_blocked").length, 1);
  // Once per case.
  const again = await applyDisputeBilling(d.id as string, { historic: false, now: NOW });
  assert.equal(again.action, "held");
  assert.equal(audits("dispute.billing_held").length, 1);
});

test("first-import cases are history: never hold; block the card only when nothing active uses it", async () => {
  const inUse = dispute({ firstImport: true });
  assert.equal((await applyDisputeBilling(inUse.id as string, { historic: true, now: NOW })).action, "historic_in_use");
  assert.equal(card("pm-1").blockedAt, null);
  assert.equal(sub("sub-dup").heldAt, null);
  for (const s of db.tables.subscription) s.status = "cancelled";
  const free = dispute({ firstImport: true });
  const o = await applyDisputeBilling(free.id as string, { historic: true, now: NOW });
  assert.equal(o.action, "historic");
  assert.deepEqual(o.blockedCardIds.sort(), ["pm-1", "pm-1b"]);
  assert.equal(audits("dispute.billing_held").length, 0);
});

test("a case that arrives already reversed, or isn't matched yet, holds nothing", async () => {
  assert.equal((await applyDisputeBilling(dispute({ status: "REVERSED" }).id as string, { historic: false, now: NOW })).action, "reversed");
  const unmatched = dispute({ chargeId: null });
  assert.equal((await applyDisputeBilling(unmatched.id as string, { historic: false, now: NOW })).action, "unmatched");
  assert.equal(unmatched.billingAction, null, "tried again once it's matched");
  assert.equal(card("pm-1").blockedAt, null);
});

test("resume: needs a card without a dispute and a date that isn't past; then bills from that day on that card", async () => {
  await applyDisputeBilling(dispute().id as string, { historic: false, now: NOW });
  await assert.rejects(resumePlan({ kind: "subscription", id: "sub-dup", nextDay: "2027-01-20" }, lisa, NOW), /Pick a different card/);
  await assert.rejects(resumePlan({ kind: "subscription", id: "sub-dup", nextDay: "2027-01-20", paymentMethodId: "pm-1" }, lisa, NOW), /dispute with the bank/);
  await assert.rejects(resumePlan({ kind: "subscription", id: "sub-dup", nextDay: "2027-01-01", paymentMethodId: "pm-2" }, lisa, NOW), /past/);
  await resumePlan({ kind: "subscription", id: "sub-dup", nextDay: "2027-01-20", paymentMethodId: "pm-2" }, lisa, NOW);
  const s = sub("sub-dup");
  assert.deepEqual([s.heldAt, s.paymentMethodId, (s.nextPaymentOn as Date).toISOString().slice(0, 10), s.consecutiveFailures], [null, "pm-2", "2027-01-20", 0]);
  assert.equal(JSON.parse(String(audits("dispute.billing_resumed")[0].metadata)).cardChanged, true);
  await assert.rejects(resumePlan({ kind: "subscription", id: "sub-dup", nextDay: "2027-01-20", paymentMethodId: "pm-2" }, lisa, NOW), /isn't on hold/);
  // Its source plan is on another card already: resumes on its own card.
  await resumePlan({ kind: "subscription", id: "sub-src", nextDay: "2027-01-09" }, lisa, NOW);
  assert.equal(sub("sub-src").heldAt, null);
});

test("unblocking a card lets RevOS charge it again; its held plans stay held", async () => {
  await applyDisputeBilling(dispute().id as string, { historic: false, now: NOW });
  await unblockCard("pm-1", lisa);
  assert.equal(card("pm-1").blockedAt, null);
  assert.equal(card("pm-1b").blockedAt, null, "its duplicate row too");
  assert.notEqual(sub("sub-dup").heldAt, null);
  assert.equal(audits("dispute.card_unblocked").length, 1);
  await assert.rejects(unblockCard("pm-1", lisa), /isn't blocked/);
});

test("the hold controls get each patient's held plans and every active card, blocked ones flagged", async () => {
  await applyDisputeBilling(dispute().id as string, { historic: false, now: NOW });
  const h = (await patientHolds(["cust-1"], NOW)).get("cust-1")!;
  assert.deepEqual(h.plans.map((p) => [p.id, p.defaultDay]).sort(), [["sub-dup", "2027-01-20"], ["sub-src", "2027-01-09"]]);
  assert.deepEqual(h.cards.map((c) => [c.id, c.blocked]).sort(), [["pm-1", true], ["pm-1b", true], ["pm-2", false]]);
  assert.deepEqual((await stillBillingFor("cust-1")).map((p) => p.id), ["sub-other"]);
});

test("a plan on the disputed card is held whoever's it is, and the card stops being the default", async () => {
  card("pm-1").isDefault = true;
  db.tables.subscription.push({ id: "sub-family", customerId: "cust-2", clinicId: "clinic-a", status: "active", heldAt: null, paymentMethodId: "pm-1", amountCents: 26014, frequency: "monthly", nextPaymentOn: new Date("2027-01-12T00:00:00Z") });
  const o = await applyDisputeBilling(dispute().id as string, { historic: false, now: NOW });
  assert.ok(o.held.some((p) => p.id === "sub-family"));
  assert.equal(card("pm-1").isDefault, false);
  assert.equal(card("pm-2").isDefault, true, "the next card without a dispute is the default now");
  // The historic check looks at the card the same way.
  for (const s of db.tables.subscription) Object.assign(s, { status: s.id === "sub-family" ? "active" : "cancelled", heldAt: null });
  for (const c of db.tables.paymentMethod) c.blockedAt = null;
  assert.equal((await applyDisputeBilling(dispute({ firstImport: true }).id as string, { historic: true, now: NOW })).action, "historic_in_use");
});

test("a case another sync is working on isn't held twice; a claim that never finished is taken over", async () => {
  const d = dispute({ billingAction: "claimed", billingActionAt: new Date(NOW.getTime() - 60_000) });
  assert.equal((await applyDisputeBilling(d.id as string, { historic: false, now: NOW })).action, "claimed");
  assert.equal(sub("sub-src").heldAt, null);
  d.billingActionAt = new Date(NOW.getTime() - 60 * 60_000);
  assert.equal((await applyDisputeBilling(d.id as string, { historic: false, now: NOW })).action, "held");
  assert.equal(db.tables.dispute.find((x) => x.id === d.id)!.billingAction, "held");
});

test("resume refuses a card that isn't connected to Fortis", async () => {
  await applyDisputeBilling(dispute().id as string, { historic: false, now: NOW });
  db.tables.paymentMethod.push({ id: "pm-3", customerId: "cust-1", lastDigits: "7777", expMonth: "02", expYear: "31", isActive: true, blockedAt: null, fortisAccountVaultId: null });
  await assert.rejects(resumePlan({ kind: "subscription", id: "sub-dup", nextDay: "2027-01-20", paymentMethodId: "pm-3" }, lisa, NOW), /isn't connected to Fortis/);
});

test("resuming a payment plan moves its unpaid installments together, keeping their spacing", async () => {
  db.tables.paymentSchedule.push({
    id: "plan-1", customerId: "cust-1", clinicId: "clinic-a", status: "active", heldAt: null, paymentMethodId: "pm-1", totalAmountCents: 60000,
    paymentsJson: JSON.stringify([
      { id: "i1", amount: 20000, date: "2026-12-01", status: "paid" },
      { id: "i2", amount: 20000, date: "2026-12-20", status: "pending" },
      { id: "i3", amount: 20000, date: "2027-01-20", status: "pending" },
    ]),
  });
  await applyDisputeBilling(dispute().id as string, { historic: false, now: NOW });
  const plan = () => db.tables.paymentSchedule.find((p) => p.id === "plan-1")!;
  assert.notEqual(plan().heldAt, null);
  await resumePlan({ kind: "schedule", id: "plan-1", nextDay: "2027-01-10", paymentMethodId: "pm-2" }, lisa, NOW);
  const items = JSON.parse(String(plan().paymentsJson)) as { id: string; date: string }[];
  assert.deepEqual(items.map((i) => i.date), ["2026-12-01", "2027-01-10", "2027-02-10"]);
  assert.equal(plan().heldAt, null);
});

test("unblock clears every row of the card the block would carry to: same last 4 and type, any expiry, removed too", async () => {
  for (const c of db.tables.paymentMethod) c.sourceType = "cc";
  db.tables.paymentMethod.push({ id: "pm-1-old", customerId: "cust-1", lastDigits: "4242", sourceType: "cc", expMonth: "09", expYear: "25", isActive: false, blockedAt: new Date("2026-12-01T00:00:00Z"), fortisAccountVaultId: null });
  await applyDisputeBilling(dispute().id as string, { historic: false, now: NOW });
  await unblockCard("pm-1", lisa);
  assert.deepEqual(["pm-1", "pm-1b", "pm-1-old"].map((id) => card(id).blockedAt), [null, null, null]);
  assert.notEqual(card("pm-2").blockedAt, undefined);
});

test("when a block moves the default, it goes to the newest card linked to Fortis; with none, there's no default", async () => {
  card("pm-1").isDefault = true;
  card("pm-2").fortisAccountVaultId = null;
  await applyDisputeBilling(dispute().id as string, { historic: false, now: NOW });
  assert.deepEqual(db.tables.paymentMethod.filter((c) => c.isDefault).map((c) => c.id), []);
});
