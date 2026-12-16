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
