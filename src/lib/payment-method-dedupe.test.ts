import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "./prisma";
import { upsertVaultedCard } from "./payment-method-dedupe";
import { isolatePrisma } from "./test-helpers/prisma";

let restorePrisma: () => void;
beforeEach(() => { restorePrisma = isolatePrisma(); });
afterEach(() => { mock.restoreAll(); restorePrisma(); });

const input = {
  customerId: "customer-1",
  setDefault: true,
  card: {
    fortisAccountVaultId: "31efa3732483237895c9a23d",
    sourceType: "cc",
    lastDigits: "1234",
    nameHolder: null,
    expMonth: "12",
    expYear: "2030",
  },
};

test("invalid customer ids and card metadata fail before any database access", async () => {
  const read = mock.method(prisma.paymentMethod, "findUnique", () => { throw new Error("Unexpected database access"); });
  for (const customerId of [{ not: "" }, { $ne: null }, ["customer-1"], null, undefined, 12, ""]) {
    await assert.rejects(upsertVaultedCard({ ...input, customerId } as never), { name: "ZodError" });
  }
  await assert.rejects(upsertVaultedCard({ ...input, card: { ...input.card, lastDigits: { not: null } } } as never), { name: "ZodError" });
  await assert.rejects(upsertVaultedCard({ ...input, card: { ...input.card, fortisAccountVaultId: { not: null } } } as never), { name: "ZodError" });
  assert.equal(read.mock.callCount(), 0);
});

test("a vault id belonging to another customer cannot change cards or defaults", async () => {
  mock.method(prisma.paymentMethod, "findUnique", async () => ({ id: "other-card", customerId: "customer-2" }));
  const defaults = mock.method(prisma.paymentMethod, "updateMany", async () => ({ count: 0 }));
  const update = mock.method(prisma.paymentMethod, "update", async () => null);
  await assert.rejects(upsertVaultedCard(input), /different customer/);
  assert.equal(defaults.mock.callCount(), 0);
  assert.equal(update.mock.callCount(), 0);
});

test("re-adding the same card keeps its row, points it at the new vault, and renews the expiry", async () => {
  mock.method(prisma.paymentMethod, "findUnique", async () => null);
  const find = mock.method(prisma.paymentMethod, "findFirst", async () => ({ id: "existing-card", customerId: input.customerId, nameHolder: "Existing name" }));
  const defaults = mock.method(prisma.paymentMethod, "updateMany", async () => ({ count: 1 }));
  const update = mock.method(prisma.paymentMethod, "update", async () => ({ id: "existing-card" }));
  assert.deepEqual(await upsertVaultedCard(input), { id: "existing-card", deduped: true });
  assert.deepEqual(find.mock.calls[0].arguments[0]?.where, { customerId: { equals: "customer-1" }, lastDigits: "1234", sourceType: "cc", isActive: true });
  assert.deepEqual(defaults.mock.calls[0].arguments[0], { where: { customerId: { equals: "customer-1" }, isDefault: true }, data: { isDefault: false } });
  assert.deepEqual(update.mock.calls[0].arguments[0], {
    where: { id: "existing-card" },
    data: { fortisAccountVaultId: "31efa3732483237895c9a23d", nameHolder: "Existing name", expMonth: "12", expYear: "2030", isActive: true, isDefault: true },
  });
});

test("a new non-default card is created without clearing the existing default", async () => {
  mock.method(prisma.paymentMethod, "findUnique", async () => null);
  mock.method(prisma.paymentMethod, "findFirst", async () => null);
  const defaults = mock.method(prisma.paymentMethod, "updateMany", async () => ({ count: 0 }));
  const create = mock.method(prisma.paymentMethod, "create", async () => ({ id: "new-card" }));
  assert.deepEqual(await upsertVaultedCard({ ...input, setDefault: false }), { id: "new-card", deduped: false });
  assert.equal(defaults.mock.callCount(), 0);
  assert.deepEqual(create.mock.calls[0].arguments[0]?.data, { ...input.card, customerId: "customer-1", isDefault: false });
});

test("a card the bank has a dispute on stays blocked when typed again, even after its row was removed", async () => {
  mock.method(prisma.paymentMethod, "findUnique", async () => null);
  const blockedAt = new Date("2026-12-20T00:00:00Z");
  // No active row of the card any more; a removed one is blocked.
  mock.method(prisma.paymentMethod, "findFirst", async (a: { where: { blockedAt?: unknown } }) =>
    a.where.blockedAt ? { id: "old-card", customerId: input.customerId, isActive: false, blockedAt, blockedReason: "disputed", blockedDisputeId: "d-1" } : null,
  );
  const defaults = mock.method(prisma.paymentMethod, "updateMany", async () => ({ count: 0 }));
  const create = mock.method(prisma.paymentMethod, "create", async () => ({ id: "new-card" }));
  assert.deepEqual(await upsertVaultedCard(input), { id: "new-card", deduped: false });
  const data = create.mock.calls[0].arguments[0]?.data as Record<string, unknown>;
  assert.deepEqual([data.blockedAt, data.blockedReason, data.blockedDisputeId, data.isDefault], [blockedAt, "disputed", "d-1", false]);
  assert.equal(defaults.mock.callCount(), 0, "a blocked card never becomes the default");
});

test("two active rows of the same card: the blocked one is the one saved to", async () => {
  mock.method(prisma.paymentMethod, "findUnique", async () => null);
  const blockedAt = new Date("2026-12-20T00:00:00Z");
  mock.method(prisma.paymentMethod, "findFirst", async (a: { where: { blockedAt?: unknown } }) =>
    a.where.blockedAt
      ? { id: "blocked-row", customerId: input.customerId, isActive: true, blockedAt, blockedReason: "disputed", blockedDisputeId: "d-1", nameHolder: null }
      : { id: "clean-row", customerId: input.customerId, isActive: true, blockedAt: null, nameHolder: null },
  );
  mock.method(prisma.paymentMethod, "updateMany", async () => ({ count: 0 }));
  const update = mock.method(prisma.paymentMethod, "update", async () => ({ id: "blocked-row" }));
  assert.deepEqual(await upsertVaultedCard(input), { id: "blocked-row", deduped: true });
  const arg = update.mock.calls[0].arguments[0] as { where: { id: string }; data: Record<string, unknown> };
  assert.equal(arg.where.id, "blocked-row");
  assert.equal(arg.data.isDefault, undefined);
});
