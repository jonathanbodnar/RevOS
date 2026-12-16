import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "./prisma";
import { isolatePrisma } from "./test-helpers/prisma";
import { payments } from "./payments";
import { lunarpay } from "./lunarpay";
import { POST } from "../app/api/cron/fortis-move-one/route";

// The workflow route for moving one subscription: cron secret only, a real
// id, and the same move as the admin page (fortis-migration.ts).
let saved: string | undefined;
let restorePrisma: () => void;
beforeEach(() => {
  saved = process.env.CRON_SECRET;
  process.env.CRON_SECRET = "s3cret";
  restorePrisma = isolatePrisma();
  mock.method(payments, "configured", () => true);
  mock.method(prisma.auditLog, "create", async () => ({}));
});
afterEach(() => {
  if (saved === undefined) delete process.env.CRON_SECRET;
  else process.env.CRON_SECRET = saved;
  mock.restoreAll();
  restorePrisma();
});

const ID = "cmr0wa9xu002cbuaa2hk8eg2v";
const call = (qs: string, auth = "Bearer s3cret") =>
  POST(new Request(`https://revosportal.com/api/cron/fortis-move-one${qs}`, { method: "POST", headers: { authorization: auth } }));

test("no or wrong secret is 401, a bad id 400, and nothing is read", async () => {
  const find = mock.method(prisma.subscription, "findUnique", async () => null);
  assert.equal((await call(`?id=${ID}`, "")).status, 401);
  assert.equal((await call(`?id=${ID}`, "Bearer nope")).status, 401);
  assert.equal((await call("?id=../../x")).status, 400);
  assert.equal(find.mock.callCount(), 0);
});

test("a subscription that isn't active at LunarPay isn't moved: 409, ok false", async () => {
  mock.method(prisma.subscription, "findUnique", async () => null);
  const res = await call(`?id=${ID}`);
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), { ok: false, dryRun: false, result: { kind: "subscription", id: ID, outcome: "skipped_not_active_at_lunarpay" } });
});

test("due within 2 hours is refused (the same guard as the admin page), before anything changes at LunarPay", async () => {
  const due = new Date(Date.now() + 60 * 60 * 1000);
  mock.method(prisma.subscription, "findUnique", async () => ({ id: ID, processor: "lunarpay", status: "active", lunarpaySubscriptionId: 212, amountCents: 26014, frequency: "monthly", paymentMethod: null }));
  mock.method(lunarpay, "getSubscription", async () => ({ data: { id: 212, status: "active", nextPaymentOn: due.toISOString(), amount: 26014, frequency: "monthly" } }));
  const cancel = mock.method(lunarpay, "cancelSubscription", async () => ({}));
  const res = await call(`?id=${ID}`);
  assert.equal(res.status, 409);
  assert.equal((await res.json()).result.outcome, "skipped_due_soon");
  assert.equal(cancel.mock.callCount(), 0);
});

test("a payment plan with an installment LunarPay never ran moves only with pastDue; without it, it's 'due soon'", async () => {
  const past = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  mock.method(prisma.paymentSchedule, "findUnique", async () => ({ id: "cmxnoj9gc001xeihht8rw4tck", processor: "lunarpay", status: "active", lunarpayScheduleId: 56, clinicId: "cl1", paymentMethod: { id: "pm1", fortisAccountVaultId: "31efa3732483237895c9a23d", isActive: true, lunarpayPaymentMethodId: 687 } }));
  mock.method(lunarpay, "getSchedule", async () => ({ data: { id: 56, status: "active", paymentMethodId: 687, paidAmount: 0, totalAmount: 26014, payments: [{ id: 64, amount: 26014, date: past, status: "pending" }] } }));
  const without = await call("?kind=schedule&id=cmxnoj9gc001xeihht8rw4tck&dryRun=1");
  assert.equal((await without.json()).result.outcome, "skipped_due_soon");
  const withPastDue = await call("?kind=schedule&pastDue=1&id=cmxnoj9gc001xeihht8rw4tck&dryRun=1");
  assert.equal(withPastDue.status, 200);
  assert.equal((await withPastDue.json()).result.outcome, "would_move");
});

test("the list: what LunarPay still bills, plus anything active at LunarPay with no RevOS row", async () => {
  mock.method(prisma.subscription, "findMany", async (a: { where: Record<string, unknown> }) =>
    "processor" in a.where ? [{ id: "cmr0wa9xu002cbuaa2hk8eg2v", lunarpaySubscriptionId: 212, nextPaymentOn: new Date("2026-12-17T00:00:00Z") }] : [{ lunarpaySubscriptionId: 212, processor: "lunarpay", status: "active" }]);
  mock.method(prisma.paymentSchedule, "findMany", async (a: { where: Record<string, unknown> }) => ("processor" in a.where ? [] : []));
  mock.method(lunarpay, "listSubscriptions", async () => ({ data: [{ id: 212 }, { id: 999 }], pagination: { page: 1, pages: 1, total: 2 } }));
  mock.method(lunarpay, "listSchedules", async () => ({ data: [{ id: 77 }], pagination: { page: 1, pages: 1, total: 1 } }));
  const { GET } = await import("../app/api/cron/fortis-move-one/route");
  assert.equal((await GET(new Request("https://revosportal.com/api/cron/fortis-move-one?list=1"))).status, 401);
  const res = await GET(new Request("https://revosportal.com/api/cron/fortis-move-one?list=1", { headers: { authorization: "Bearer s3cret" } }));
  const body = await res.json();
  assert.deepEqual(body.subscriptions, [{ id: "cmr0wa9xu002cbuaa2hk8eg2v", next: "2026-12-17" }]);
  assert.deepEqual(body.lunarpayOnly, { subscriptions: [999], schedules: [77] });
  assert.deepEqual(body.lunarpayStillBilling, []);
});

test("cancel a LunarPay-only subscription: refused when RevOS has a row; cancelled and confirmed otherwise", async () => {
  const count = mock.method(prisma.subscription, "count", async () => 1);
  let res = await call("?kind=lunarpay_cancel&lpId=466");
  assert.equal((await res.json()).result.outcome, "not_lunarpay_only");
  count.mock.mockImplementation(async () => 0);
  let state = "active";
  const cancel = mock.method(lunarpay, "cancelSubscription", async () => { state = "cancelled"; return { success: true, status: "cancelled" }; });
  mock.method(lunarpay, "getSubscription", async () => ({ data: { id: 466, status: state } }));
  res = await call("?kind=lunarpay_cancel&lpId=466");
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).result, { lpId: 466, outcome: "cancelled" });
  assert.equal(cancel.mock.callCount(), 1);
  assert.equal((await call("?kind=lunarpay_cancel&lpId=abc")).status, 400);
});

test("the list flags a subscription LunarPay still bills that RevOS shows cancelled or already moved", async () => {
  mock.method(prisma.subscription, "findMany", async (a: { where: Record<string, unknown> }) =>
    "processor" in a.where ? [] : [{ lunarpaySubscriptionId: 300, processor: "lunarpay", status: "cancelled" }, { lunarpaySubscriptionId: 301, processor: "fortis", status: "active" }]);
  mock.method(prisma.paymentSchedule, "findMany", async () => []);
  mock.method(lunarpay, "listSubscriptions", async () => ({ data: [{ id: 300 }, { id: 301 }], pagination: { page: 1, pages: 1, total: 2 } }));
  mock.method(lunarpay, "listSchedules", async () => ({ data: [], pagination: { page: 1, pages: 1, total: 0 } }));
  const { GET } = await import("../app/api/cron/fortis-move-one/route");
  const body = await (await GET(new Request("https://revosportal.com/api/cron/fortis-move-one?list=1", { headers: { authorization: "Bearer s3cret" } }))).json();
  assert.deepEqual(body.lunarpayStillBilling, [{ subscription: 300, revos: "lunarpay/cancelled" }, { subscription: 301, revos: "fortis/active" }]);
});
