import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import type { PaymentMethod } from "@prisma/client";
import { prisma } from "./prisma";
import { linkedCard, withoutLinkedDuplicates } from "./linked-card";
import { isolatePrisma } from "./test-helpers/prisma";

// A card row saved before Dec 2026 that wasn't linked to Fortis uses the patient's linked
// copy of the same card, so nobody is ever asked to re-enter a card.

const row = (over: Partial<PaymentMethod> = {}) =>
  ({ id: "pm-dup", customerId: "cust-1", fortisAccountVaultId: null, lastDigits: "4242", expMonth: "04", expYear: "2028", isActive: true, ...over }) as PaymentMethod;

let restorePrisma: () => void;
beforeEach(() => {
  restorePrisma = isolatePrisma();
});
afterEach(() => {
  mock.restoreAll();
  restorePrisma();
});

test("a linked card is used as it is, without a lookup", async () => {
  const find = mock.method(prisma.paymentMethod, "findFirst", async () => null);
  const card = await linkedCard(row({ fortisAccountVaultId: "31efa3732483237895c9a23d" }));
  assert.equal(card?.fortisAccountVaultId, "31efa3732483237895c9a23d");
  assert.equal(find.mock.callCount(), 0);
});

test("an unlinked duplicate uses the patient's linked card with the same last 4 and expiry", async () => {
  const find = mock.method(prisma.paymentMethod, "findFirst", async () => row({ id: "pm-linked", fortisAccountVaultId: "31efa3732483237895c9a23e" }));
  const card = await linkedCard(row());
  assert.equal(card?.id, "pm-linked");
  const where = (find.mock.calls[0].arguments[0] as { where: Record<string, unknown> }).where;
  assert.deepEqual(where, { customerId: "cust-1", isActive: true, fortisAccountVaultId: { not: null }, lastDigits: "4242", expMonth: "04", expYear: "2028" });
});

test("no linked copy (or no last 4 to match on): null, so the route explains instead of charging", async () => {
  mock.method(prisma.paymentMethod, "findFirst", async () => null);
  assert.equal(await linkedCard(row()), null);
  assert.equal(await linkedCard(row({ lastDigits: null })), null);
});

test("one row per card: an unlinked duplicate of a linked card is hidden; other cards stay", () => {
  const card = (id: string, vault: string | null, last: string | null, mm = "08", yy = "31") =>
    ({ id, fortisAccountVaultId: vault, lastDigits: last, expMonth: mm, expYear: yy });
  const shown = withoutLinkedDuplicates([
    card("linked", "31efa3732483237895c9a23d", "5596"),
    card("dup", null, "5596"),
    card("other-expiry", null, "5596", "09"),
    card("unlinked-only", null, "1111"),
    card("no-digits", null, null),
  ]).map((c) => c.id);
  assert.deepEqual(shown, ["linked", "other-expiry", "unlinked-only", "no-digits"]);
});
