import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "./prisma";
import { payments, PaymentError } from "./payments";
import { isolatePrisma } from "./test-helpers/prisma";
import { recordProcessorCharge } from "./charge-record";
import { calcFee } from "./fees";
import { POST as payLink } from "../app/api/public/payment-link/[token]/route";
import { POST as lunarpayWebhook } from "../app/api/webhooks/lunarpay/route";

const uniqueViolation = (field = "fortisTransactionId") =>
  new Prisma.PrismaClientKnownRequestError(
    `Unique constraint failed on the fields: (\`${field}\`)`,
    { code: "P2002", clientVersion: "test", meta: { target: [field] } },
  );

let restorePrisma: () => void;
beforeEach(() => {
  restorePrisma = isolatePrisma();
  mock.method(prisma.auditLog, "create", async () => ({}));
});
afterEach(() => { mock.restoreAll(); restorePrisma(); });

const charge = {
  clinicId: "clinic-1",
  customerId: "customer-1",
  paymentMethodId: "pm-1",
  paymentLinkId: "link-1",
  fortisTransactionId: "31efa3732483237895c9a23d",
  amountCents: 155889,
  status: "paid",
  paymentMethodType: "cc",
  description: null,
};

test("records the charge", async () => {
  const create = mock.method(prisma.charge, "create", async () => ({ id: "row-1" }));
  const update = mock.method(prisma.charge, "update", async () => { throw new Error("unexpected"); });
  assert.deepEqual(await recordProcessorCharge(charge), { id: "row-1" });
  assert.deepEqual(create.mock.calls[0].arguments[0], { data: charge });
  assert.equal(update.mock.callCount(), 0);
});

test("recording the same Fortis transaction again updates the one row, without touching settlement", async () => {
  mock.method(prisma.charge, "create", async () => { throw uniqueViolation(); });
  const update = mock.method(prisma.charge, "update", async () => ({ id: "first-row" }));
  assert.deepEqual(await recordProcessorCharge(charge), { id: "first-row" });
  assert.deepEqual(update.mock.calls[0].arguments[0], {
    where: { fortisTransactionId: "31efa3732483237895c9a23d" },
    data: {
      clinicId: "clinic-1",
      customerId: "customer-1",
      paymentMethodId: "pm-1",
      paymentLinkId: "link-1",
      paymentMethodType: "cc",
      description: undefined,
    },
  });
});

test("any other database error still propagates", async () => {
  mock.method(prisma.charge, "create", async () => { throw new Error("connection reset"); });
  const update = mock.method(prisma.charge, "update", async () => ({}));
  await assert.rejects(recordProcessorCharge(charge), /connection reset/);
  assert.equal(update.mock.callCount(), 0);
});

// ── Checkout through the real pay-link handler ─────────────────────────────

const VAULT = "11e95f8ec39de8fbdb0a4f1a";
const NEAR_DAY = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
const masterLink = {
  id: "link-1",
  token: "tok",
  mode: "master",
  status: "open",
  clinicId: "clinic-1",
  customerId: null,
  clinic: { name: "Frisco" },
  amountCents: 0,
  metadataJson: null,
  description: "Master link — payer configures amounts",
};

function mockCheckoutUpToCharge(link: Record<string, unknown> = masterLink) {
  mock.method(prisma.checkoutSession, "findUnique", async () => link);
  // The submission lock: one row per (reusable link, saved card).
  mock.method(prisma.billingAttempt, "create", async () => ({ id: "lock-1" }));
  mock.method(prisma.billingAttempt, "update", async () => ({}));
  mock.method(prisma.billingAttempt, "delete", async () => ({}));
  mock.method(prisma.customer, "findFirst", async () => null);
  mock.method(prisma.customer, "create", async () => ({ id: "customer-1", clinicId: "clinic-1" }));
  mock.method(prisma.paymentMethod, "count", async () => 0);
  mock.method(payments, "vaultedCard", async () => ({
    accountVaultId: VAULT, sourceType: "cc", lastDigits: "2317", expMonth: "12", expYear: "2030", nameHolder: "Pat Doe", contactEmail: null, active: true,
  }));
  mock.method(prisma.paymentMethod, "findUnique", async () => null);
  mock.method(prisma.paymentMethod, "findFirst", async () => null);
  mock.method(prisma.paymentMethod, "updateMany", async () => ({ count: 0 }));
  mock.method(prisma.paymentMethod, "create", async () => ({ id: "pm-1" }));
  mock.method(prisma.paymentMethod, "findUniqueOrThrow", async () => ({ id: "pm-1", sourceType: "cc" }));
  return mock.method(payments, "charge", async () => ({
    data: { id: "31efa3732483237895c9a23d", amount: 155889, status: "paid", paymentMethod: "cc" },
  }));
}

const checkoutWith = (master: Record<string, unknown> | undefined, extra: Record<string, unknown> = {}) =>
  payLink(
    new Request("http://localhost/api/public/payment-link/tok", {
      method: "POST",
      body: JSON.stringify({
        tokenizeId: VAULT,
        paymentMethod: "cc",
        lastFour: "2317",
        email: "pat@example.com",
        firstName: "Pat",
        lastName: "Doe",
        phone: "5555555555",
        ...(master ? { master } : {}),
        ...extra,
      }),
    }),
    { params: Promise.resolve({ token: "tok" }) },
  );
const checkout = () =>
  checkoutWith({ downPaymentCents: 150000, split: false, subscription: true, subscriptionDate: NEAR_DAY });

test("checkout reads the card back from Fortis, charges the down payment, and saves the subscription for RevOS to bill", async () => {
  const charge = mockCheckoutUpToCharge();
  const chargeCreate = mock.method(prisma.charge, "create", async () => ({ id: "row-1" }));
  const subCreate = mock.method(prisma.subscription, "create", async () => ({}));

  const res = await checkout();

  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assert.equal(charge.mock.callCount(), 1);
  const sent = charge.mock.calls[0].arguments[0]!;
  assert.equal(sent.accountVaultId, VAULT);
  assert.equal(sent.amount, calcFee(150000).totalCents);
  assert.equal(sent.kind, "first", "a down payment followed by a subscription is the first of a series (C103)");
  const row = chargeCreate.mock.calls[0].arguments[0]!.data;
  assert.equal(row.fortisTransactionId, "31efa3732483237895c9a23d");
  assert.equal(row.paymentLinkId, "link-1");
  assert.equal(row.lunarpayChargeId, undefined);
  const sub = subCreate.mock.calls[0].arguments[0]!.data;
  assert.equal(sub.processor, "fortis");
  assert.equal(sub.lunarpaySubscriptionId, undefined);
  assert.equal(sub.paymentLinkId, "link-1");
  assert.equal((sub.nextPaymentOn as Date).toISOString().slice(0, 10), NEAR_DAY, "first renewal on the date the payer picked");
});

test("the card details saved come from Fortis, not the browser", async () => {
  mockCheckoutUpToCharge();
  mock.method(prisma.charge, "create", async () => ({ id: "row-1" }));
  mock.method(prisma.subscription, "create", async () => ({}));
  const pmCreate = prisma.paymentMethod.create as unknown as { mock: { calls: { arguments: [{ data: Record<string, unknown> }] }[] } };

  await checkoutWith({ downPaymentCents: 150000, split: false, subscription: false }, { lastFour: "9999", expMonth: "01", expYear: "2020" });

  const saved = pmCreate.mock.calls[0].arguments[0].data;
  assert.equal(saved.fortisAccountVaultId, VAULT);
  assert.equal(saved.lastDigits, "2317");
  assert.equal(saved.expYear, "2030");
});

test("a failure after the card is charged tells the payer not to pay again", async () => {
  mockCheckoutUpToCharge();
  mock.method(prisma.charge, "create", async () => ({ id: "row-1" }));
  mock.method(prisma.subscription, "create", async () => { throw new Error("connection reset"); });
  const audit = mock.method(prisma.auditLog, "create", async () => ({}));

  const res = await checkout();
  const body = await res.json();

  assert.equal(res.ok, false);
  assert.equal(body.charged, true);
  assert.match(body.error, /\$1,558\.89 went through/);
  assert.match(body.error, /don't pay again/);
  const incident = audit.mock.calls
    .map((c) => c.arguments[0]?.data)
    .find((d) => d?.action === "payment_link.incomplete");
  assert.ok(incident, "an admin-visible audit row records the half-finished checkout");
  assert.equal(incident.targetId, "customer-1");
  const meta = JSON.parse(String(incident.metadata));
  assert.equal(meta.stage, "subscription.master");
  assert.equal(meta.fortisTransactionId, "31efa3732483237895c9a23d");
  assert.equal(meta.master.subscriptionDate, NEAR_DAY);
});

test("a decline is still a plain error (nothing was charged) and is recorded as a failed payment", async () => {
  mockCheckoutUpToCharge();
  mock.method(payments, "charge", async () => { throw new PaymentError("Declined: DO NOT HONOR", 402, "declined"); });
  const released = prisma.billingAttempt.delete as unknown as { mock: { callCount(): number } };
  const create = mock.method(prisma.charge, "create", async () => ({}));
  mock.method(prisma.customer, "findUnique", async () => null);
  mock.method(prisma.clinic, "findUnique", async () => null);

  const res = await checkout();
  const body = await res.json();

  assert.equal(res.status, 402);
  assert.equal(body.charged, undefined);
  assert.match(body.error, /DO NOT HONOR/);
  assert.equal(create.mock.calls[0].arguments[0]?.data.status, "failed");
  assert.equal(released.mock.callCount(), 1, "nothing charged: the lock is released");
});

test("the same card submitted twice (double click, retried request) is refused before any charge", async () => {
  const charge = mockCheckoutUpToCharge();
  mock.method(prisma.billingAttempt, "create", async () => { throw uniqueViolation("kind"); });

  const res = await checkout();
  const body = await res.json();

  assert.equal(res.status, 409);
  assert.match(body.error, /already submitted/);
  assert.equal(charge.mock.callCount(), 0);
});

test("a charge Fortis didn't confirm isn't a decline: no failed payment, no 'try again', the lock stays", async () => {
  mockCheckoutUpToCharge();
  mock.method(payments, "charge", async () => { throw new PaymentError("Fortis didn't answer in time.", 504, "unknown", undefined, "ref-1"); });
  const create = mock.method(prisma.charge, "create", async () => ({}));
  const lockUpdate = mock.method(prisma.billingAttempt, "update", async () => ({}));
  const audit = mock.method(prisma.auditLog, "create", async () => ({}));

  const res = await checkout();
  const body = await res.json();

  assert.equal(res.status, 502);
  assert.equal(body.charged, true);
  assert.match(body.error, /don't pay again/);
  assert.equal(create.mock.callCount(), 0, "no failed-payment row or alert");
  assert.equal((lockUpdate.mock.calls[0].arguments[0] as { data: { status: string } }).data.status, "unconfirmed");
  assert.ok(audit.mock.calls.some((c) => c.arguments[0]?.data.action === "payment_link.unconfirmed"));
});

test("a one-time link is taken (open → processing) before charging; a second tab gets 'already being processed'", async () => {
  const charge = mockCheckoutUpToCharge({
    ...masterLink, mode: "payment", amountCents: 12000, customerId: "customer-1",
    metadataJson: JSON.stringify({ invoice: true, expiresAt: "2999-01-01T00:00:00.000Z" }),
  });
  mock.method(prisma.checkoutSession, "updateMany", async () => ({ count: 0 }));
  const res = await checkoutWith(undefined);
  assert.equal(res.status, 409);
  assert.equal(charge.mock.callCount(), 0);
});

test("dates outside today..a year are refused before anything is locked or charged", async () => {
  const charge = mockCheckoutUpToCharge();
  const lock = prisma.billingAttempt.create as unknown as { mock: { callCount(): number } };
  for (const subscriptionDate of ["9", "2001-01-01", "2099-01-01", "2027-02-30"]) {
    const res = await checkoutWith({ downPaymentCents: 150000, split: false, subscription: true, subscriptionDate });
    assert.equal(res.status, 400, subscriptionDate);
  }
  assert.equal(charge.mock.callCount(), 0);
  assert.equal(lock.mock.callCount(), 0);
});

test("a returning patient (same email) keeps one record", async () => {
  mockCheckoutUpToCharge();
  mock.method(prisma.customer, "findFirst", async () => ({ id: "customer-9", clinicId: "clinic-1", implementorId: null, phone: null }));
  const update = mock.method(prisma.customer, "update", async () => ({ id: "customer-9", clinicId: "clinic-1" }));
  const create = mock.method(prisma.customer, "create", async () => { throw new Error("should not create"); });
  mock.method(prisma.charge, "create", async () => ({ id: "row-1" }));
  mock.method(prisma.subscription, "create", async () => ({}));

  const res = await checkout();
  assert.equal(res.status, 200);
  assert.equal(update.mock.calls[0].arguments[0]?.where.id, "customer-9");
  assert.equal(create.mock.callCount(), 0);
});

test("an invoice charges its exact amount (no fee) and closes once paid", async () => {
  const charge = mockCheckoutUpToCharge({
    ...masterLink, mode: "payment", amountCents: 12000, customerId: "customer-1",
    metadataJson: JSON.stringify({ invoice: true, expiresAt: "2999-01-01T00:00:00.000Z" }),
  });
  mock.method(prisma.customer, "findUnique", async () => ({ id: "customer-1", clinicId: "clinic-1", email: "pat@example.com", firstName: "Pat", lastName: "Doe", phone: null }));
  mock.method(prisma.customer, "update", async () => ({ id: "customer-1", clinicId: "clinic-1" }));
  mock.method(prisma.charge, "create", async () => ({ id: "row-1" }));
  mock.method(prisma.checkoutSession, "updateMany", async () => ({ count: 1 }));
  const close = mock.method(prisma.checkoutSession, "update", async () => ({}));

  const res = await checkoutWith(undefined);
  assert.equal(res.status, 200);
  assert.equal(charge.mock.calls[0].arguments[0]?.amount, 12000);
  assert.equal(charge.mock.calls[0].arguments[0]?.kind, "customer_once");
  assert.equal(close.mock.calls[0].arguments[0]?.data.status, "completed");
});

test("an expired one-time link is refused before anything happens", async () => {
  const charge = mockCheckoutUpToCharge({
    ...masterLink, mode: "payment", amountCents: 12000, customerId: "customer-1",
    metadataJson: JSON.stringify({ invoice: true, expiresAt: "2000-01-01T00:00:00.000Z" }),
  });
  const res = await checkoutWith(undefined);
  assert.equal(res.status, 404);
  assert.equal(charge.mock.callCount(), 0);
});

// ── Master link subscription amount: $250 or $350 (Lisa, Dec 2026) ─────────

function mockSubscriptionStart() {
  mock.method(prisma.charge, "create", async () => ({ id: "row-1" }));
  return mock.method(prisma.subscription, "create", async () => ({}));
}

test("a master link subscription bills the amount the payer picked: $350 plus the fee", async () => {
  mockCheckoutUpToCharge();
  const subCreate = mockSubscriptionStart();
  const audit = mock.method(prisma.auditLog, "create", async () => ({}));

  const res = await checkoutWith({
    downPaymentCents: 150000, split: false, subscription: true, subscriptionDate: NEAR_DAY, subscriptionCents: 35000,
  });

  assert.equal(res.status, 200);
  assert.equal(subCreate.mock.calls[0].arguments[0]?.data.amountCents, calcFee(35000).totalCents);
  const done = audit.mock.calls.map((c) => c.arguments[0]?.data).find((d) => d?.action === "master.complete.payment_link");
  assert.equal(JSON.parse(String(done?.metadata)).subscriptionCents, 35000);
});

test("with no choice sent (a page loaded before the $350 option) it stays $250", async () => {
  const charge = mockCheckoutUpToCharge();
  const subCreate = mockSubscriptionStart();

  const res = await checkoutWith({ downPaymentCents: 0, split: false, subscription: true, subscriptionDate: NEAR_DAY });

  assert.equal(res.status, 200);
  assert.equal(subCreate.mock.calls[0].arguments[0]?.data.amountCents, calcFee(25000).totalCents);
  assert.equal(charge.mock.callCount(), 0, "no down payment: nothing charged today");
});

test("any other subscription amount is refused before the card is touched", async () => {
  const charge = mockCheckoutUpToCharge();
  const subCreate = mockSubscriptionStart();

  for (const subscriptionCents of [99900, 100, 35001, "35000"]) {
    const res = await checkoutWith({
      downPaymentCents: 150000, split: false, subscription: true, subscriptionDate: NEAR_DAY, subscriptionCents,
    });
    assert.equal(res.status, 400, String(subscriptionCents));
  }
  assert.equal(charge.mock.callCount(), 0);
  assert.equal(subCreate.mock.callCount(), 0);
});

// ── The mirror race inside the webhook handler ─────────────────────────────

test("webhook settles checkout's row when checkout inserts between its lookup and insert", async () => {
  process.env.LUNARPAY_WEBHOOK_SECRET = "whsec_test";
  const raw = JSON.stringify({
    event: "charge.succeeded",
    timestamp: "2026-09-22T19:16:43.400Z",
    data: { transaction_id: 2063, customer_id: 1251, amount_cents: 155889, payment_method: "cc" },
  });
  const ts = "2026-09-22T19:16:43.400Z";
  const sig = "sha256=" + crypto.createHmac("sha256", "whsec_test").update(`${ts}.${raw}`).digest("hex");

  mock.method(prisma.customer, "findFirst", async () => ({ id: "customer-1", clinicId: "clinic-1" }));
  const checkoutRow = { id: "row-1", status: "paid", description: "Master link — payer configures amounts", paymentMethodType: "cc" };
  let lookups = 0;
  mock.method(prisma.charge, "findUnique", async () => (lookups++ === 0 ? null : checkoutRow));
  mock.method(prisma.charge, "create", async () => { throw uniqueViolation("lunarpayChargeId"); });
  const update = mock.method(prisma.charge, "update", async () => ({}));
  const audit = mock.method(prisma.auditLog, "create", async () => ({}));

  const res = await lunarpayWebhook(
    new Request("http://localhost/api/webhooks/lunarpay", {
      method: "POST",
      headers: { "x-lunarpay-signature": sig, "x-lunarpay-timestamp": ts },
      body: raw,
    }),
  );

  assert.equal(res.status, 200);
  assert.deepEqual(update.mock.calls[0].arguments[0]?.where, { id: "row-1" });
  assert.equal(update.mock.calls[0].arguments[0]?.data.description, "Master link — payer configures amounts");
  const settled = audit.mock.calls
    .map((c) => c.arguments[0]?.data)
    .find((d) => d?.action === "charge.succeeded.webhook");
  assert.ok(settled, "the webhook completed instead of dying on the unique constraint");
  assert.equal(JSON.parse(String(settled.metadata)).newlySettled, false);
});
