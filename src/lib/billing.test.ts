import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { Prisma } from "@prisma/client";
import { prisma } from "./prisma";
import { isolatePrisma } from "./test-helpers/prisma";
import { payments, PaymentError } from "./payments";
import { addFrequency, billingAnchor, MAX_FAILED_PERIODS, nextAfterPaid, nextDueAfter, runBilling } from "./billing";

// The billing cron: what's due is charged once, through Fortis, with the
// renewal flags; declines go to collections; an unanswered charge blocks its
// period; a paid-but-unsaved period is repaired, never re-charged; a Fortis
// setup problem or repeated refusals stop the run. Made-up ids only.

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
  startOn: new Date("2026-10-08T00:00:00Z"),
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
  // Interactive transactions run against the same mocks.
  mock.method(prisma, "$transaction", async (fn: (tx: typeof prisma) => unknown) => fn(prisma));
});
afterEach(() => {
  mock.restoreAll();
  restorePrisma();
});

type Row = Record<string, unknown>;
function setup(opts: { subs?: Row[]; schedules?: Row[]; stuck?: Row[]; periodAttempts?: Row[] } = {}) {
  const subs = opts.subs ?? [];
  mock.method(prisma.subscription, "findMany", async () => subs.map((s) => ({ id: s.id })));
  mock.method(prisma.subscription, "findUnique", async (a: { where: { id: string } }) => subs.find((s) => s.id === a.where.id) ?? null);
  const schedules = opts.schedules ?? [];
  mock.method(prisma.paymentSchedule, "findMany", async () => schedules.map((s) => ({ id: s.id })));
  // Attempts: a period's own (where has periodKey) vs the stuck list.
  mock.method(prisma.billingAttempt, "findMany", async (a: { where: { periodKey?: string } }) =>
    a.where.periodKey !== undefined ? opts.periodAttempts ?? [] : opts.stuck ?? [],
  );
  const claims: Row[] = [];
  const claim = mock.method(prisma.billingAttempt, "create", async (a: { data: Row }) => {
    claims.push(a.data);
    return { id: `att-${claims.length}` };
  });
  const attemptUpdate = mock.method(prisma.billingAttempt, "update", async () => ({}));
  mock.method(prisma.billingAttempt, "count", async () => 0);
  mock.method(prisma.charge, "findUnique", async () => null);
  const chargeCreate = mock.method(prisma.charge, "create", async () => ({ id: "charge-1" }));
  const subUpdate = mock.method(prisma.subscription, "updateMany", async () => ({ count: 1 }));
  mock.method(prisma.customer, "findUnique", async () => null);
  mock.method(prisma.clinic, "findUnique", async () => null);
  return { claims, claim, attemptUpdate, chargeCreate, subUpdate };
}

const approved = (id = "11e95f8ec39de8fbdb0a4f1a") =>
  mock.method(payments, "charge", async (o: { amount: number; reference?: string }) => ({
    data: { id, amount: o.amount, status: "paid", paymentMethod: "cc" },
    reference: o.reference ?? "r",
  }));
const subData = (m: ReturnType<typeof setup>, i = 0) => (m.subUpdate.mock.calls[i].arguments[0] as { data: Row; where: Row });

test("a due renewal is claimed first, charged once as a renewal, recorded, and moved a month on in one transaction", async () => {
  const m = setup({ subs: [dueSub()] });
  const charge = approved();

  const sum = await runBilling({ now: NOW });

  assert.equal(sum.counts.paid, 1);
  assert.deepEqual(m.claims[0], { kind: "subscription", targetId: "sub-1", periodKey: "2027-01-08", attempt: 1, amountCents: 26014, status: "pending" });
  const sent = charge.mock.calls[0].arguments[0] as unknown as Row;
  assert.equal(sent.kind, "renewal");
  assert.equal(sent.accountVaultId, VAULT);
  assert.equal(sent.reference, "att-1", "the attempt id goes to Fortis so a lost answer can be looked up");
  assert.deepEqual(sent.series, { number: 2 }, "renewal #2: the first payment was #1");
  assert.equal(m.chargeCreate.mock.calls[0].arguments[0]?.data.description, "Subscription renewal");
  const paidMark = (m.attemptUpdate.mock.calls.at(-1)!.arguments[0] as { data: Row }).data;
  assert.equal(paidMark.status, "paid");
  assert.equal(paidMark.chargeId, "charge-1");
  const upd = subData(m);
  assert.deepEqual(upd.where, { id: "sub-1", nextPaymentOn: new Date("2027-01-08T00:00:00Z") }, "only if nobody moved it meanwhile");
  assert.equal((upd.data.nextPaymentOn as Date).toISOString().slice(0, 10), "2027-02-08");
  assert.equal(upd.data.billingAnchorOn, undefined, "paid on its due day: the billing day doesn't move");
});

test("a period with an earlier PAID attempt is repaired (recorded, moved on), never charged again", async () => {
  const m = setup({ subs: [dueSub()], periodAttempts: [{ id: "att-0", status: "paid", attempt: 1, fortisTransactionId: "11e95f8ec39de8fbdb0a4f1d", chargeId: null, amountCents: 26014, createdAt: new Date("2027-01-08T02:00:00Z") }] });
  const charge = approved();

  const sum = await runBilling({ now: NOW });

  assert.equal(charge.mock.callCount(), 0);
  assert.equal(sum.counts.repaired, 1);
  assert.equal(m.chargeCreate.mock.calls[0].arguments[0]?.data.fortisTransactionId, "11e95f8ec39de8fbdb0a4f1d");
  assert.equal((subData(m).data.nextPaymentOn as Date).toISOString().slice(0, 10), "2027-02-08");
});

test("a period with a pending or unconfirmed attempt is blocked", async () => {
  setup({ subs: [dueSub()], periodAttempts: [{ id: "att-0", status: "unknown", attempt: 1 }] });
  const charge = approved();
  const sum = await runBilling({ now: NOW });
  assert.equal(charge.mock.callCount(), 0);
  assert.equal(sum.counts.blocked, 1);
});

test("a declined period whose next retry is due gets the next attempt number", async () => {
  const m = setup({ subs: [dueSub({ nextPaymentOn: new Date("2027-01-05T00:00:00Z") })], periodAttempts: [{ id: "att-0", status: "declined", attempt: 1, createdAt: new Date("2027-01-05T15:00:00Z") }] });
  approved();
  await runBilling({ now: NOW });
  assert.equal(m.claims[0].attempt, 2);
});

test("two runs racing for one period: the loser's claim fails and it charges nothing", async () => {
  setup({ subs: [dueSub()] });
  mock.method(prisma.billingAttempt, "create", async () => { throw unique(); });
  const charge = approved();
  const sum = await runBilling({ now: NOW });
  assert.equal(charge.mock.callCount(), 0);
  assert.equal(sum.counts.blocked, 1);
});

test("a subscription cancelled (or moved) since the run started isn't charged", async () => {
  const m = setup({ subs: [dueSub({ status: "cancelled" })] });
  const charge = approved();
  const sum = await runBilling({ now: NOW });
  assert.equal(charge.mock.callCount(), 0);
  assert.equal(sum.due, 0);
  assert.equal(m.claim.mock.callCount(), 0);
});

test("a decline goes to collections and keeps the period, to be tried again on the retry ladder", async () => {
  const m = setup({ subs: [dueSub()] });
  mock.method(payments, "charge", async () => { throw new PaymentError("Declined: NSF", 402, "declined", "11e95f8ec39de8fbdb0a4f1b"); });

  const sum = await runBilling({ now: NOW });

  assert.equal(sum.counts.declined, 1);
  const failed = m.chargeCreate.mock.calls[0].arguments[0]?.data;
  assert.equal(failed?.status, "failed");
  assert.equal(failed?.lunarpayChargeId, "failed:attempt:att-1");
  assert.equal(subData(m).data.consecutiveFailures, 1);
  assert.equal(subData(m).data.nextPaymentOn, undefined, "the due date stays: the retry ladder tries it again");
});

test("retry ladder: tried again 3, 7, 14 and 30 days after the original due date, not before", async () => {
  const due = new Date("2027-01-08T00:00:00Z");
  const at = (d: number) => new Date(due.getTime() + d * 86_400_000 + 15 * 3_600_000);
  const declines = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `att-${i}`, status: "declined", attempt: i + 1, createdAt: due }));
  for (const [n, waitDay, goDay] of [[1, 2, 3], [2, 6, 7], [3, 13, 14], [4, 29, 30]] as const) {
    mock.restoreAll();
    mock.method(prisma.auditLog, "create", async () => ({}));
    mock.method(prisma, "$transaction", async (fn: (tx: typeof prisma) => unknown) => fn(prisma));
    setup({ subs: [dueSub({ consecutiveFailures: n })], periodAttempts: declines(n) });
    const charge = approved();
    const early = await runBilling({ now: at(waitDay) });
    assert.equal(early.counts.retry_later, 1, `after ${n} declines, day ${waitDay} waits`);
    const onTime = await runBilling({ now: at(goDay) });
    assert.equal(onTime.counts.paid, 1, `after ${n} declines, day ${goDay} tries`);
    assert.equal(charge.mock.callCount(), 1);
  }
});

test(`the ${MAX_FAILED_PERIODS}th decline in a row cancels it as auto_failed`, async () => {
  const m = setup({ subs: [dueSub({ consecutiveFailures: MAX_FAILED_PERIODS - 1 })] });
  mock.method(payments, "charge", async () => { throw new PaymentError("Declined", 402, "declined"); });
  const sum = await runBilling({ now: NOW });
  assert.equal(sum.counts.cancelled_after_declines, 1);
  assert.equal(subData(m).data.status, "cancelled");
  assert.equal(subData(m).data.cancelReason, "auto_failed");
});

test("the day-14 decline no longer ends it: the 5th try, 30 days after the due date, is the last", async () => {
  assert.equal(MAX_FAILED_PERIODS, 5);
  const m = setup({ subs: [dueSub({ consecutiveFailures: 3 })] });
  mock.method(payments, "charge", async () => { throw new PaymentError("Declined", 402, "declined"); });
  const sum = await runBilling({ now: NOW });
  assert.equal(sum.counts.declined, 1);
  assert.equal(sum.counts.cancelled_after_declines, 0);
  assert.equal(subData(m).data.status, undefined, "still active, waiting for day 30");
  assert.equal(subData(m).data.consecutiveFailures, 4);
});

test("paid late, close to or past the next date: the billing day moves to the payment day (no catch-up, no free month)", () => {
  const d = (s: string) => new Date(`${s}T00:00:00Z`);
  const at = (s: string) => new Date(`${s}T02:00:00Z`); // the 8 PM Central run
  const day = (x: Date | null) => x?.toISOString().slice(0, 10) ?? null;
  const go = (due: string, freq: string, paid: string, anchor = d("2026-11-01")) => {
    const r = nextAfterPaid(d(due), freq, at(paid), anchor);
    return [day(r.next), day(r.anchor)];
  };
  assert.deepEqual(go("2027-02-01", "monthly", "2027-03-03"), ["2027-04-03", "2027-03-03"], "the day-30 try after March came due");
  assert.deepEqual(go("2027-04-03", "monthly", "2027-04-03", d("2027-03-03")), ["2027-05-03", null], "then the 3rd of each month");
  assert.deepEqual(go("2027-01-01", "monthly", "2027-01-31"), ["2027-02-28", "2027-01-31"], "a month after the payment, not Feb 1 the next day");
  assert.deepEqual(go("2027-02-28", "monthly", "2027-02-28", d("2027-01-31")), ["2027-03-31", null], "a moved 31st goes back to the 31st after February");
  assert.deepEqual(go("2027-02-01", "monthly", "2027-02-04"), ["2027-03-01", null], "a 3-day retry keeps the usual day");
  assert.deepEqual(go("2027-01-08", "monthly", "2027-01-22"), ["2027-02-08", null], "a 14-day retry keeps it too (17 days to go)");
  assert.deepEqual(go("2027-01-08", "monthly", "2027-02-02"), ["2027-03-02", "2027-02-02"], "6 days before the next date: moved");
  assert.deepEqual(go("2027-01-08", "yearly", "2027-02-07"), ["2028-01-08", null], "annual paid at +30 keeps its date");
  assert.deepEqual(go("2027-01-08", "monthly", "2027-01-08"), ["2027-02-08", null], "on time: one period on");
  assert.deepEqual(go("2027-01-31", "monthly", "2027-01-31", d("2026-10-31")), ["2027-02-28", null], "on time at a month end still clamps");
  assert.equal(day(billingAnchor({ billingAnchorOn: d("2027-03-03"), startOn: d("2026-10-31") })), "2027-03-03");
  assert.equal(day(billingAnchor({ billingAnchorOn: null, startOn: d("2026-10-31") })), "2026-10-31");
});

test("the day-30 try is paid: the subscription moves to a month after that payment, never billed twice in a row", async () => {
  const due = new Date("2027-02-01T00:00:00Z");
  // Newest first, as gatePeriod reads them.
  const declines = Array.from({ length: 4 }, (_, i) => ({ id: `att-${4 - i}`, status: "declined", attempt: 4 - i, createdAt: due }));
  const m = setup({ subs: [dueSub({ nextPaymentOn: due, consecutiveFailures: 4 })], periodAttempts: declines });
  approved();
  const sum = await runBilling({ now: new Date("2027-03-03T02:00:00Z") });
  assert.equal(sum.counts.paid, 1);
  assert.equal(m.claims[0].attempt, 5);
  const upd = subData(m);
  assert.equal((upd.data.nextPaymentOn as Date).toISOString().slice(0, 10), "2027-04-03");
  assert.equal((upd.data.billingAnchorOn as Date).toISOString().slice(0, 10), "2027-03-03", "later dates count from the payment day");
  assert.equal(upd.data.consecutiveFailures, 0);
});

test("a subscription whose billing day was moved to the 31st bills Feb 28, then Mar 31", async () => {
  const m = setup({ subs: [dueSub({ nextPaymentOn: new Date("2027-02-28T00:00:00Z"), billingAnchorOn: new Date("2027-01-31T00:00:00Z"), startOn: new Date("2026-10-08T00:00:00Z") })] });
  approved();
  await runBilling({ now: new Date("2027-02-28T02:00:00Z") });
  const upd = subData(m);
  assert.equal((upd.data.nextPaymentOn as Date).toISOString().slice(0, 10), "2027-03-31");
  assert.equal(upd.data.billingAnchorOn, undefined, "paid on time: the anchor stays");
});

test("no answer from Fortis: the attempt is unknown, nothing else changes, and the run reports it", async () => {
  const m = setup({ subs: [dueSub()], stuck: [] });
  mock.method(payments, "charge", async () => { throw new PaymentError("Fortis didn't answer in time.", 504, "unknown"); });
  mock.method(console, "error", () => {});

  const sum = await runBilling({ now: NOW });

  assert.equal(sum.counts.unknown, 1);
  assert.equal((m.attemptUpdate.mock.calls[0].arguments[0] as { data: Row }).data.status, "unknown");
  assert.equal(m.subUpdate.mock.callCount(), 0);
  assert.equal(m.chargeCreate.mock.callCount(), 0, "no failed-payment row: it may have gone through");
});

test("Fortis refusing a charge (412) isn't a decline: no alert, nothing moved; three in a row stop the run", async () => {
  const subs = [dueSub(), dueSub({ id: "sub-2" }), dueSub({ id: "sub-3" }), dueSub({ id: "sub-4" })];
  const m = setup({ subs });
  const charge = mock.method(payments, "charge", async () => { throw new PaymentError("\"cvv\" is required", 400, "rejected"); });
  mock.method(console, "error", () => {});

  const sum = await runBilling({ now: NOW });

  assert.equal(charge.mock.callCount(), 3);
  assert.equal(sum.counts.rejected, 3);
  assert.match(sum.stoppedForConfig ?? "", /refused 3 charges in a row/);
  assert.equal(m.chargeCreate.mock.callCount(), 0);
  assert.equal(m.subUpdate.mock.callCount(), 0);
});

test("a Fortis setup problem or throttling frees the period and stops the run before charging anyone else", async () => {
  setup({ subs: [dueSub(), dueSub({ id: "sub-2" })] });
  const del = mock.method(prisma.billingAttempt, "delete", async () => ({}));
  const charge = mock.method(payments, "charge", async () => { throw new PaymentError("Payments aren't set up right (429: Too Many Requests).", 503, "config"); });
  mock.method(console, "error", () => {});

  const sum = await runBilling({ now: NOW });

  assert.equal(charge.mock.callCount(), 1);
  assert.equal(del.mock.callCount(), 1);
  assert.match(sum.stoppedForConfig ?? "", /429/);
});

test("a card that isn't linked to Fortis isn't charged; it shows as a failed payment once per period", async () => {
  const m = setup({ subs: [dueSub({ paymentMethod: { ...card, fortisAccountVaultId: null } })] });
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
  assert.equal((subData(m).data.nextPaymentOn as Date).toISOString().slice(0, 10), "2027-02-08");
});

test("a dry run charges nothing, claims nothing and alerts no one", async () => {
  const m = setup({ subs: [dueSub(), dueSub({ id: "sub-2", paymentMethod: null })] });
  const charge = approved();
  const sum = await runBilling({ now: NOW, dryRun: true });
  assert.equal(sum.due, 2);
  assert.equal(charge.mock.callCount(), 0);
  assert.equal(m.claim.mock.callCount(), 0);
  assert.equal(m.chargeCreate.mock.callCount(), 0);
});

test("installments: a due item is charged and written onto the plan's current state; the plan completes", async () => {
  const items = [
    { id: "1", amount: 52028, date: "2026-12-08", status: "paid" },
    { id: "2", amount: 52028, date: "2027-01-08", status: "pending" },
  ];
  const plan = { id: "sch-1", clinicId: "clinic-1", customerId: "cust-1", paymentMethodId: "pm-1", processor: "fortis", status: "active", paidAmountCents: 52028, totalAmountCents: 104056, paymentsJson: JSON.stringify(items), paymentMethod: card, updatedAt: new Date("2027-01-01T00:00:00Z") };
  const m = setup({ schedules: [plan] });
  mock.method(prisma.paymentSchedule, "findUnique", async () => plan);
  const write = mock.method(prisma.paymentSchedule, "updateMany", async () => ({ count: 1 }));
  const charge = approved();

  const sum = await runBilling({ now: NOW });

  assert.equal(sum.counts.paid, 1);
  assert.equal((charge.mock.calls[0].arguments[0] as unknown as { kind: string }).kind, "installment");
  assert.equal(m.claims[0].periodKey, "2");
  const w = write.mock.calls[0].arguments[0] as { where: Row; data: Row };
  assert.deepEqual(w.where, { id: "sch-1", updatedAt: plan.updatedAt }, "only if nothing changed the plan meanwhile");
  assert.equal(w.data.status, "completed");
  assert.equal(w.data.paidAmountCents, 104056);
  assert.equal(JSON.parse(String(w.data.paymentsJson))[1].status, "paid");
});

test("an earlier unanswered charge found approved in Fortis is settled before anything else", async () => {
  const stuck = [{ id: "att-9", kind: "subscription", targetId: "sub-1", periodKey: "2027-01-08", attempt: 1, amountCents: 26014, status: "unknown", createdAt: new Date("2027-01-08T14:00:00Z") }];
  const m = setup({ subs: [], stuck });
  mock.method(payments, "findCharge", async () => ({ id: "11e95f8ec39de8fbdb0a4f1c", amount: 26014, status: "paid", paymentMethod: "cc" }));
  mock.method(prisma.subscription, "findUnique", async () => dueSub());

  const sum = await runBilling({ now: NOW });

  assert.equal(sum.resolvedStuck, 1);
  assert.equal(m.chargeCreate.mock.calls[0].arguments[0]?.data.fortisTransactionId, "11e95f8ec39de8fbdb0a4f1c");
  assert.equal((subData(m).data.nextPaymentOn as Date).toISOString().slice(0, 10), "2027-02-08");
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

test("month ends clamp without drifting: Jan 31 → Feb 28 → Mar 31; a deliberate other day sticks", () => {
  assert.equal(addFrequency(new Date("2027-01-31T00:00:00Z"), "monthly").toISOString().slice(0, 10), "2027-02-28");
  const anchor = new Date("2027-01-31T00:00:00Z");
  assert.equal(nextDueAfter(new Date("2027-01-31T00:00:00Z"), "monthly", new Date("2027-01-31T16:00:00Z"), anchor).toISOString().slice(0, 10), "2027-02-28");
  assert.equal(nextDueAfter(new Date("2027-02-28T00:00:00Z"), "monthly", new Date("2027-02-28T16:00:00Z"), anchor).toISOString().slice(0, 10), "2027-03-31");
  assert.equal(nextDueAfter(new Date("2027-02-20T00:00:00Z"), "monthly", new Date("2027-02-20T16:00:00Z"), anchor).toISOString().slice(0, 10), "2027-03-20");
  assert.equal(addFrequency(new Date("2027-01-08T00:00:00Z"), "weekly").toISOString().slice(0, 10), "2027-01-15");
  assert.equal(nextDueAfter(new Date("2026-10-31T00:00:00Z"), "monthly", NOW).toISOString().slice(0, 10), "2027-01-31");
});

test("a run stops starting new charges when its time budget is used up, and says more", async () => {
  setup({ subs: [dueSub(), dueSub({ id: "sub-2" })] });
  const charge = approved();
  const sum = await runBilling({ now: NOW, timeBudgetMs: -1 });
  assert.equal(charge.mock.callCount(), 0);
  assert.equal(sum.more, true);
});

test("a plan on hold for a card dispute is never charged, retried or sent to collections", async () => {
  const m = setup({ subs: [dueSub({ heldAt: new Date("2027-01-02T00:00:00Z"), heldReason: "card_disputed" })] });
  const charge = approved();
  const failed = mock.method(prisma.charge, "upsert", async () => ({ id: "x" }));
  const sum = await runBilling({ now: NOW });
  assert.equal(charge.mock.callCount(), 0);
  assert.equal(m.claim.mock.callCount(), 0, "no attempt row: nothing was tried");
  assert.equal(failed.mock.callCount(), 0, "no failed payment, so no collections or update-card texts");
  assert.equal(sum.counts.held, 1);
  assert.equal(m.subUpdate.mock.callCount(), 0, "the plan stays as it is until someone resumes it");
});

test("a plan found on a blocked card is put on hold, not charged", async () => {
  const blocked = { ...card, blockedAt: new Date("2027-01-02T00:00:00Z"), blockedDisputeId: "d-1" };
  const m = setup({ subs: [dueSub({ heldAt: null, paymentMethod: blocked })] });
  const charge = approved();
  const sum = await runBilling({ now: NOW });
  assert.equal(charge.mock.callCount(), 0);
  assert.equal(sum.counts.held, 1);
  const upd = subData(m);
  assert.deepEqual(upd.where, { id: "sub-1", heldAt: null });
  assert.deepEqual([upd.data.heldReason, upd.data.heldDisputeId], ["card_disputed", "d-1"]);
});
