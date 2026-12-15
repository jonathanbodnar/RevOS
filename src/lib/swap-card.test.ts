import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { prisma } from "./prisma";
import { isolatePrisma } from "./test-helpers/prisma";
import { lunarpay } from "./lunarpay";
import { POST as swapCard } from "../app/api/clinic/subscriptions/[id]/swap-card/route";

// Swapping a subscription's card (after a decline): clinic admins can, as well
// as super admins; providers can't. RevOS bills the subscription itself, so a
// swap only repoints it: nothing is charged and the billing date stays. The
// real handler runs; the session and database are mocked.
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
  processor: "fortis",
  amountCents: 26014,
  frequency: "monthly",
  status: "active",
  nextPaymentOn: new Date(Date.now() + 10 * 86_400_000),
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

test("providers can't swap a subscription's card", async () => {
  mock.method(nextAuth, "getServerSession", async () => as("PROVIDER"));
  const find = mock.method(prisma.subscription, "findFirst", async () => activeSub);

  assert.equal((await swap())?.status, 403);
  assert.equal(find.mock.callCount(), 0);
});

test("a clinic admin points the subscription at the new card; the date and amount stay", async () => {
  mock.method(nextAuth, "getServerSession", async () => as("CLINIC_ADMIN"));
  mock.method(prisma.subscription, "findFirst", async () => activeSub);
  mock.method(prisma.paymentMethod, "findFirst", async () => ({ id: "pm-new", fortisAccountVaultId: "31efa3732483237895c9a23d" }));
  const update = mock.method(prisma.subscription, "update", async () => ({ id: "sub-1" }));

  const res = (await swap())!;

  assert.equal(res.status, 200);
  assert.deepEqual((update.mock.calls[0].arguments[0] as { data: unknown }).data, { paymentMethodId: "pm-new" });
  const row = auditRow("subscription.swap_card");
  assert.equal(row?.actorRole, "CLINIC_ADMIN");
  assert.equal(row?.clinicId, "clinic-1");
});

test("a card saved before Fortis and not linked yet can't take the subscription", async () => {
  mock.method(nextAuth, "getServerSession", async () => as("CLINIC_ADMIN"));
  mock.method(prisma.subscription, "findFirst", async () => activeSub);
  mock.method(prisma.paymentMethod, "findFirst", async () => ({ id: "pm-new", fortisAccountVaultId: null }));
  const update = mock.method(prisma.subscription, "update", async () => ({}));

  const res = (await swap())!;
  assert.equal(res.status, 409);
  assert.equal(update.mock.callCount(), 0);
});

test("a subscription mid-move can't be swapped; one LunarPay still bills is moved to Fortis on the new card", async () => {
  mock.method(nextAuth, "getServerSession", async () => as("CLINIC_ADMIN"));
  mock.method(prisma.subscription, "findFirst", async () => ({ ...activeSub, processor: "moving" }));
  const update = mock.method(prisma.subscription, "update", async () => ({}));
  assert.equal((await swap())!.status, 409);
  assert.equal(update.mock.callCount(), 0);

  mock.restoreAll();
  audit = mock.method(prisma.auditLog, "create", async () => ({}));
  mock.method(nextAuth, "getServerSession", async () => as("CLINIC_ADMIN"));
  const lpRow = { ...activeSub, processor: "lunarpay", lunarpaySubscriptionId: 466, paymentMethod: { id: "pm-old", customerId: "cust-1", fortisAccountVaultId: null, isActive: true, lunarpayPaymentMethodId: 2048 } };
  mock.method(prisma.subscription, "findFirst", async () => lpRow);
  mock.method(prisma.subscription, "findUnique", async () => lpRow);
  mock.method(prisma.paymentMethod, "findFirst", async () => ({ id: "pm-new", fortisAccountVaultId: "31efa3732483237895c9a23d" }));
  mock.method(prisma.subscription, "updateMany", async () => ({ count: 1 }));
  let cancelled = false;
  mock.method(lunarpay, "cancelSubscription", async () => { cancelled = true; return {}; });
  mock.method(lunarpay, "getSubscription", async () => ({ data: { id: 466, status: cancelled ? "cancelled" : "active", nextPaymentOn: activeSub.nextPaymentOn.toISOString(), amount: 26014, frequency: "monthly", paymentMethodId: 2048 } }));
  const moved = mock.method(prisma.subscription, "update", async () => ({}));

  const res = (await swap())!;
  assert.equal(res.status, 200);
  const data = (moved.mock.calls[0].arguments[0] as { data: Record<string, unknown> }).data;
  assert.equal(data.processor, "fortis");
  assert.equal(data.paymentMethodId, "pm-new");
});

test("if the save fails, nothing was charged and it says so", async () => {
  mock.method(nextAuth, "getServerSession", async () => as("CLINIC_ADMIN"));
  mock.method(prisma.subscription, "findFirst", async () => activeSub);
  mock.method(prisma.paymentMethod, "findFirst", async () => ({ id: "pm-new", fortisAccountVaultId: "31efa3732483237895c9a23d" }));
  mock.method(prisma.subscription, "update", async () => {
    throw new Error("connection reset");
  });

  const res = (await swap())!;
  const body = await res.json();
  assert.equal(res.status, 500);
  assert.match(body.error, /Nothing was charged/);
  assert.equal(JSON.parse(String(auditRow("subscription.swap_card.failed")?.metadata)).stage, "save");
});
