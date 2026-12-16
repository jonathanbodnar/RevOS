import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "./prisma";
import { isolatePrisma } from "./test-helpers/prisma";
import { payments, type VaultSummary } from "./payments";
import { linkCardsToFortis } from "./fortis-migration";

// Linking saved cards to their Fortis tokens: only a single clear match is
// linked, never a guess. Made-up ids only.

let restorePrisma: () => void;
beforeEach(() => {
  restorePrisma = isolatePrisma();
  mock.method(prisma.auditLog, "create", async () => ({}));
});
afterEach(() => {
  mock.restoreAll();
  restorePrisma();
});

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
