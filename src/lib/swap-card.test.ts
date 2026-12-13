import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { prisma } from "./prisma";
import { lunarpay, LunarPayError } from "./lunarpay";
import { isolatePrisma } from "./test-helpers/prisma";
import { POST as swapCard } from "../app/api/clinic/subscriptions/[id]/swap-card/route";

// Swapping a subscription's card (after a decline): clinic admins can, as well
// as super admins; providers can't. The real handler runs; the session,
// database and LunarPay are mocked.
const nextAuth = createRequire(import.meta.url)("next-auth/next");
const as = (originalRole: string) => ({
  user: { id: `u-${originalRole}`, originalRole, effectiveClinicId: "clinic-1" },
});
const swap = () =>
  swapCard(
    new Request("http://localhost/api/clinic/subscriptions/sub-1/swap-card", {
      method: "POST",
      body: JSON.stringify({ paymentMethodId: "pm-new" }),
    }),
    { params: Promise.resolve({ id: "sub-1" }) },
  );

const activeSub = {
  id: "sub-1",
  clinicId: "clinic-1",
  customerId: "cust-1",
  paymentMethodId: "pm-old",
  lunarpaySubscriptionId: 466,
  amountCents: 26014,
  frequency: "monthly",
  status: "active",
  nextPaymentOn: new Date(Date.now() + 10 * 86_400_000),
  customer: { lunarpayCustomerId: 1251 },
};

let restorePrisma: () => void;
let audit: ReturnType<typeof mock.method>;
beforeEach(() => {
  restorePrisma = isolatePrisma();
  audit = mock.method(prisma.auditLog, "create", async () => ({}));
});
afterEach(() => {
  mock.restoreAll();
  restorePrisma();
});

const auditRow = (action: string) =>
  audit.mock.calls.map((c) => (c.arguments[0] as { data: Record<string, unknown> }).data).find((d) => d.action === action);

function mockSubAndCard() {
  mock.method(prisma.subscription, "findFirst", async () => activeSub);
  mock.method(prisma.paymentMethod, "findFirst", async () => ({
    id: "pm-new", lunarpayPaymentMethodId: 2048, lunarpayCustomerId: 1251,
  }));
}

test("providers can't swap a subscription's card", async () => {
  mock.method(nextAuth, "getServerSession", async () => as("PROVIDER"));
  const find = mock.method(prisma.subscription, "findFirst", async () => activeSub);
  const cancel = mock.method(lunarpay, "cancelSubscription", async () => ({}));

  assert.equal((await swap())?.status, 403);
  assert.equal(find.mock.callCount(), 0);
  assert.equal(cancel.mock.callCount(), 0);
});

test("a clinic admin moves the subscription to the new card, keeping the billing date", async () => {
  mock.method(nextAuth, "getServerSession", async () => as("CLINIC_ADMIN"));
  mockSubAndCard();
  mock.method(lunarpay, "cancelSubscription", async () => ({}));
  const create = mock.method(lunarpay, "createSubscription", async () => ({
    data: { id: 900, status: "active", startOn: null, nextPaymentOn: activeSub.nextPaymentOn.toISOString() },
  }));
  const update = mock.method(prisma.subscription, "update", async () => ({ id: "sub-1" }));

  const res = (await swap())!;

  assert.equal(res.status, 200);
  assert.equal(create.mock.calls[0].arguments[0]?.paymentMethodId, 2048);
  assert.equal(create.mock.calls[0].arguments[0]?.amount, 26014);
  assert.equal((update.mock.calls[0].arguments[0] as { data: { paymentMethodId: string } }).data.paymentMethodId, "pm-new");
  const row = auditRow("subscription.swap_card");
  assert.equal(row?.actorRole, "CLINIC_ADMIN");
  assert.equal(row?.clinicId, "clinic-1");
});

test("if the new subscription can't start after the old one stopped, it's marked cancelled and the admin is told", async () => {
  mock.method(nextAuth, "getServerSession", async () => as("CLINIC_ADMIN"));
  mockSubAndCard();
  mock.method(lunarpay, "cancelSubscription", async () => ({}));
  mock.method(lunarpay, "createSubscription", async () => {
    throw new LunarPayError("Payment method invalid", 422);
  });
  const update = mock.method(prisma.subscription, "update", async () => ({}));

  const res = (await swap())!;
  const body = await res.json();

  assert.equal(res.status, 422);
  assert.match(body.error, /old subscription was stopped/);
  assert.match(body.error, /Start a new subscription/);
  assert.deepEqual((update.mock.calls[0].arguments[0] as { data: unknown }).data, { status: "cancelled" });
  const failed = auditRow("subscription.swap_card.failed");
  assert.equal(JSON.parse(String(failed?.metadata)).oldCancelled, true);
});

test("if the old subscription can't be stopped, nothing changes", async () => {
  mock.method(nextAuth, "getServerSession", async () => as("CLINIC_ADMIN"));
  mockSubAndCard();
  mock.method(lunarpay, "cancelSubscription", async () => {
    throw new LunarPayError("LunarPay unavailable", 503);
  });
  const create = mock.method(lunarpay, "createSubscription", async () => ({}));
  const update = mock.method(prisma.subscription, "update", async () => ({}));

  const res = (await swap())!;

  assert.equal(res.status, 503);
  assert.equal(create.mock.callCount(), 0);
  assert.equal(update.mock.callCount(), 0);
  assert.equal(JSON.parse(String(auditRow("subscription.swap_card.failed")?.metadata)).oldCancelled, false);
});
