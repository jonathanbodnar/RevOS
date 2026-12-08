import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { NextRequest } from "next/server";
import { prisma } from "./prisma";
import { isolatePrisma } from "./test-helpers/prisma";
import { cardLastFour, cardMatchLabel } from "./card-search";
import { GET as search } from "../app/api/admin/customers/search/route";

test("a four-digit search, with or without card words, is a card search", () => {
  for (const q of ["9492", "x9492", "X9492", "•••• 9492", "**** 9492", "card ending 9492", "ending in 9492", "card 9492", "#9492"]) {
    assert.equal(cardLastFour(q), "9492", q);
  }
  for (const q of ["94", "94921", "214-555-9492", "Jane 9492", "9492@clinic.com", "visa", ""]) {
    assert.equal(cardLastFour(q), null, q);
  }
});

test("the match label shows the card, its expiry and whether it was removed", () => {
  assert.equal(cardMatchLabel({ last4: "9492", exp: "04/28", removed: false }), "Card •••• 9492, exp 04/28");
  assert.equal(cardMatchLabel({ last4: "9492", exp: null, removed: true }), "Card •••• 9492 (removed)");
});

// The super-admin search runs for real; the session and database are mocked.
const nextAuth = createRequire(import.meta.url)("next-auth/next");
const row = (id: string, lastName: string) => ({
  id, firstName: "Pat", lastName, email: `${id}@x.test`, phone: null, isActive: true, clinicId: "clinic-1", clinic: { name: "Oak" },
});
let restorePrisma: () => void;
let audits: { action: string; metadata: unknown }[];
beforeEach(() => {
  restorePrisma = isolatePrisma();
  audits = [];
  mock.method(nextAuth, "getServerSession", async () => ({ user: { id: "admin", originalRole: "SUPER_ADMIN" } }));
  mock.method(prisma.auditLog, "create", async (a: { data: { action: string; metadata: unknown } }) => {
    audits.push(a.data);
    return {};
  });
});
afterEach(() => {
  mock.restoreAll();
  restorePrisma();
});

test("searching 9492 lists the patient whose card ends in 9492 first, labeled, ahead of phone matches", async () => {
  mock.method(prisma.paymentMethod, "findMany", async () => [
    { customerId: "c-card", lastDigits: "9492", expMonth: "4", expYear: "2028", isActive: false },
  ]);
  mock.method(prisma, "$queryRaw", async () => [{ id: "c-phone" }]);
  mock.method(prisma.customer, "findMany", async (args: { where: { id?: unknown } }) =>
    args.where.id ? [row("c-card", "Zed")] : [row("c-phone", "Able")],
  );
  const res = await search(new NextRequest("http://localhost/api/admin/customers/search?q=card%20ending%209492&includeInactive=1"));
  const body = (await res!.json()) as { results: { id: string; card: string | null }[] };
  assert.deepEqual(body.results.map((r) => r.id), ["c-card", "c-phone"]);
  assert.equal(body.results[0].card, "Card •••• 9492, exp 04/28 (removed)");
  assert.equal(body.results[1].card, null);
  const meta = JSON.parse(String(audits.find((a) => a.action === "customer.search")?.metadata));
  assert.deepEqual(meta, { queryLength: 16, byCard: true });
});

test("a name search doesn't look at cards", async () => {
  const cards = mock.method(prisma.paymentMethod, "findMany", async () => []);
  mock.method(prisma.customer, "findMany", async () => [row("c-1", "Smith")]);
  const res = await search(new NextRequest("http://localhost/api/admin/customers/search?q=smith"));
  const body = (await res!.json()) as { results: { id: string; card: string | null }[] };
  assert.equal(cards.mock.callCount(), 0);
  assert.deepEqual(body.results.map((r) => [r.id, r.card]), [["c-1", null]]);
});
