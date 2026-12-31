import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../prisma";
import { isolatePrisma } from "../test-helpers/prisma";
import { memoryDb, type MemoryDb } from "../test-helpers/memory-db";
import { fortis, type FortisChargeback, type FortisTransaction } from "../fortis";
import { disputeSlackText, numberCycles, syncDisputes, toCases } from "./fortis-sync";
import { cycleLabel, disputeStatusLabel, refundedAndChargedBack } from "./labels";
import { hasOpenDispute, patientDisputes } from "./queries";
import { markDisputeHandled } from "./handle";

// Disputes from Fortis's chargeback report, against an in-memory database and
// Fortis. Made-up ids, cases and amounts only.

type Row = Record<string, unknown>;
let db: MemoryDb;
let restorePrisma: () => void;
let report: FortisChargeback[];
let sales: FortisTransaction[];
let slack: { channel: string; text: string }[];
let slackAnswer: { ok: boolean; error?: string };
const clock = new Date("2026-12-29T18:00:00Z");
const ts = (iso: string) => Math.floor(Date.parse(iso) / 1000);
const T = (n: number) => `31f1000000000000000000${String(n).padStart(2, "0")}`;

const cb = (over: Partial<FortisChargeback>): FortisChargeback => ({
  sequence_case: "7600000001",
  order_number: "100000000001",
  last_four_digits: "4242",
  account_type: "VISA",
  transaction_amount: 26014,
  reason: "Cancelled recurring payment",
  status: "OPEN",
  transaction_date_ts: ts("2026-12-08T00:00:00Z"),
  date_received_ts: ts("2026-12-17T00:00:00Z"),
  ...over,
});
const sale = (id: string, order: string, amount = 26014): FortisTransaction => ({ id, order_number: order, status_code: 101, transaction_amount: amount });

function seed(over: { charges?: Row[] } = {}) {
  db.tables.clinic.push({ id: "clinic-a", name: "Oak Clinic " });
  db.tables.implementor.push({ id: "imp-1", name: "Imp One" });
  db.tables.customer.push({ id: "cust-1", clinicId: "clinic-a", firstName: "Pat", lastName: "Example", implementorId: "imp-1", implementor: { name: "Imp One" }, isActive: true });
  for (const c of over.charges ?? [
    { id: "ch-1", customerId: "cust-1", clinicId: "clinic-a", amountCents: 26014, refundedCents: 0, status: "paid", fortisTransactionId: T(1), createdAt: new Date("2026-12-09T02:00:00Z"), customer: { clinicId: "clinic-a" } },
  ]) db.tables.charge.push(c);
}

/** memoryDb ignores include/select and relation filters: the joins and the card filter come from here. */
function withJoins() {
  const charges = prisma.charge.findMany.bind(prisma.charge);
  mock.method(prisma.charge, "findMany", async (a: { where?: Row } = {}) => {
    const { paymentMethod, ...where } = (a.where ?? {}) as Row & { paymentMethod?: { lastDigits: string } };
    const rows = (await charges({ ...a, where } as never)) as Row[];
    return paymentMethod ? rows.filter((r) => (r.paymentMethod as { lastDigits?: string } | undefined)?.lastDigits === paymentMethod.lastDigits) : rows;
  });
  const base = prisma.dispute.findMany.bind(prisma.dispute);
  mock.method(prisma.dispute, "findMany", async (a: Row = {}) => {
    const rows = (await base(a as never)) as Row[];
    return rows.map((r) => ({
      ...r,
      clinic: db.tables.clinic.find((c) => c.id === r.clinicId) ?? null,
      customer: db.tables.customer.find((c) => c.id === r.customerId) ?? null,
    }));
  });
}

beforeEach(() => {
  restorePrisma = isolatePrisma();
  db = memoryDb(["dispute", "charge", "customer", "clinic", "implementor", "auditLog", "subscription", "paymentSchedule", "paymentMethod", "billingAttempt"], { now: () => clock });
  withJoins();
  report = [];
  sales = [];
  slack = [];
  slackAnswer = { ok: true };
  process.env.FIELD_ENCRYPTION_KEY ??= "11".repeat(32);
  process.env.FORTIS_DEVELOPER_ID = "dev";
  process.env.FORTIS_USER_ID = "user";
  process.env.FORTIS_USER_API_KEY = "key";
  process.env.FORTIS_LOCATION_ID = "loc";
  process.env.SLACK_BOT_TOKEN = "xoxb-test";
  process.env.SLACK_ALERT_CHANNEL = "C-ALERTS";
  process.env.NEXT_PUBLIC_APP_URL = "https://revosportal.test";
  delete process.env.FAILED_PAYMENT_WEBHOOK_INCLUDE_PII;
  mock.method(fortis, "listChargebacks", async (page: number) => ({ list: page === 1 ? report : [], more: false }));
  mock.method(fortis, "findByOrderNumbers", async (orders: string[]) => sales.filter((s) => orders.includes(String(s.order_number))));
  mock.method(globalThis, "fetch", async (_url: string, init: { body: string }) => {
    const b = JSON.parse(init.body) as { channel: string; text: string };
    slack.push({ channel: b.channel, text: b.text });
    return new Response(JSON.stringify(slackAnswer), { status: 200, headers: { "Content-Type": "application/json" } });
  });
  mock.method(console, "info", () => {});
  mock.method(console, "error", () => {});
});
afterEach(() => {
  mock.restoreAll();
  restorePrisma();
});

const disputes = () => db.tables.dispute;
const audits = (action: string) => db.tables.auditLog.filter((a) => a.action === action);

test("cases on one sale are numbered by when they came: the later one is a pre-arbitration", () => {
  const cases = toCases([
    cb({ sequence_case: "B", date_received_ts: ts("2026-12-27T00:00:00Z") }),
    cb({ sequence_case: "A", date_received_ts: ts("2026-12-01T00:00:00Z"), status: "REVERSED" }),
    cb({ sequence_case: "C", order_number: "100000000002" }),
    cb({ sequence_case: "" }),
  ]);
  assert.deepEqual(cases.map((c) => [c.caseNumber, c.cycle]), [["B", 2], ["A", 1], ["C", 1]]);
  assert.equal(cycleLabel(2), "Pre-arbitration / 2nd");
  assert.equal(cycleLabel(3), "3rd");
  assert.equal(cycleLabel(11), "11th");
  assert.equal(disputeStatusLabel("REVERSED"), "Reversed (money back to us)");
});

test("the first import keeps every case, matched by order number, and posts one summary instead of an alert each", async () => {
  seed();
  report = [cb({}), cb({ sequence_case: "7600000002", order_number: "100000000099", last_four_digits: "1111" })];
  sales = [sale(T(1), "100000000001")];
  const r = await syncDisputes(clock);
  assert.equal(r.firstImport, true);
  assert.deepEqual([r.cases, r.created, r.unmatched], [2, 2, 1]);
  const d = disputes().find((x) => x.caseNumber === "7600000001")!;
  assert.deepEqual([d.chargeId, d.customerId, d.clinicId, d.matchedBy, d.fortisTransactionId], ["ch-1", "cust-1", "clinic-a", "order_number", T(1)]);
  assert.equal(slack.length, 1);
  assert.match(slack[0].text, /RevOS now tracks card disputes from Fortis/);
  assert.match(slack[0].text, /2 cases on 2 payments so far, 2 open/);
  assert.equal(audits("dispute.received").length, 2);
  // Nothing new: a second run posts nothing.
  const again = await syncDisputes(clock);
  assert.deepEqual([again.created, again.statusChanged, slack.length], [0, 0, 1]);
});

test("a new case after the first import is alerted once, with the plan still billing and the implementor", async () => {
  seed();
  // Imported two days ago (the first import is long done).
  const earlier = new Date(clock.getTime() - 2 * 24 * 60 * 60 * 1000);
  db.tables.dispute.push({ id: "old", caseNumber: "old-1", status: "CLOSED", amountCents: 100, cycle: 1, alertedAt: earlier, statusChangedAt: earlier, firstSeenAt: earlier, matchedBy: "none" });
  db.tables.subscription.push({ id: "sub-1", customerId: "cust-1", status: "active", nextPaymentOn: new Date("2027-01-09T00:00:00Z") });
  report = [cb({}), cb({ sequence_case: "old-1", order_number: "1", status: "CLOSED", transaction_amount: 100 })];
  sales = [sale(T(1), "100000000001")];
  const r = await syncDisputes(clock);
  assert.deepEqual([r.firstImport, r.created, r.alerts.sent], [false, 1, 1]);
  assert.equal(slack.length, 1);
  const t = slack[0].text;
  assert.equal(slack[0].channel, "C-ALERTS");
  assert.match(t, /Card dispute\* · Oak Clinic/);
  assert.match(t, /\$260\.14 charged Dec 8, 2026 · received Dec 17, 2026 · 1st case · Open/);
  assert.match(t, /Reason: Cancelled recurring payment/);
  assert.match(t, /Implementor: Imp One/);
  assert.match(t, /Still billing: subscription, next Jan 9, 2027/);
  assert.match(t, /revosportal\.test\/clinic\/customers\/cust-1\|Open the patient/);
  assert.doesNotMatch(t, /Pat|Example|4242/, "no name or card without the PII setting");
  assert.equal(audits("dispute.alert").filter((a) => JSON.parse(String(a.metadata)).accepted).length, 1);
  await syncDisputes(clock);
  assert.equal(slack.length, 1, "never twice for the same case and status");
});

test("a new case puts the plan on the disputed card on hold before its alert, which says what's held and what still bills", async () => {
  seed({
    charges: [
      { id: "ch-1", customerId: "cust-1", clinicId: "clinic-a", amountCents: 26014, refundedCents: 0, status: "paid", fortisTransactionId: T(1), paymentMethodId: "pm-1", paymentLinkId: null, createdAt: new Date("2026-12-09T02:00:00Z"), customer: { clinicId: "clinic-a" } },
    ],
  });
  const earlier = new Date(clock.getTime() - 2 * 24 * 60 * 60 * 1000);
  db.tables.dispute.push({ id: "old", caseNumber: "old-1", status: "CLOSED", amountCents: 100, cycle: 1, alertedAt: earlier, statusChangedAt: earlier, firstSeenAt: earlier, matchedBy: "none", firstImport: true, billingAction: "historic" });
  db.tables.auditLog.push({ id: "summary", action: "dispute.alert", targetType: "Dispute", targetId: "ALL", metadata: "{}", createdAt: earlier });
  db.tables.paymentMethod.push(
    { id: "pm-1", customerId: "cust-1", lastDigits: "4242", expMonth: "09", expYear: "28", isActive: true, blockedAt: null },
    { id: "pm-9", customerId: "cust-1", lastDigits: "1111", expMonth: "01", expYear: "30", isActive: true, blockedAt: null },
  );
  db.tables.subscription.push(
    { id: "sub-1", customerId: "cust-1", status: "active", heldAt: null, paymentMethodId: "pm-1", nextPaymentOn: new Date("2027-01-09T00:00:00Z") },
    { id: "sub-2", customerId: "cust-1", status: "active", heldAt: null, paymentMethodId: "pm-9", nextPaymentOn: new Date("2027-01-15T00:00:00Z") },
  );
  // memoryDb ignores include/select: the charge on the case, the card on each plan.
  const findDispute = prisma.dispute.findUnique.bind(prisma.dispute);
  mock.method(prisma.dispute, "findUnique", async (a: Row) => {
    const d = (await findDispute(a as never)) as Row | null;
    return d ? { ...d, charge: db.tables.charge.find((c) => c.id === d.chargeId) ?? null } : null;
  });
  const subs = prisma.subscription.findMany.bind(prisma.subscription);
  mock.method(prisma.subscription, "findMany", async (a: Row = {}) =>
    ((await subs(a as never)) as Row[]).map((r) => ({ ...r, paymentMethod: db.tables.paymentMethod.find((p) => p.id === r.paymentMethodId) ?? null })),
  );
  report = [cb({}), cb({ sequence_case: "old-1", order_number: "1", status: "CLOSED", transaction_amount: 100 })];
  sales = [sale(T(1), "100000000001")];
  const r = await syncDisputes(clock);
  assert.deepEqual([r.firstImport, r.created, r.billing.held], [false, 1, 1]);
  assert.notEqual(db.tables.subscription.find((x) => x.id === "sub-1")!.heldAt, null);
  assert.equal(db.tables.subscription.find((x) => x.id === "sub-2")!.heldAt, null);
  assert.notEqual(db.tables.paymentMethod.find((x) => x.id === "pm-1")!.blockedAt, null);
  assert.equal(slack.length, 1);
  assert.match(slack[0].text, /Billing held for subscription \(was due Jan 9, 2027\): the disputed card is blocked/);
  assert.match(slack[0].text, /Still billing: subscription on ••1111, next Jan 15, 2027/);
  // The historic case never held anything.
  assert.equal(audits("dispute.billing_held").length, 1);
});

test("the first run after the hold shipped: an old case whose card still pays an active plan is left alone and named once in Slack", async () => {
  seed({
    charges: [
      { id: "ch-1", customerId: "cust-1", clinicId: "clinic-a", amountCents: 26014, refundedCents: 0, status: "paid", fortisTransactionId: T(1), paymentMethodId: "pm-1", paymentLinkId: null, createdAt: new Date("2026-12-09T02:00:00Z"), customer: { clinicId: "clinic-a" } },
    ],
  });
  const earlier = new Date(clock.getTime() - 2 * 24 * 60 * 60 * 1000);
  db.tables.dispute.push({ id: "old", caseNumber: "7600000001", orderNumber: "100000000001", chargeId: "ch-1", customerId: "cust-1", clinicId: "clinic-a", status: "OPEN", amountCents: 26014, cycle: 1, alertedAt: earlier, statusChangedAt: earlier, firstSeenAt: earlier, matchedBy: "order_number", firstImport: true, billingAction: null, last4: "4242" });
  db.tables.auditLog.push({ id: "summary", action: "dispute.alert", targetType: "Dispute", targetId: "ALL", metadata: "{}", createdAt: earlier });
  db.tables.paymentMethod.push({ id: "pm-1", customerId: "cust-1", lastDigits: "4242", expMonth: "09", expYear: "28", isActive: true, blockedAt: null });
  db.tables.subscription.push({ id: "sub-1", customerId: "cust-1", status: "active", heldAt: null, paymentMethodId: "pm-1", nextPaymentOn: new Date("2027-01-09T00:00:00Z") });
  const findDispute = prisma.dispute.findUnique.bind(prisma.dispute);
  mock.method(prisma.dispute, "findUnique", async (a: Row) => {
    const d = (await findDispute(a as never)) as Row | null;
    return d ? { ...d, charge: db.tables.charge.find((c) => c.id === d.chargeId) ?? null } : null;
  });
  report = [cb({})];
  sales = [sale(T(1), "100000000001")];
  const r = await syncDisputes(clock);
  assert.equal(r.billing.historicInUse, 1);
  assert.equal(db.tables.paymentMethod[0].blockedAt, null, "the card is left for a person to decide");
  assert.equal(db.tables.subscription[0].heldAt, null);
  assert.equal(slack.length, 1);
  assert.match(slack[0].text, /1 older dispute from before RevOS held billing is on a card that's still billing an active plan/);
  await syncDisputes(clock);
  assert.equal(slack.length, 1, "said once");
});

test("a status change is recorded and alerted once; a refused post is tried again on the next run", async () => {
  seed();
  report = [cb({})];
  sales = [sale(T(1), "100000000001")];
  await syncDisputes(clock); // first import: summary only
  assert.equal(slack.length, 1);
  report = [cb({ status: "REVERSED" })];
  slackAnswer = { ok: false, error: "not_in_channel" };
  const r1 = await syncDisputes(new Date(clock.getTime() + 60_000));
  assert.deepEqual([r1.statusChanged, r1.alerts.refused], [1, 1]);
  assert.equal(audits("dispute.status_changed").length, 1);
  assert.deepEqual(JSON.parse(String(audits("dispute.status_changed")[0].metadata)).to, "REVERSED");
  slackAnswer = { ok: true };
  const r2 = await syncDisputes(new Date(clock.getTime() + 120_000));
  assert.deepEqual([r2.statusChanged, r2.alerts.sent], [0, 1]);
  assert.match(slack[2].text, /Dispute update\* · Oak Clinic · Open → Reversed \(money back to us\)/);
  const r3 = await syncDisputes(new Date(clock.getTime() + 180_000));
  assert.equal(r3.alerts.sent, 0);
  assert.equal(slack.length, 3);
});

test("a matched case follows its charge when the patient is merged or moved", async () => {
  seed();
  report = [cb({})];
  sales = [sale(T(1), "100000000001")];
  await syncDisputes(clock);
  Object.assign(db.tables.charge[0], { customerId: "cust-2", clinicId: "clinic-b", customer: { clinicId: "clinic-b" } });
  await syncDisputes(new Date(clock.getTime() + 60_000));
  assert.deepEqual([disputes()[0].customerId, disputes()[0].clinicId, disputes()[0].chargeId], ["cust-2", "clinic-b", "ch-1"]);
});

test("no order-number match: the card, exact amount and day find it only when exactly one charge fits", async () => {
  seed({
    charges: [
      { id: "ch-a", customerId: "cust-1", clinicId: "clinic-a", amountCents: 24975, refundedCents: 0, status: "paid", fortisTransactionId: null, createdAt: new Date("2026-11-27T02:00:00Z"), paymentMethod: { lastDigits: "8888" }, customer: { clinicId: "clinic-a" } },
      { id: "ch-b", customerId: "cust-1", clinicId: "clinic-a", amountCents: 26014, refundedCents: 0, status: "paid", fortisTransactionId: null, createdAt: new Date("2026-11-09T02:00:00Z"), paymentMethod: { lastDigits: "7777" }, customer: { clinicId: "clinic-a" } },
      { id: "ch-c", customerId: "cust-1", clinicId: "clinic-a", amountCents: 26014, refundedCents: 0, status: "paid", fortisTransactionId: null, createdAt: new Date("2026-11-10T02:00:00Z"), paymentMethod: { lastDigits: "7777" }, customer: { clinicId: "clinic-a" } },
    ],
  });
  report = [
    cb({ sequence_case: "one", order_number: "9", last_four_digits: "8888", transaction_amount: 24975, transaction_date_ts: ts("2026-11-26T00:00:00Z") }),
    cb({ sequence_case: "two", order_number: "8", last_four_digits: "7777", transaction_date_ts: ts("2026-11-09T00:00:00Z") }),
  ];
  await syncDisputes(clock);
  const one = disputes().find((d) => d.caseNumber === "one")!;
  const two = disputes().find((d) => d.caseNumber === "two")!;
  assert.deepEqual([one.chargeId, one.matchedBy], ["ch-a", "card_amount_date"]);
  assert.deepEqual([two.chargeId ?? null, two.matchedBy], [null, "none"], "two charges fit: left for a person");
});

test("the patient's PII stays out of Slack unless the payment alerts' setting is on", () => {
  const a = {
    kind: "new" as const,
    case: { amountCents: 24975, reason: "Cancelled/Returned", status: "OPEN", cycle: 2, transactionOn: new Date("2026-11-26T00:00:00Z"), receivedOn: new Date("2026-12-27T00:00:00Z") },
    clinicName: "Oak <Clinic>",
    implementorName: null,
    patientName: "Pat Example",
    customerId: "cust-1",
    plan: "No active plan",
  };
  const off = disputeSlackText(a, { includePii: false, appUrl: "https://x.test/" });
  assert.match(off, /Oak &lt;Clinic&gt;/);
  assert.match(off, /Pre-arbitration \/ 2nd case/);
  assert.doesNotMatch(off, /Pat Example/);
  assert.match(disputeSlackText(a, { includePii: true, appUrl: "" }), /Patient: Pat Example · Implementor: none/);
});

test("helpers: open disputes by patient or card, the banner's order, refunded-and-charged-back, and Mark handled", async () => {
  db.tables.dispute.push(
    { id: "d1", caseNumber: "1", customerId: "cust-1", chargeId: "ch-1", status: "CLOSED", amountCents: 1, cycle: 1, receivedOn: new Date("2026-12-20T00:00:00Z") },
    { id: "d2", caseNumber: "2", customerId: "cust-1", chargeId: "ch-1", status: "OPEN", amountCents: 1, cycle: 2, receivedOn: new Date("2026-12-01T00:00:00Z") },
  );
  assert.equal(await hasOpenDispute({ customerId: "cust-1" }), true);
  assert.equal(await hasOpenDispute({ customerId: "cust-2" }), false);
  assert.deepEqual((await patientDisputes("cust-1")).map((d) => d.id), ["d2", "d1"], "open first");
  assert.equal(refundedAndChargedBack({ status: "CLOSED", charge: { refundedCents: 26014 } }), true);
  assert.equal(refundedAndChargedBack({ status: "REVERSED", charge: { refundedCents: 26014 } }), false);
  assert.equal(refundedAndChargedBack({ status: "OPEN", charge: { refundedCents: 0 } }), false);
  await markDisputeHandled("d2", "  Sent the signed agreement to Fortis.  ", { id: "u-1", role: "SUPER_ADMIN" }, clock);
  const d2 = db.tables.dispute.find((d) => d.id === "d2")!;
  assert.deepEqual([d2.handledById, (d2.handledAt as Date).toISOString()], ["u-1", clock.toISOString()]);
  assert.notEqual(d2.notes, "Sent the signed agreement to Fortis.", "stored encrypted");
  const a = audits("dispute.handled")[0];
  assert.deepEqual(JSON.parse(String(a.metadata)).noteLength, 36);
  await assert.rejects(markDisputeHandled("nope", "", { id: "u-1", role: "SUPER_ADMIN" }), /isn't there/);
});

test("a pre-arbitration stays the 2nd case once the report stops listing the 1st, and a stored number never goes down", () => {
  const later = toCases([cb({ sequence_case: "B", date_received_ts: ts("2026-12-27T00:00:00Z") })]);
  assert.equal(later[0].cycle, 1);
  numberCycles(later, [{ caseNumber: "A", orderNumber: "100000000001", receivedOn: new Date("2026-12-01T00:00:00Z"), cycle: 1 }]);
  assert.equal(later[0].cycle, 2);
  const again = toCases([cb({ sequence_case: "B" })]);
  numberCycles(again, [{ caseNumber: "B", orderNumber: "100000000001", receivedOn: new Date("2026-12-27T00:00:00Z"), cycle: 2 }]);
  assert.equal(again[0].cycle, 2);
});

test("a row Fortis sends without a status or amount keeps what was stored, with no status change or alert", async () => {
  seed();
  sales = [sale(T(1), "100000000001")];
  report = [cb({})];
  await syncDisputes(clock);
  report = [cb({ status: null, transaction_amount: null })];
  const second = await syncDisputes(new Date(clock.getTime() + 60_000));
  assert.equal(second.statusChanged, 0);
  assert.equal(disputes()[0].status, "OPEN");
  assert.equal(disputes()[0].amountCents, 26014);
  assert.equal(audits("dispute.status_changed").length, 0);
});

test("a first import that stopped part way finishes as the first import: still one summary, no alert per old case", async () => {
  seed();
  sales = [sale(T(1), "100000000001")];
  // A first run stopped after one case (no summary posted yet).
  db.tables.dispute.push({
    id: "d-early", caseNumber: "7600000001", orderNumber: "100000000001", amountCents: 26014, status: "OPEN", cycle: 1, matchedBy: "order_number",
    firstSeenAt: new Date(clock.getTime() - 5 * 60_000), statusChangedAt: new Date(clock.getTime() - 5 * 60_000), alertedAt: new Date(clock.getTime() - 5 * 60_000), lastSyncedAt: clock,
  });
  report = [cb({}), cb({ sequence_case: "7600000002", order_number: "100000000098" })];
  const r = await syncDisputes(clock);
  assert.equal(r.firstImport, true);
  assert.equal(r.created, 1);
  assert.equal(slack.length, 1);
  assert.match(slack[0].text, /now tracks card disputes/);
  // After that, a new case alerts on its own.
  report = [...report, cb({ sequence_case: "7600000003", order_number: "100000000097" })];
  const next = await syncDisputes(new Date(clock.getTime() + 60_000));
  assert.equal(next.firstImport, false);
  assert.equal(slack.length, 2);
  assert.match(slack[1].text, /Card dispute/);
});
