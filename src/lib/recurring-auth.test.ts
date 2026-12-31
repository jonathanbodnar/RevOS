import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { prisma } from "./prisma";
import { payments, PaymentError } from "./payments";
import { isolatePrisma } from "./test-helpers/prisma";
import { calcFee } from "./fees";
import {
  hasLaterCharges,
  longDay,
  masterLaterCharges,
  money,
  planKind,
  RECURRING_AUTH_VERSION,
  recurringAuthDigest,
  recurringAuthText,
  STATEMENT_NAME,
  type LaterCharges,
  type MasterChoice,
} from "./recurring-auth";
import { billingAuthorizations, checkRecurringAuth, linkLaterCharges } from "./recurring-auth-server";
import { POST as payLink } from "../app/api/public/payment-link/[token]/route";
import { POST as saveCard } from "../app/api/public/save-card/[token]/route";

let restorePrisma: () => void;
let audits: Record<string, unknown>[];
beforeEach(() => {
  restorePrisma = isolatePrisma();
  audits = [];
  mock.method(prisma.auditLog, "create", async (args: { data: Record<string, unknown> }) => {
    audits.push(args.data);
    return {};
  });
});
afterEach(() => {
  mock.restoreAll();
  restorePrisma();
});

const day = (offsetDays: number) => new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);
const today = () => new Date().toISOString().slice(0, 10);
const auditsFor = (action: string) => audits.filter((a) => a.action === action);
const meta = (row: Record<string, unknown> | undefined) => JSON.parse(String(row?.metadata ?? "{}"));

// ── The wording ─────────────────────────────────────────────────────────────

test("a subscription's wording names who charges, the amount with the fee, how often, from when, the statement and how to cancel", () => {
  const terms: LaterCharges = { payments: [], subscriptions: [{ amountCents: calcFee(25000).totalCents, frequency: "monthly", firstChargeOn: "2027-01-30" }] };
  const text = recurringAuthText(terms, { clinicName: " Frisco Body Contouring " });
  assert.equal(
    text,
    "I authorize Premier Wellness, the billing partner for Frisco Body Contouring, to charge this card later, as follows: " +
      "$260.14 every month starting January 30, 2027 until I cancel. " +
      "Each amount includes the 3.9% + $0.39 processing fee. " +
      `Charges appear on my card statement as ${STATEMENT_NAME}. ` +
      "I can cancel the recurring payments at any time by contacting Premier Wellness at (214) 905-5080 or support@premierwellnesspartner.com, " +
      "or through my clinic; cancelling stops payments that haven't been charged yet.",
  );
  assert.equal(planKind(terms), "subscription");
});

test("an installment plan's wording gives the number of payments, each amount and date, and the last date", () => {
  const terms: LaterCharges = {
    payments: [
      { amountCents: 52039, date: "2027-03-05" },
      { amountCents: 52039, date: "2027-02-05" },
    ],
    subscriptions: [],
  };
  const text = recurringAuthText(terms, {});
  assert.match(text, /^I authorize Premier Wellness to charge this card later, as follows: 2 scheduled payments, the last on March 5, 2027: \$520\.39 on February 5, 2027 and \$520\.39 on March 5, 2027\./);
  assert.match(text, /To change or stop a scheduled payment, I'll contact Premier Wellness at \(214\) 905-5080 or support@premierwellnesspartner\.com, or my clinic, before its date\.$/);
  assert.doesNotMatch(text, /until I cancel/);
  assert.equal(planKind(terms), "installments");
  assert.equal(planKind({ payments: [terms.payments[0]], subscriptions: [] }), "scheduled");
});

test("a new card for the current plan says so, with the next due date", () => {
  const text = recurringAuthText(
    { payments: [], subscriptions: [{ amountCents: 26014, frequency: "monthly", firstChargeOn: "2027-01-09" }] },
    { clinicName: "Youthful Magnolia", context: "card_update" },
  );
  assert.match(text, /to charge this card for my current plan: \$260\.14 every month, next due January 9, 2027, until I cancel\./);
});

test("formatting is fixed (same in every browser): long dates and money with thousands", () => {
  assert.equal(longDay("2027-12-01"), "December 1, 2027");
  assert.equal(money(155889), "$1,558.89");
  assert.equal(money(5), "$0.05");
});

test("the digest is the SHA-256 of the exact text", async () => {
  const text = recurringAuthText({ payments: [{ amountCents: 1000, date: "2027-01-01" }], subscriptions: [] });
  assert.equal(await recurringAuthDigest(text), crypto.createHash("sha256").update(text, "utf8").digest("hex"));
  assert.deepEqual(await checkRecurringAuth(undefined, text), { ok: false, reason: "missing" });
  assert.deepEqual(await checkRecurringAuth({ version: "2020-01-01", digest: await recurringAuthDigest(text) }, text), { ok: false, reason: "version" });
  assert.deepEqual(await checkRecurringAuth({ version: RECURRING_AUTH_VERSION, digest: await recurringAuthDigest(`${text} `) }, text), { ok: false, reason: "mismatch" });
  assert.equal((await checkRecurringAuth({ version: RECURRING_AUTH_VERSION, digest: await recurringAuthDigest(text) }, text)).ok, true);
});

// ── What each kind of link leaves to charge later ───────────────────────────

test("master link: a deferred down payment, the split's second half and the subscription; care credit and today's payment aren't later", () => {
  const t = today();
  const terms = masterLaterCharges(
    { downPaymentCents: 100000, split: true, firstPaymentCents: 40000, firstPaymentDate: day(2), secondPaymentDate: day(20), subscription: true, subscriptionDate: day(30), subscriptionCents: 35000 },
    t,
  );
  assert.deepEqual(terms.payments, [
    { amountCents: calcFee(40000).totalCents, date: day(2) },
    { amountCents: calcFee(60000).totalCents, date: day(20) },
  ]);
  assert.deepEqual(terms.subscriptions, [{ amountCents: calcFee(35000).totalCents, frequency: "monthly", firstChargeOn: day(30) }]);

  const careCredit = masterLaterCharges({ downPaymentCents: 100000, split: true, secondPaymentDate: day(20), secondIsCareCredit: true, subscription: false }, t);
  assert.equal(hasLaterCharges(careCredit), false, "first half charged today, second half is care credit: nothing later");
  assert.equal(masterLaterCharges({ downPaymentCents: 0, split: false, subscription: true }, t).subscriptions[0].firstChargeOn, day(30), "no date: 30 days out");
});

test("pay links: installments by frequency, a later-starting combined plan, a trial, a later first charge; one-time links have none", () => {
  const now = new Date("2027-01-31T15:00:00Z");
  const inst = linkLaterCharges("installments", { installments: true, scheduleType: "frequency", frequency: "monthly", count: 3, remainingCount: 2, perPaymentCents: [50000, 50000, 50000] }, 0, now);
  assert.deepEqual(inst.payments.map((p) => p.date), ["2027-02-28", "2027-03-28"], "month ends clamp like the billing run");
  assert.equal(inst.payments[0].amountCents, calcFee(50000).totalCents);

  const combined = linkLaterCharges("combined", { frequency: "monthly", subscriptionAmountCents: 25000, startAfterDays: 30 }, 175000, now);
  assert.deepEqual(combined.subscriptions, [{ amountCents: 26014, frequency: "monthly", firstChargeOn: "2027-03-02" }]);

  const trial = linkLaterCharges("subscription", { frequency: "monthly", trial: true, subscriptionAmountCents: 25000 }, 0, now);
  assert.deepEqual(trial.subscriptions, [{ amountCents: 26014, frequency: "monthly", firstChargeOn: "2027-02-28" }]);

  const later = linkLaterCharges("subscription", { frequency: "monthly", firstChargeOn: "2027-02-10" }, 25000, now);
  assert.equal(later.subscriptions[0].firstChargeOn, "2027-02-10");

  assert.equal(hasLaterCharges(linkLaterCharges("payment", {}, 12000, now)), false);
});

// ── The pay route ───────────────────────────────────────────────────────────

const VAULT = "11e95f8ec39de8fbdb0a4f1a";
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
  description: "Master link",
};

function mockCheckout(link: Record<string, unknown> = masterLink) {
  mock.method(prisma.checkoutSession, "findUnique", async () => link);
  const lock = mock.method(prisma.billingAttempt, "create", async () => ({ id: "lock-1" }));
  mock.method(prisma.billingAttempt, "update", async () => ({}));
  mock.method(prisma.billingAttempt, "delete", async () => ({}));
  mock.method(prisma.customer, "findFirst", async () => null);
  mock.method(prisma.customer, "findUnique", async () => null);
  mock.method(prisma.customer, "create", async () => ({ id: "customer-1", clinicId: "clinic-1" }));
  mock.method(prisma.clinic, "findUnique", async () => null);
  mock.method(prisma.paymentMethod, "count", async () => 0);
  mock.method(payments, "vaultedCard", async () => ({
    accountVaultId: VAULT, sourceType: "cc", lastDigits: "2317", expMonth: "12", expYear: "2030", nameHolder: "Pat Doe", contactEmail: null, active: true,
  }));
  mock.method(prisma.paymentMethod, "findUnique", async () => null);
  mock.method(prisma.paymentMethod, "findFirst", async () => null);
  mock.method(prisma.paymentMethod, "updateMany", async () => ({ count: 0 }));
  mock.method(prisma.paymentMethod, "create", async () => ({ id: "pm-1" }));
  mock.method(prisma.paymentMethod, "findUniqueOrThrow", async () => ({ id: "pm-1", sourceType: "cc" }));
  mock.method(prisma.charge, "create", async () => ({ id: "row-1" }));
  const charge = mock.method(payments, "charge", async () => ({
    data: { id: "31efa3732483237895c9a23d", amount: 155889, status: "paid", paymentMethod: "cc" },
  }));
  const sub = mock.method(prisma.subscription, "create", async () => ({ id: "sub-1" }));
  const plan = mock.method(prisma.paymentSchedule, "create", async () => ({ id: "plan-1" }));
  return { charge, lock, sub, plan };
}

const submit = (body: Record<string, unknown>) =>
  payLink(
    new Request("http://localhost/api/public/payment-link/tok", {
      method: "POST",
      headers: { "x-forwarded-for": "203.0.113.9", "user-agent": "TestBrowser/1.0" },
      body: JSON.stringify({ tokenizeId: VAULT, paymentMethod: "cc", email: "pat@example.com", firstName: "Pat", lastName: "Doe", phone: "5555555555", ...body }),
    }),
    { params: Promise.resolve({ token: "tok" }) },
  );

const SUB_PLAN: MasterChoice = { downPaymentCents: 150000, split: false, subscription: true, subscriptionDate: day(30) };
const claimFor = async (m: MasterChoice, clinicName = "Frisco") => ({
  version: RECURRING_AUTH_VERSION,
  digest: await recurringAuthDigest(recurringAuthText(masterLaterCharges(m, today()), { clinicName })),
});

test("a checkout that charges later without the box is refused before anything is locked, saved or charged", async () => {
  const { charge, lock, sub } = mockCheckout();
  const res = await submit({ master: SUB_PLAN });
  const body = await res.json();
  assert.equal(res.status, 400);
  assert.equal(body.code, "recurring_auth");
  assert.equal(body.reason, "missing");
  assert.equal(lock.mock.callCount(), 0);
  assert.equal(charge.mock.callCount(), 0);
  assert.equal(sub.mock.callCount(), 0);
  const refused = auditsFor("pay.recurring_authorization.refused");
  assert.equal(refused.length, 1);
  assert.equal(refused[0].targetId, "link-1");
  assert.deepEqual({ ...meta(refused[0]), version: undefined }, { page: "pay", mode: "master", reason: "missing", versionSent: null, version: undefined, plan: "subscription" });
  assert.equal(auditsFor("pay.recurring_authorization").length, 0);
});

test("a box for other terms (a different amount than the one submitted) is refused", async () => {
  const { charge } = mockCheckout();
  const res = await submit({ master: { ...SUB_PLAN, subscriptionCents: 35000 }, recurringAuth: await claimFor(SUB_PLAN) });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).reason, "mismatch");
  assert.equal(charge.mock.callCount(), 0);
});

test("with the box, the checkout goes through and the authorization is kept word for word", async () => {
  const { charge, sub } = mockCheckout();
  const res = await submit({ master: SUB_PLAN, recurringAuth: await claimFor(SUB_PLAN) });
  assert.equal(res.status, 200);
  assert.equal(charge.mock.callCount(), 1);
  assert.equal((sub.mock.calls[0].arguments[0] as { data: { amountCents: number } }).data.amountCents, calcFee(25000).totalCents);
  const rows = auditsFor("pay.recurring_authorization");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].targetType, "Customer");
  assert.equal(rows[0].targetId, "customer-1");
  const m = meta(rows[0]);
  const text = recurringAuthText(masterLaterCharges(SUB_PLAN, today()), { clinicName: "Frisco" });
  assert.equal(m.text, text);
  assert.equal(m.digest, await recurringAuthDigest(text));
  assert.equal(m.version, RECURRING_AUTH_VERSION);
  assert.equal(m.checkoutSessionId, "link-1");
  assert.equal(m.amountCents, 26014);
  assert.equal(m.frequency, "monthly");
  assert.equal(m.firstChargeOn, day(30));
  assert.equal(m.installmentCount, null);
  assert.deepEqual(m.subscriptionIds, ["sub-1"]);
  assert.equal(m.userAgent, "TestBrowser/1.0");
  assert.ok("ip" in m);
});

test("an installment plan's box covers each later payment; the plan saved is the one agreed to", async () => {
  const { plan } = mockCheckout();
  const master: MasterChoice = { downPaymentCents: 100000, split: true, secondPaymentDate: day(14), subscription: false };
  const res = await submit({ master, recurringAuth: await claimFor(master) });
  assert.equal(res.status, 200);
  const saved = (plan.mock.calls[0].arguments[0] as { data: { paymentsJson: string } }).data;
  const items = JSON.parse(saved.paymentsJson) as { amount: number; date: string }[];
  assert.deepEqual(items.map((i) => [i.amount, i.date]), [[calcFee(50000).totalCents, day(14)]]);
  const m = meta(auditsFor("pay.recurring_authorization")[0]);
  assert.equal(m.installmentCount, 1);
  assert.deepEqual(m.scheduleIds, ["plan-1"]);
});

test("a declined card leaves no authorization on file", async () => {
  mockCheckout();
  mock.method(payments, "charge", async () => { throw new PaymentError("Declined: DO NOT HONOR", 402, "declined"); });
  const res = await submit({ master: SUB_PLAN, recurringAuth: await claimFor(SUB_PLAN) });
  assert.equal(res.status, 402);
  assert.equal(auditsFor("pay.recurring_authorization").length, 0);
});

test("a one-time payment needs no box", async () => {
  const { charge } = mockCheckout();
  const res = await submit({ master: { downPaymentCents: 150000, split: false, subscription: false } });
  assert.equal(res.status, 200);
  assert.equal(charge.mock.callCount(), 1);
  assert.equal(auditsFor("pay.recurring_authorization").length, 0);
  assert.equal(auditsFor("pay.recurring_authorization.refused").length, 0);
});

test("a fixed subscription link checks the wording the page built (global link: the clinic it was opened for)", async () => {
  const link = { ...masterLink, mode: "subscription", clinicId: null, clinic: null, amountCents: 25000, metadataJson: JSON.stringify({ frequency: "monthly" }) };
  mockCheckout(link);
  mock.method(prisma.clinic, "findUnique", async () => ({ name: "Starwood" }));
  const text = recurringAuthText(linkLaterCharges("subscription", { frequency: "monthly" }, 25000, new Date()), { clinicName: "Starwood" });
  const wrongClinic = await submit({ clinicId: "clinic-2", recurringAuth: { version: RECURRING_AUTH_VERSION, digest: await recurringAuthDigest(text.replace("Starwood", "Frisco")) } });
  assert.equal(wrongClinic.status, 400);
  const res = await submit({ clinicId: "clinic-2", recurringAuth: { version: RECURRING_AUTH_VERSION, digest: await recurringAuthDigest(text) } });
  assert.equal(res.status, 200);
});

// ── The save-card route ─────────────────────────────────────────────────────

function mockSaveCard(subs: Record<string, unknown>[]) {
  mock.method(prisma.checkoutSession, "findUnique", async () => ({
    id: "sc-1", mode: "save_card", status: "open", clinicId: "clinic-1", clinic: { name: "Youthful Magnolia" }, metadataJson: null,
    customer: { id: "customer-1", phone: null },
  }));
  mock.method(prisma.subscription, "findMany", async () => subs);
  mock.method(prisma.paymentSchedule, "findMany", async () => []);
  mock.method(prisma.flowEnrollment, "updateMany", async () => ({ count: 0 }));
  mock.method(payments, "vaultedCard", async () => ({
    accountVaultId: VAULT, sourceType: "cc", lastDigits: "4426", expMonth: "10", expYear: "2029", nameHolder: "Pat Doe", contactEmail: null, active: true,
  }));
  mock.method(prisma.paymentMethod, "findUnique", async () => null);
  mock.method(prisma.paymentMethod, "findFirst", async () => null);
  mock.method(prisma.paymentMethod, "updateMany", async () => ({ count: 0 }));
  const created = mock.method(prisma.paymentMethod, "create", async () => ({ id: "pm-1" }));
  mock.method(prisma.checkoutSession, "update", async () => ({}));
  return created;
}
const saveWith = (body: Record<string, unknown>) =>
  saveCard(
    new Request("http://localhost/api/public/save-card/tok", { method: "POST", body: JSON.stringify({ tokenizeId: VAULT, paymentMethod: "cc", ...body }) }),
    { params: Promise.resolve({ token: "tok" }) },
  );
const SUB = { id: "sub-1", amountCents: 26014, frequency: "monthly", nextPaymentOn: new Date("2027-01-09T00:00:00Z"), paymentMethodId: "pm-1", consecutiveFailures: 0 };

test("a new card for a current plan needs the box; with it, the card is saved and the authorization kept", async () => {
  const created = mockSaveCard([SUB]);
  const refused = await saveWith({});
  assert.equal(refused.status, 400);
  assert.equal((await refused.json()).code, "recurring_auth");
  assert.equal(created.mock.callCount(), 0, "refused before the card is saved");

  const text = recurringAuthText(
    { payments: [], subscriptions: [{ amountCents: 26014, frequency: "monthly", firstChargeOn: "2027-01-09" }] },
    { clinicName: "Youthful Magnolia", context: "card_update" },
  );
  const res = await saveWith({ recurringAuth: { version: RECURRING_AUTH_VERSION, digest: await recurringAuthDigest(text) } });
  assert.equal(res.status, 200);
  const m = meta(auditsFor("pay.recurring_authorization")[0]);
  assert.equal(m.context, "card_update");
  assert.equal(m.text, text);
  assert.deepEqual(m.subscriptionIds, ["sub-1"]);
});

test("a patient with no plan saves a card without the box", async () => {
  mockSaveCard([]);
  const res = await saveWith({});
  assert.equal(res.status, 200);
  assert.equal(auditsFor("pay.recurring_authorization").length, 0);
});

// ── Reading them back ───────────────────────────────────────────────────────

test("billingAuthorizations reads a patient's records, newest first, skipping broken rows", async () => {
  const find = mock.method(prisma.auditLog, "findMany", async () => [
    { id: "a2", createdAt: new Date("2027-01-02T00:00:00Z"), metadata: JSON.stringify({ version: "2026-12-31", text: "I authorize…", digest: "d", context: "card_update", subscriptionIds: ["s1"], scheduleIds: [], plan: "subscription" }) },
    { id: "bad", createdAt: new Date("2027-01-01T12:00:00Z"), metadata: "{not json" },
    { id: "a1", createdAt: new Date("2027-01-01T00:00:00Z"), metadata: JSON.stringify({ version: "2026-12-31", text: "I authorize…", checkoutSessionId: "link-1", scheduleIds: ["p1"] }) },
  ]);
  const list = await billingAuthorizations("customer-1");
  assert.deepEqual(list.map((a) => [a.id, a.context, a.subscriptionIds, a.scheduleIds]), [
    ["a2", "card_update", ["s1"], []],
    ["a1", "checkout", [], ["p1"]],
  ]);
  const where = (find.mock.calls[0].arguments[0] as { where: Record<string, unknown> }).where;
  assert.deepEqual(where, { action: "pay.recurring_authorization", targetType: "Customer", targetId: "customer-1" });
});
