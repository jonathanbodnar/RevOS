import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { prisma } from "./prisma";
import { isolatePrisma } from "./test-helpers/prisma";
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

test("a subscription RevOS doesn't bill (from before Dec 2026, never moved) is refused and recorded, nothing changes", async () => {
  for (const processor of ["lunarpay", "moving"]) {
    mock.restoreAll();
    audit = mock.method(prisma.auditLog, "create", async () => ({}));
    mock.method(nextAuth, "getServerSession", async () => as("CLINIC_ADMIN"));
    mock.method(prisma.subscription, "findFirst", async () => ({ ...activeSub, processor }));
    const card = mock.method(prisma.paymentMethod, "findFirst", async () => ({ id: "pm-new", fortisAccountVaultId: "31efa3732483237895c9a23d" }));
    const update = mock.method(prisma.subscription, "update", async () => ({}));

    const res = (await swap())!;
    assert.equal(res.status, 409, processor);
    assert.match((await res.json()).error, /doesn't bill this subscription/);
    assert.equal(update.mock.callCount(), 0);
    assert.equal(card.mock.callCount(), 0);
    const row = JSON.parse(String(auditRow("subscription.swap_card.failed")?.metadata));
    assert.equal(row.stage, "not_billed_by_revos");
    assert.equal(row.processor, processor);
  }
});

test("an over-long payment method id is refused before anything is read or recorded", async () => {
  mock.method(nextAuth, "getServerSession", async () => as("CLINIC_ADMIN"));
  const find = mock.method(prisma.subscription, "findFirst", async () => activeSub);
  const res = await swapCard(
    new Request("http://localhost/api/clinic/subscriptions/sub-1/swap-card", {
      method: "POST",
      body: JSON.stringify({ paymentMethodId: "x".repeat(41) }),
    }),
    { params: Promise.resolve({ id: "sub-1" }) },
  );
  assert.equal(res!.status, 400);
  assert.equal(find.mock.callCount(), 0);
  assert.equal(audit.mock.callCount(), 0);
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
