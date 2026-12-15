import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "./prisma";
import { isolatePrisma } from "./test-helpers/prisma";
import { lunarpay, LunarPayError } from "./lunarpay";
import { payments, type VaultSummary } from "./payments";
import { cancelAtLunarPay, linkCardsToFortis, moveBillingToFortis } from "./fortis-migration";

// Moving billing off LunarPay: cancel there, confirm, only then let RevOS bill
// it, so a subscription is never billed by both (or charged twice). Made-up
// ids only.

const actor = { id: "admin-1", role: "SUPER_ADMIN" };
const inDays = (d: number) => new Date(Date.now() + d * 86_400_000);
const lpSub = (over: Record<string, unknown> = {}) => ({
  id: "sub-1",
  clinicId: "clinic-1",
  customerId: "cust-1",
  lunarpaySubscriptionId: 466,
  processor: "lunarpay",
  status: "active",
  amountCents: 26014,
  frequency: "monthly",
  paymentMethodId: "pm-1",
  nextPaymentOn: inDays(10),
  paymentMethod: { id: "pm-1", customerId: "cust-1", fortisAccountVaultId: "31efa3732483237895c9a23d", isActive: true, lunarpayPaymentMethodId: 2048 },
  ...over,
});
const lpState = (over: Record<string, unknown> = {}) => ({ id: 466, status: "active", nextPaymentOn: inDays(10).toISOString(), amount: 26014, frequency: "monthly", paymentMethodId: 2048, ...over });

let restorePrisma: () => void;
beforeEach(() => {
  restorePrisma = isolatePrisma();
  mock.method(prisma.auditLog, "create", async () => ({}));
  mock.method(prisma.paymentSchedule, "findMany", async () => []);
});
afterEach(() => {
  mock.restoreAll();
  restorePrisma();
});

function mockSub(row = lpSub()) {
  mock.method(prisma.subscription, "findMany", async () => [{ id: row.id }]);
  mock.method(prisma.subscription, "findUnique", async () => row);
}

test("a subscription is claimed, cancelled at LunarPay, confirmed cancelled, then billed by RevOS from LunarPay's next date", async () => {
  const next = inDays(10);
  mockSub();
  const claim = mock.method(prisma.subscription, "updateMany", async () => ({ count: 1 }));
  let cancelled = false;
  const cancel = mock.method(lunarpay, "cancelSubscription", async () => { cancelled = true; return {}; });
  mock.method(lunarpay, "getSubscription", async () => ({ data: lpState({ status: cancelled ? "cancelled" : "active", nextPaymentOn: next.toISOString() }) }));
  const update = mock.method(prisma.subscription, "update", async () => ({}));

  const [r] = await moveBillingToFortis({ dryRun: false, actor });

  assert.equal(r.outcome, "moved");
  assert.deepEqual(claim.mock.calls[0].arguments[0], { where: { id: "sub-1", processor: "lunarpay" }, data: { processor: "moving" } });
  assert.equal(cancel.mock.callCount(), 1);
  const data = (update.mock.calls[0].arguments[0] as { data: Record<string, unknown> }).data;
  assert.equal(data.processor, "fortis");
  assert.equal((data.nextPaymentOn as Date).toISOString(), next.toISOString());
  assert.equal(data.paymentMethodId, "pm-1");
});

test("anything LunarPay is about to charge is left for a later run; a missing or past date is reported as such", async () => {
  mockSub();
  const cancel = mock.method(lunarpay, "cancelSubscription", async () => ({}));
  mock.method(lunarpay, "getSubscription", async () => ({ data: lpState({ nextPaymentOn: inDays(1).toISOString() }) }));
  assert.equal((await moveBillingToFortis({ dryRun: false, actor }))[0].outcome, "skipped_due_soon");
  mock.restoreAll();
  mock.method(prisma.auditLog, "create", async () => ({}));
  mock.method(prisma.paymentSchedule, "findMany", async () => []);
  mockSub();
  mock.method(lunarpay, "getSubscription", async () => ({ data: lpState({ nextPaymentOn: null }) }));
  assert.equal((await moveBillingToFortis({ dryRun: false, actor }))[0].outcome, "skipped_no_next_date");
  assert.equal(cancel.mock.callCount(), 0);
});

test("a different amount, frequency or card at LunarPay blocks the move before anything is cancelled", async () => {
  for (const diff of [{ amount: 36404 }, { frequency: "weekly" }]) {
    mock.restoreAll();
    mock.method(prisma.auditLog, "create", async () => ({}));
    mock.method(prisma.paymentSchedule, "findMany", async () => []);
    mockSub();
    mock.method(lunarpay, "getSubscription", async () => ({ data: lpState(diff) }));
    const cancel = mock.method(lunarpay, "cancelSubscription", async () => ({}));
    const [r] = await moveBillingToFortis({ dryRun: false, actor });
    assert.equal(r.outcome, "skipped_mismatch", JSON.stringify(diff));
    assert.equal(cancel.mock.callCount(), 0);
  }
  mock.restoreAll();
  mock.method(prisma.auditLog, "create", async () => ({}));
  mock.method(prisma.paymentSchedule, "findMany", async () => []);
  mockSub();
  mock.method(lunarpay, "getSubscription", async () => ({ data: lpState({ paymentMethodId: 9999 }) }));
  mock.method(prisma.paymentMethod, "findFirst", async () => null);
  assert.equal((await moveBillingToFortis({ dryRun: false, actor }))[0].outcome, "skipped_mismatch");
});

test("a card not linked to Fortis yet blocks the move (it would have nothing to charge)", async () => {
  mockSub(lpSub({ paymentMethod: { id: "pm-1", customerId: "cust-1", fortisAccountVaultId: null, isActive: true, lunarpayPaymentMethodId: 2048 } }));
  mock.method(lunarpay, "getSubscription", async () => ({ data: lpState() }));
  const cancel = mock.method(lunarpay, "cancelSubscription", async () => ({}));
  const [r] = await moveBillingToFortis({ dryRun: false, actor });
  assert.equal(r.outcome, "skipped_card_not_linked");
  assert.equal(cancel.mock.callCount(), 0);
});

test("if LunarPay's cancel errors and it still shows active, it goes back to LunarPay untouched", async () => {
  mockSub();
  mock.method(prisma.subscription, "updateMany", async () => ({ count: 1 }));
  mock.method(lunarpay, "getSubscription", async () => ({ data: lpState() }));
  mock.method(lunarpay, "cancelSubscription", async () => { throw new LunarPayError("LunarPay unavailable", 503); });
  const update = mock.method(prisma.subscription, "update", async () => ({}));
  const [r] = await moveBillingToFortis({ dryRun: false, actor });
  assert.equal(r.outcome, "error");
  assert.deepEqual((update.mock.calls[0].arguments[0] as { data: unknown }).data, { processor: "lunarpay" });
});

test("if LunarPay's cancel errors but it did go through, the move still completes", async () => {
  mockSub();
  mock.method(prisma.subscription, "updateMany", async () => ({ count: 1 }));
  let calls = 0;
  mock.method(lunarpay, "getSubscription", async () => ({ data: lpState({ status: calls++ === 0 ? "active" : "cancelled" }) }));
  mock.method(lunarpay, "cancelSubscription", async () => { throw new LunarPayError("timeout", 504); });
  const update = mock.method(prisma.subscription, "update", async () => ({}));
  const [r] = await moveBillingToFortis({ dryRun: false, actor });
  assert.equal(r.outcome, "moved");
  assert.equal((update.mock.calls[0].arguments[0] as { data: { processor: string } }).data.processor, "fortis");
});

test("a cancel LunarPay can't confirm leaves it 'moving': nobody bills it until it's checked", async () => {
  mockSub();
  mock.method(prisma.subscription, "updateMany", async () => ({ count: 1 }));
  mock.method(lunarpay, "getSubscription", async () => ({ data: lpState() }));
  mock.method(lunarpay, "cancelSubscription", async () => ({}));
  const update = mock.method(prisma.subscription, "update", async () => ({}));
  const [r] = await moveBillingToFortis({ dryRun: false, actor });
  assert.equal(r.outcome, "cancel_unconfirmed");
  assert.equal(update.mock.callCount(), 0);
});

test("a dry run reads LunarPay but changes nothing", async () => {
  mockSub();
  mock.method(lunarpay, "getSubscription", async () => ({ data: lpState() }));
  const claim = mock.method(prisma.subscription, "updateMany", async () => ({ count: 1 }));
  const cancel = mock.method(lunarpay, "cancelSubscription", async () => ({}));
  const [r] = await moveBillingToFortis({ dryRun: true, actor });
  assert.equal(r.outcome, "would_move");
  assert.equal(claim.mock.callCount(), 0);
  assert.equal(cancel.mock.callCount(), 0);
});

test("staff cancelling a LunarPay subscription cancels it there (confirmed) before marking it cancelled", async () => {
  mock.method(prisma.subscription, "findUniqueOrThrow", async () => lpSub());
  let cancelled = false;
  mock.method(lunarpay, "cancelSubscription", async () => { cancelled = true; return {}; });
  mock.method(lunarpay, "getSubscription", async () => ({ data: lpState({ status: cancelled ? "cancelled" : "active" }) }));
  const update = mock.method(prisma.subscription, "update", async () => ({}));
  await cancelAtLunarPay("subscription", "sub-1");
  assert.equal((update.mock.calls[0].arguments[0] as { data: { status: string } }).data.status, "cancelled");

  mock.restoreAll();
  mock.method(prisma.subscription, "findUniqueOrThrow", async () => lpSub());
  mock.method(lunarpay, "cancelSubscription", async () => ({}));
  mock.method(lunarpay, "getSubscription", async () => ({ data: lpState() }));
  const update2 = mock.method(prisma.subscription, "update", async () => ({}));
  await assert.rejects(cancelAtLunarPay("subscription", "sub-1"), /didn't confirm/);
  assert.equal(update2.mock.callCount(), 0, "not marked cancelled while LunarPay still bills it");
});

// ── Linking cards ───────────────────────────────────────────────────────────

const vault = (id: string, over: Partial<VaultSummary> = {}): VaultSummary => ({
  accountVaultId: id,
  sourceType: "cc",
  lastDigits: "4242",
  expMonth: "04",
  expYear: "2028",
  nameHolder: "Pat Doe",
  contactEmail: null,
  active: true,
  ...over,
});

function mockVaults(list: VaultSummary[]) {
  mock.method(payments, "listVaults", async function* () {
    for (const v of list) yield v;
  });
}

const unlinked = (over: Record<string, unknown> = {}) => ({
  id: "pm-1",
  lastDigits: "4242",
  expMonth: "4",
  expYear: "2028",
  nameHolder: "Pat Doe",
  customer: { email: "pat@example.com", firstName: "Pat", lastName: "Doe" },
  ...over,
});

test("a card is linked when one vault has its last four, expiry and holder name", async () => {
  let call = 0;
  mock.method(prisma.paymentMethod, "findMany", async () => (call++ === 0 ? [unlinked()] : []));
  mockVaults([vault("aaaaaaaaaaaaaaaaaaaaaaa1"), vault("aaaaaaaaaaaaaaaaaaaaaaa2", { lastDigits: "1111" })]);
  const update = mock.method(prisma.paymentMethod, "update", async () => ({}));

  const r = await linkCardsToFortis({ dryRun: false });

  assert.deepEqual(r.linked, [{ paymentMethodId: "pm-1", accountVaultId: "aaaaaaaaaaaaaaaaaaaaaaa1", how: "last4+exp+name" }]);
  assert.deepEqual((update.mock.calls[0].arguments[0] as { data: unknown }).data, { fortisAccountVaultId: "aaaaaaaaaaaaaaaaaaaaaaa1" });
});

test("two vaults that both fit, or one nothing confirms, are reported and never guessed", async () => {
  let call = 0;
  mock.method(prisma.paymentMethod, "findMany", async () =>
    call++ === 0 ? [unlinked(), unlinked({ id: "pm-2", lastDigits: "9999", nameHolder: "Someone Else", customer: { email: null, firstName: "S", lastName: "E" } })] : [],
  );
  mockVaults([vault("aaaaaaaaaaaaaaaaaaaaaaa1"), vault("aaaaaaaaaaaaaaaaaaaaaaa2"), vault("aaaaaaaaaaaaaaaaaaaaaaa3", { lastDigits: "9999", nameHolder: "Pat Doe" })]);
  const update = mock.method(prisma.paymentMethod, "update", async () => ({}));

  const r = await linkCardsToFortis({ dryRun: false });

  assert.equal(r.linked.length, 0);
  assert.deepEqual(r.ambiguous.map((a) => a.paymentMethodId).sort(), ["pm-1", "pm-2"]);
  assert.equal(update.mock.callCount(), 0);
});

test("the vault's contact email settles a match the name can't", async () => {
  let call = 0;
  mock.method(prisma.paymentMethod, "findMany", async () => (call++ === 0 ? [unlinked({ nameHolder: "P. Doe" })] : []));
  mockVaults([vault("aaaaaaaaaaaaaaaaaaaaaaa1", { nameHolder: "PAT D", contactEmail: "PAT@example.com" }), vault("aaaaaaaaaaaaaaaaaaaaaaa2", { nameHolder: "Other" })]);
  mock.method(prisma.paymentMethod, "update", async () => ({}));

  const r = await linkCardsToFortis({ dryRun: true });

  assert.deepEqual(r.linked, [{ paymentMethodId: "pm-1", accountVaultId: "aaaaaaaaaaaaaaaaaaaaaaa1", how: "last4+exp+email" }]);
});
