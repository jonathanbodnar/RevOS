import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { Prisma } from "@prisma/client";
import { prisma } from "./prisma";
import { isolatePrisma } from "./test-helpers/prisma";
import { payments, PaymentError } from "./payments";
import { addFrequency, MAX_FAILED_PERIODS, nextDueAfter, runBilling } from "./billing";

// The billing cron: what's due is charged once, through Fortis, with the
// renewal flags; declines go to collections; an unanswered charge blocks its
// period; a Fortis setup problem stops the run. Made-up ids only.

const NOW = new Date("2027-01-08T15:00:00Z");
const VAULT = "31efa3732483237895c9a23d";

const card = { id: "pm-1", fortisAccountVaultId: VAULT, isActive: true, sourceType: "cc" };
const dueSub = (over: Record<string, unknown> = {}) => ({
  id: "sub-1",
  clinicId: "clinic-1",
  customerId: "cust-1",
  paymentMethodId: "pm-1",
  processor: "fortis",
  amountCents: 26014,
  frequency: "monthly",
  status: "active",
  nextPaymentOn: new Date("2027-01-08T00:00:00Z"),
  consecutiveFailures: 0,
  paymentMethod: card,
  ...over,
});

const unique = () => new Prisma.PrismaClientKnownRequestError("Unique constraint failed", { code: "P2002", clientVersion: "test" });

let restorePrisma: () => void;
beforeEach(() => {
  restorePrisma = isolatePrisma();
  mock.method(prisma.auditLog, "create", async () => ({}));
  mock.method(prisma.billingAttempt, "updateMany", async () => ({ count: 1 }));
});
afterEach(() => {
  mock.restoreAll();
  restorePrisma();
});

function setup(opts: { subs?: unknown[]; schedules?: unknown[]; stuck?: unknown[] } = {}) {
  mock.method(prisma.subscription, "findMany", async () => opts.subs ?? []);
  mock.method(prisma.paymentSchedule, "findMany", async () => opts.schedules ?? []);
  // Stuck attempts are read twice: to resolve (before) and to report (after).
  mock.method(prisma.billingAttempt, "findMany", async () => opts.stuck ?? []);
  const claims: Record<string, unknown>[] = [];
  const claim = mock.method(prisma.billingAttempt, "create", async (a: { data: Record<string, unknown> }) => {
    claims.push(a.data);
    return { id: `att-${claims.length}` };
  });
  const attemptUpdate = mock.method(prisma.billingAttempt, "update", async () => ({}));
  const chargeCreate = mock.method(prisma.charge, "create", async () => ({ id: "charge-1" }));
  const subUpdate = mock.method(prisma.subscription, "update", async () => ({}));
  return { claims, claim, attemptUpdate, chargeCreate, subUpdate };
}

const approved = (id = "11e95f8ec39de8fbdb0a4f1a") =>
  mock.method(payments, "charge", async (o: { amount: number }) => ({ data: { id, amount: o.amount, status: "paid", paymentMethod: "cc" } }));

test("a due renewal is claimed first, charged once as a renewal, recorded, and moved a month on", async () => {
  const m = setup({ subs: [dueSub()] });
  const charge = approved();

  const sum = await runBilling({ now: NOW });

  assert.equal(sum.counts.paid, 1);
  assert.equal(m.claim.mock.callCount(), 1);
  assert.deepEqual(m.claims[0], { kind: "subscription", targetId: "sub-1", periodKey: "2027-01-08", attempt: 1, amountCents: 26014, status: "pending" });
  const sent = charge.mock.calls[0].arguments[0] as unknown as Record<string, unknown>;
  assert.equal(sent.kind, "renewal");
  assert.equal(sent.accountVaultId, VAULT);
  assert.equal(sent.amount, 26014);
  assert.equal(sent.reference, "att-1", "the attempt id goes to Fortis so a lost answer can be looked up");
  assert.equal(m.chargeCreate.mock.calls[0].arguments[0]?.data.status, "paid");
  assert.equal(m.chargeCreate.mock.calls[0].arguments[0]?.data.description, "Subscription renewal");
  const next = (m.subUpdate.mock.calls[0].arguments[0] as { data: { nextPaymentOn: Date } }).data.nextPaymentOn;
  assert.equal(next.toISOString().slice(0, 10), "2027-02-08");
});

test("a period someone else already claimed is skipped without charging", async () => {
  setup({ subs: [dueSub()] });
  mock.method(prisma.billingAttempt, "create", async () => { throw unique(); });
  const charge = approved();

  const sum = await runBilling({ now: NOW });

  assert.equal(charge.mock.callCount(), 0);
  assert.equal(sum.counts.skipped_already_tried, 1);
});

test("a decline goes to collections, moves to the next period, and counts toward auto-cancel", async () => {
  const m = setup({ subs: [dueSub()] });
  mock.method(payments, "charge", async () => { throw new PaymentError("Declined: NSF", 402, "declined", "11e95f8ec39de8fbdb0a4f1b"); });
  mock.method(prisma.charge, "findUnique", async () => null);
  mock.method(prisma.customer, "findUnique", async () => null);
  mock.method(prisma.clinic, "findUnique", async () => null);

  const sum = await runBilling({ now: NOW });

  assert.equal(sum.counts.declined, 1);
  const failed = m.chargeCreate.mock.calls[0].arguments[0]?.data;
  assert.equal(failed?.status, "failed");
  assert.equal(failed?.lunarpayChargeId, "failed:attempt:att-1");
  const data = (m.subUpdate.mock.calls[0].arguments[0] as { data: Record<string, unknown> }).data;
  assert.equal(data.consecutiveFailures, 1);
  assert.equal((data.nextPaymentOn as Date).toISOString().slice(0, 10), "2027-02-08");
});

test(`the ${MAX_FAILED_PERIODS}rd decline in a row cancels it as auto_failed`, async () => {
  const m = setup({ subs: [dueSub({ consecutiveFailures: MAX_FAILED_PERIODS - 1 })] });
  mock.method(payments, "charge", async () => { throw new PaymentError("Declined", 402, "declined"); });

  const sum = await runBilling({ now: NOW });

  assert.equal(sum.counts.cancelled_after_declines, 1);
  const data = (m.subUpdate.mock.calls[0].arguments[0] as { data: Record<string, unknown> }).data;
  assert.equal(data.status, "cancelled");
  assert.equal(data.cancelReason, "auto_failed");
});

test("no answer from Fortis: the attempt is marked unknown, the subscription isn't touched, and the run reports it", async () => {
  const m = setup({ subs: [dueSub()], stuck: [] });
  mock.method(payments, "charge", async () => { throw new PaymentError("Fortis didn't answer in time.", 504, "unknown"); });
  mock.method(console, "error", () => {});

  const sum = await runBilling({ now: NOW });

  assert.equal(sum.counts.unknown, 1);
  assert.equal((m.attemptUpdate.mock.calls[0].arguments[0] as { data: { status: string } }).data.status, "unknown");
  assert.equal(m.subUpdate.mock.callCount(), 0);
  assert.equal(m.chargeCreate.mock.callCount(), 0, "no failed-payment row: it may have gone through");
});

test("a Fortis setup problem frees the period and stops the run before charging anyone else", async () => {
  setup({ subs: [dueSub(), dueSub({ id: "sub-2" })] });
  const del = mock.method(prisma.billingAttempt, "delete", async () => ({}));
  const charge = mock.method(payments, "charge", async () => { throw new PaymentError("Payments aren't set up right (Unauthorized).", 503, "config"); });
  mock.method(console, "error", () => {});

  const sum = await runBilling({ now: NOW });

  assert.equal(charge.mock.callCount(), 1);
  assert.equal(del.mock.callCount(), 1);
  assert.match(sum.stoppedForConfig ?? "", /Unauthorized/);
});

test("a card that isn't linked to Fortis isn't charged; it shows as a failed payment once per period", async () => {
  const m = setup({ subs: [dueSub({ paymentMethod: { ...card, fortisAccountVaultId: null } })] });
  mock.method(prisma.charge, "findUnique", async () => null);
  mock.method(prisma.customer, "findUnique", async () => null);
  mock.method(prisma.clinic, "findUnique", async () => null);
  const charge = approved();

  const sum = await runBilling({ now: NOW });

  assert.equal(charge.mock.callCount(), 0);
  assert.equal(sum.counts.no_card, 1);
  assert.equal(m.chargeCreate.mock.calls[0].arguments[0]?.data.lunarpayChargeId, "failed:nocard:subscription:sub-1:2027-01-08");
});

test("a subscription that fell behind is charged for one period, never back-billed", async () => {
  const m = setup({ subs: [dueSub({ nextPaymentOn: new Date("2026-10-08T00:00:00Z") })] });
  const charge = approved();

  await runBilling({ now: NOW });

  assert.equal(charge.mock.callCount(), 1);
  const next = (m.subUpdate.mock.calls[0].arguments[0] as { data: { nextPaymentOn: Date } }).data.nextPaymentOn;
  assert.equal(next.toISOString().slice(0, 10), "2027-02-08");
});

test("a dry run charges nothing and claims nothing", async () => {
  const m = setup({ subs: [dueSub()] });
  const charge = approved();

  const sum = await runBilling({ now: NOW, dryRun: true });

  assert.equal(sum.due, 1);
  assert.equal(charge.mock.callCount(), 0);
  assert.equal(m.claim.mock.callCount(), 0);
});

test("installments: due items are charged, later ones wait, and the plan completes when nothing is pending", async () => {
  const items = [
    { id: "1", amount: 52028, date: "2026-12-08", status: "paid" },
    { id: "2", amount: 52028, date: "2027-01-08", status: "pending" },
  ];
  const schedUpdate = mock.method(prisma.paymentSchedule, "update", async () => ({}));
  const m = setup({
    schedules: [{ id: "sch-1", clinicId: "clinic-1", customerId: "cust-1", paymentMethodId: "pm-1", processor: "fortis", status: "active", paidAmountCents: 52028, totalAmountCents: 104056, paymentsJson: JSON.stringify(items), paymentMethod: card }],
  });
  const charge = approved();

  const sum = await runBilling({ now: NOW });

  assert.equal(sum.counts.paid, 1);
  assert.equal((charge.mock.calls[0].arguments[0] as unknown as { kind: string }).kind, "installment");
  assert.equal(m.claims[0].periodKey, "2");
  const data = (schedUpdate.mock.calls[0].arguments[0] as { data: Record<string, unknown> }).data;
  assert.equal(data.status, "completed");
  assert.equal(data.paidAmountCents, 104056);
  assert.equal(JSON.parse(String(data.paymentsJson))[1].status, "paid");
});

test("an earlier unanswered charge found approved in Fortis is settled before anything else", async () => {
  const stuck = [{ id: "att-9", kind: "subscription", targetId: "sub-1", periodKey: "2027-01-08", attempt: 1, amountCents: 26014, status: "unknown", createdAt: new Date("2027-01-08T14:00:00Z") }];
  const m = setup({ subs: [], stuck });
  mock.method(payments, "findCharge", async () => ({ id: "11e95f8ec39de8fbdb0a4f1c", amount: 26014, status: "paid", paymentMethod: "cc" }));
  mock.method(prisma.subscription, "findUnique", async () => dueSub());

  const sum = await runBilling({ now: NOW });

  assert.equal(sum.resolvedStuck, 1);
  assert.equal(m.chargeCreate.mock.calls[0].arguments[0]?.data.fortisTransactionId, "11e95f8ec39de8fbdb0a4f1c");
  const next = (m.subUpdate.mock.calls[0].arguments[0] as { data: { nextPaymentOn: Date } }).data.nextPaymentOn;
  assert.equal(next.toISOString().slice(0, 10), "2027-02-08");
});

test("an unanswered charge Fortis has no record of stays blocked (never freed on a guess)", async () => {
  const stuck = [{ id: "att-9", kind: "subscription", targetId: "sub-1", periodKey: "2027-01-08", attempt: 1, amountCents: 26014, status: "unknown", createdAt: new Date("2027-01-08T14:00:00Z") }];
  const m = setup({ subs: [], stuck });
  mock.method(payments, "findCharge", async () => null);

  const sum = await runBilling({ now: NOW });

  assert.equal(sum.resolvedStuck, 0);
  assert.equal(sum.unknownAttempts.length, 1);
  assert.equal(m.chargeCreate.mock.callCount(), 0);
});

test("month ends clamp instead of rolling over, and nextDueAfter skips missed periods", () => {
  assert.equal(addFrequency(new Date("2027-01-31T00:00:00Z"), "monthly").toISOString().slice(0, 10), "2027-02-28");
  assert.equal(addFrequency(new Date("2027-01-08T00:00:00Z"), "weekly").toISOString().slice(0, 10), "2027-01-15");
  assert.equal(addFrequency(new Date("2027-01-08T00:00:00Z"), "quarterly").toISOString().slice(0, 10), "2027-04-08");
  assert.equal(nextDueAfter(new Date("2026-10-31T00:00:00Z"), "monthly", NOW).toISOString().slice(0, 10), "2027-01-31");
});
