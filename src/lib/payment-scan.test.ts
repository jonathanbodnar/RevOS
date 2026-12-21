import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "./prisma";
import { isolatePrisma } from "./test-helpers/prisma";
import { fortis, type FortisTransaction } from "./fortis";
import { scanUnmatchedPayments } from "./payment-scan";
import { FixError, linkCharge, recordRefund, recordSale, removeDuplicate } from "./payment-fix";

// The unmatched-payments scan and its fixes, against an in-memory database
// and Fortis. Made-up ids and amounts only.

type Row = Record<string, unknown>;
let charges: Row[];
let plans: Row[];
let notes: Row[];
let audits: Row[];
let txns: FortisTransaction[];
let cards: Row[];
let restorePrisma: () => void;

/** The parts of Prisma's `where` the scan uses: equality, in, not, gt, gte/lte, contains. */
function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([k, cond]) => {
    const v = row[k];
    if (cond === null || typeof cond !== "object" || cond instanceof Date) return v === cond;
    const c = cond as Row;
    if ("in" in c && !(c.in as unknown[]).includes(v)) return false;
    if ("not" in c && (c.not === null ? v == null : v === c.not)) return false;
    if ("gt" in c && !((v as number) > (c.gt as number))) return false;
    if ("gte" in c && (v as Date) < (c.gte as Date)) return false;
    if ("lte" in c && (v as Date) > (c.lte as Date)) return false;
    if ("contains" in c && !String(v ?? "").includes(String(c.contains))) return false;
    return true;
  });
}
const withCard = (c: Row) => ({ ...c, paymentMethod: c.lastDigits ? { lastDigits: c.lastDigits } : null });

const ts = (iso: string) => Math.floor(Date.parse(iso) / 1000);
const sale = (id: string, amount: number, iso: string, token: string, last4 = "4242"): FortisTransaction => ({
  id, status_code: 101, reason_code_id: 1000, transaction_amount: amount, created_ts: ts(iso), token_id: token, last_four: last4,
});
const refund = (id: string, amount: number, iso: string, token: string, last4 = "4242"): FortisTransaction => ({
  ...sale(id, amount, iso, token, last4), status_code: 111,
});
const charge = (over: Row): Row => ({
  id: "c-x", customerId: "p-1", clinicId: null, amountCents: 26014, refundedCents: 0, status: "paid",
  createdAt: new Date("2026-09-10T02:00:00Z"), fortisTransactionId: null, lunarpayChargeId: null, lastDigits: null, ...over,
});

beforeEach(() => {
  restorePrisma = isolatePrisma();
  charges = [];
  plans = [];
  notes = [];
  audits = [];
  txns = [];
  cards = [];
  mock.method(prisma.charge, "findMany", async ({ where }: { where?: Row }) => charges.filter((c) => matches(c, where)).map(withCard));
  mock.method(prisma.charge, "findUnique", async ({ where }: { where: Row }) => charges.find((c) => matches(c, where)) ?? null);
  mock.method(prisma.charge, "update", async ({ where, data }: { where: Row; data: Row }) => {
    const c = charges.find((x) => x.id === where.id)!;
    Object.assign(c, data);
    return c;
  });
  mock.method(prisma.charge, "updateMany", async ({ where, data }: { where: Row; data: Row }) => {
    const hit = charges.filter((c) => matches(c, where));
    hit.forEach((c) => Object.assign(c, data));
    return { count: hit.length };
  });
  mock.method(prisma.charge, "deleteMany", async ({ where }: { where: Row }) => {
    const before = charges.length;
    charges = charges.filter((c) => !matches(c, where));
    return { count: before - charges.length };
  });
  mock.method(prisma.charge, "create", async ({ data }: { data: Row }) => {
    const c = { id: `c-new-${charges.length}`, refundedCents: 0, ...data };
    charges.push(c);
    return c;
  });
  mock.method(prisma.paymentSchedule, "findFirst", async ({ where }: { where: Row }) => plans.find((p) => matches(p, where)) ?? null);
  mock.method(prisma.fortisTxnNote, "findMany", async (a?: { where?: Row }) => notes.filter((n) => matches(n, a?.where)));
  mock.method(prisma.fortisTxnNote, "findUnique", async ({ where }: { where: Row }) => notes.find((n) => matches(n, where)) ?? null);
  mock.method(prisma.paymentMethod, "findUnique", async ({ where }: { where: Row }) => cards.find((c) => matches(c, where)) ?? null);
  mock.method(prisma.paymentMethod, "findMany", async ({ where }: { where: Row }) => cards.filter((c) => matches(c, where)));
  mock.method(prisma.customer, "findUnique", async ({ where }: { where: Row }) => ({ id: where.id, clinicId: "clinic-1" }));
  mock.method(prisma.noShowFee, "count", async () => 0);
  // Interactive transactions run against the same in-memory rows; a throw inside rolls nothing back here, so tests check order instead.
  mock.method(prisma, "$transaction", async (fn: ((tx: typeof prisma) => Promise<unknown>) | Promise<unknown>[]) =>
    typeof fn === "function" ? fn(prisma) : Promise.all(fn),
  );
  mock.method(prisma.auditLog, "findMany", async ({ where }: { where: Row }) => audits.filter((a) => matches(a, where)));
  mock.method(prisma.auditLog, "findFirst", async ({ where }: { where: Row }) => audits.find((a) => matches(a, where)) ?? null);
  mock.method(prisma.auditLog, "create", async ({ data }: { data: Row }) => (audits.push(data), data));
  mock.method(prisma.payoutLine, "count", async () => 0);
  mock.method(prisma.payrollLine, "count", async () => 0);
  mock.method(prisma.billingAttempt, "count", async () => 0);
  mock.method(fortis, "listTransactions", async ({ fromTs, toTs }: { fromTs: number; toTs: number }) => ({
    list: txns.filter((t) => (t.created_ts ?? 0) >= fromTs && (t.created_ts ?? 0) <= toTs),
    more: false,
  }));
  mock.method(fortis, "listByToken", async (token: string) => txns.filter((t) => t.token_id === token));
  mock.method(fortis, "getTransaction", async (id: string) => txns.find((t) => t.id === id)!);
});
afterEach(() => {
  mock.restoreAll();
  restorePrisma();
});

const scan = () => scanUnmatchedPayments({ from: new Date("2026-09-01T00:00:00Z"), to: new Date("2026-09-30T23:59:59Z") });
const T = (n: number) => `31f1000000000000000000${String(n).padStart(2, "0")}`;

test("a refund matches its charge by the card token, even with no card saved on the charge", async () => {
  txns = [sale(T(1), 155889, "2026-09-22T19:16:00Z", "tok-a"), refund(T(2), 155889, "2026-09-22T19:22:00Z", "tok-a")];
  charges = [charge({ id: "c-1", amountCents: 155889, refundedCents: 155889, status: "refunded", fortisTransactionId: T(1), createdAt: new Date("2026-09-22T19:16:00Z") })];
  const r = await scan();
  assert.equal(r.matchedById, 1);
  assert.deepEqual(r.refundsNotInRevos, []);
});

test("a charge's recorded refunds cover only that much: a second refund on it is listed to record", async () => {
  txns = [
    sale(T(1), 50000, "2026-09-05T10:00:00Z", "tok-a"),
    refund(T(2), 20000, "2026-09-06T10:00:00Z", "tok-a"),
    refund(T(3), 20000, "2026-09-07T10:00:00Z", "tok-a"),
  ];
  charges = [charge({ id: "c-1", amountCents: 50000, refundedCents: 20000, fortisTransactionId: T(1), createdAt: new Date("2026-09-05T10:00:00Z") })];
  const r = await scan();
  assert.equal(r.refundsNotInRevos.length, 1);
  assert.equal(r.refundsNotInRevos[0].fix, "record_refund");
  assert.equal(r.refundsNotInRevos[0].chargeId, "c-1");
});

test("a sale marked as not a patient payment is explained, and so is its refund", async () => {
  txns = [sale(T(1), 26014, "2026-09-24T02:00:00Z", "tok-co", "9492"), refund(T(2), 26014, "2026-09-28T04:32:00Z", "tok-co", "9492")];
  notes = [{ fortisTransactionId: T(1), reason: "company card test" }];
  const r = await scan();
  assert.deepEqual(r.inFortisNotRevos, []);
  assert.deepEqual(r.refundsNotInRevos, []);
  assert.deepEqual(r.explained.map((e) => e.kind), ["sale", "refund"]);
});

test("a sale nothing records is listed to record or explain", async () => {
  txns = [sale(T(1), 26014, "2026-09-24T02:00:00Z", "tok-x")];
  const r = await scan();
  assert.equal(r.inFortisNotRevos.length, 1);
  assert.equal(r.inFortisNotRevos[0].fix, "record_or_explain");
});

test("a LunarPay-days row with no Fortis id is linked to the one sale that matches it", async () => {
  txns = [sale(T(1), 26014, "2026-09-16T02:00:00Z", "tok-a", "6342")];
  charges = [charge({ id: "c-1", lunarpayChargeId: "recon:sub:167:2026-09-16", createdAt: new Date("2026-09-16T02:00:10Z"), lastDigits: "6342" })];
  const r = await scan();
  assert.deepEqual(r.linkable.map((l) => [l.chargeId, l.ref]), [["c-1", T(1)]]);
  assert.deepEqual(r.inRevosNotFortis, []);
});

test("a renewal placeholder 2 days from a real charge is a duplicate; one a month away is not", async () => {
  txns = [sale(T(1), 26014, "2026-09-01T02:00:00Z", "tok-a")];
  charges = [
    charge({ id: "c-real", fortisTransactionId: T(1), createdAt: new Date("2026-09-01T02:00:00Z") }),
    charge({ id: "c-dup", lunarpayChargeId: "recon:sub:224:2026-09-02", createdAt: new Date("2026-09-02T02:00:00Z") }),
    charge({ id: "c-far", lunarpayChargeId: "recon:sub:224:2026-09-29", createdAt: new Date("2026-09-29T02:00:00Z") }),
  ];
  const r = await scan();
  assert.deepEqual(r.duplicatePlaceholders.map((d) => [d.chargeId, d.ref]), [["c-dup", "c-real"]]);
  assert.deepEqual(r.inRevosNotFortis.map((d) => d.chargeId), ["c-far"]);
});

test("an installment placeholder is a duplicate only when the plan names another charge for that item", async () => {
  txns = [sale(T(1), 155889, "2026-09-29T14:46:00Z", "tok-a")];
  charges = [
    charge({ id: "c-real", amountCents: 155889, fortisTransactionId: T(1), createdAt: new Date("2026-09-29T14:46:00Z") }),
    charge({ id: "c-dup", amountCents: 155889, lunarpayChargeId: "recon:schedule:13:16", createdAt: new Date("2026-09-16T12:00:00Z") }),
    charge({ id: "c-other", amountCents: 155889, lunarpayChargeId: "recon:schedule:13:17", createdAt: new Date("2026-09-17T12:00:00Z") }),
  ];
  plans = [{ customerId: "p-1", lunarpayScheduleId: 13, paymentsJson: JSON.stringify([{ id: 16, status: "paid", fortisTransactionId: T(1) }, { id: 17, status: "pending" }]) }];
  const r = await scan();
  assert.deepEqual(r.duplicatePlaceholders.map((d) => d.chargeId), ["c-dup"]);
  assert.deepEqual(r.inRevosNotFortis.map((d) => d.chargeId), ["c-other"]);
});

test("one real charge stands behind only one placeholder", async () => {
  txns = [sale(T(1), 26014, "2026-09-10T02:00:00Z", "tok-a")];
  charges = [
    charge({ id: "c-real", fortisTransactionId: T(1), createdAt: new Date("2026-09-10T02:00:00Z") }),
    charge({ id: "c-dup1", lunarpayChargeId: "recon:sub:1:2026-09-11", createdAt: new Date("2026-09-11T02:00:00Z") }),
    charge({ id: "c-dup2", lunarpayChargeId: "recon:sub:1:2026-09-12", createdAt: new Date("2026-09-12T02:00:00Z") }),
  ];
  const r = await scan();
  assert.equal(r.duplicatePlaceholders.length, 1);
  assert.equal(r.inRevosNotFortis.length, 1);
});

const actor = { id: "admin-1", role: "SUPER_ADMIN" };

test("removing a duplicate deletes it and keeps every field in the audit row", async () => {
  txns = [sale(T(1), 26014, "2026-09-01T02:00:00Z", "tok-a")];
  charges = [
    charge({ id: "c-real", fortisTransactionId: T(1), createdAt: new Date("2026-09-01T02:00:00Z") }),
    charge({ id: "c-dup", lunarpayChargeId: "recon:sub:224:2026-09-02", createdAt: new Date("2026-09-02T02:00:00Z"), followUpAt: null }),
  ];
  await removeDuplicate({ chargeId: "c-dup" }, actor);
  assert.deepEqual(charges.map((c) => c.id), ["c-real"]);
  const a = audits.find((x) => x.action === "fortis_scan.remove_duplicate")!;
  assert.equal(JSON.parse(String(a.metadata)).removed.lunarpayChargeId, "recon:sub:224:2026-09-02");
});

test("removing refuses a placeholder that is the only record of a payment, or is on a payout", async () => {
  txns = [sale(T(1), 26014, "2026-09-10T03:00:00Z", "tok-a")];
  charges = [charge({ id: "c-dup", lunarpayChargeId: "recon:sub:224:2026-09-02" })];
  await assert.rejects(removeDuplicate({ chargeId: "c-dup" }, actor), FixError);
  charges.push(charge({ id: "c-real", fortisTransactionId: T(1), createdAt: new Date("2026-09-10T03:00:00Z") }));
  mock.method(prisma.payoutLine, "count", async () => 1);
  await assert.rejects(removeDuplicate({ chargeId: "c-dup" }, actor), /payout/);
  assert.equal(charges.length, 2);
});

test("linking refuses a sale of a different amount", async () => {
  txns = [sale(T(1), 26015, "2026-09-16T02:00:00Z", "tok-a")];
  charges = [charge({ id: "c-1", lunarpayChargeId: "recon:sub:1:2026-09-16", createdAt: new Date("2026-09-16T02:00:00Z"), paymentMethod: null })];
  await assert.rejects(linkCharge({ chargeId: "c-1", fortisTransactionId: T(1) }, actor), /26015/);
  assert.equal(charges[0].fortisTransactionId, null);
});

test("recording a refund adds it to the sale's charge once", async () => {
  txns = [sale(T(1), 50000, "2026-09-05T10:00:00Z", "tok-a"), refund(T(2), 50000, "2026-09-06T10:00:00Z", "tok-a")];
  charges = [charge({ id: "c-1", amountCents: 50000, fortisTransactionId: T(1) })];
  await recordRefund({ fortisTransactionId: T(2) }, actor);
  assert.equal(charges[0].refundedCents, 50000);
  assert.equal(charges[0].status, "refunded");
  await assert.rejects(recordRefund({ fortisTransactionId: T(2) }, actor), /already recorded/);
});

test("a link needs the patient's own card, and a pairing that could go two ways isn't linkable", async () => {
  txns = [sale(T(1), 26014, "2026-09-16T02:00:00Z", "tok-b", "1111"), sale(T(2), 19900, "2026-09-16T03:00:00Z", "tok-c", "2222")];
  cards = [{ fortisAccountVaultId: "tok-b", customerId: "p-other" }];
  charges = [
    // Same amount and day, but tok-b is another patient's saved card.
    charge({ id: "c-1", lunarpayChargeId: "recon:sub:1:2026-09-16", createdAt: new Date("2026-09-16T02:00:10Z"), lastDigits: "1111" }),
    // Two rows of the same patient could both be T(2).
    charge({ id: "c-2", amountCents: 19900, createdAt: new Date("2026-09-16T03:00:00Z"), lastDigits: "2222" }),
    charge({ id: "c-3", amountCents: 19900, createdAt: new Date("2026-09-16T04:00:00Z"), lastDigits: "2222" }),
  ];
  const r = await scan();
  assert.deepEqual(r.linkable, []);
  assert.deepEqual(r.inFortisNotRevos.map((x) => x.kind).sort(), ["sale", "sale (more than one RevOS row could be it)"]);
  await assert.rejects(linkCharge({ chargeId: "c-1", fortisTransactionId: T(1) }, actor), /patient's card/);
});

test("a hold (auth-only) is never a payment to link, record or refund against", async () => {
  txns = [{ ...sale(T(1), 26014, "2026-09-16T02:00:00Z", "tok-a"), status_code: 102 }];
  charges = [charge({ id: "c-1", lunarpayChargeId: "recon:sub:1:2026-09-16", createdAt: new Date("2026-09-16T02:00:00Z"), lastDigits: "4242" })];
  const r = await scan();
  assert.deepEqual(r.linkable, []);
  assert.equal(r.inFortisNotRevos[0].kind, "hold (auth-only)");
  assert.equal(r.inFortisNotRevos[0].fix, undefined);
  await assert.rejects(linkCharge({ chargeId: "c-1", fortisTransactionId: T(1) }, actor), /hold/);
});

test("a placeholder isn't a duplicate of a refunded charge, nor while Fortis has an unrecorded sale near it", async () => {
  txns = [sale(T(1), 26014, "2026-09-01T02:00:00Z", "tok-a"), sale(T(3), 26014, "2026-09-02T02:00:00Z", "tok-x")];
  charges = [
    charge({ id: "c-real", fortisTransactionId: T(1), refundedCents: 26014, status: "refunded", createdAt: new Date("2026-09-01T02:00:00Z") }),
    charge({ id: "c-dup", lunarpayChargeId: "recon:sub:224:2026-09-02", createdAt: new Date("2026-09-02T02:00:00Z") }),
  ];
  await assert.rejects(removeDuplicate({ chargeId: "c-dup" }, actor), /No real charge/);
  charges[0] = charge({ id: "c-real", fortisTransactionId: T(1), createdAt: new Date("2026-09-01T02:00:00Z") });
  await assert.rejects(removeDuplicate({ chargeId: "c-dup" }, actor), /hasn't recorded/);
  assert.equal(charges.length, 2);
});

test("a real charge already behind a removed placeholder can't stand behind another on a later run", async () => {
  txns = [sale(T(1), 26014, "2026-09-10T02:00:00Z", "tok-a")];
  charges = [
    charge({ id: "c-real", fortisTransactionId: T(1), createdAt: new Date("2026-09-10T02:00:00Z") }),
    charge({ id: "c-dup1", lunarpayChargeId: "recon:sub:1:2026-09-11", createdAt: new Date("2026-09-11T02:00:00Z") }),
    charge({ id: "c-dup2", lunarpayChargeId: "recon:sub:1:2026-09-12", createdAt: new Date("2026-09-12T02:00:00Z") }),
  ];
  await removeDuplicate({ chargeId: "c-dup1" }, actor);
  await assert.rejects(removeDuplicate({ chargeId: "c-dup2" }, actor), /No real charge/);
  const r = await scan();
  assert.deepEqual(r.duplicatePlaceholders, []);
  assert.deepEqual(r.inRevosNotFortis.map((x) => x.chargeId), ["c-dup2"]);
});

test("a refund is only recorded on the newest sale before it; an older charge with room is never guessed", async () => {
  txns = [
    sale(T(1), 19900, "2026-09-01T10:00:00Z", "tok-a"),
    sale(T(2), 19900, "2026-09-08T10:00:00Z", "tok-a"),
    refund(T(3), 19900, "2026-09-09T10:00:00Z", "tok-a"),
  ];
  // Only the older sale is in RevOS.
  charges = [charge({ id: "c-old", amountCents: 19900, fortisTransactionId: T(1), createdAt: new Date("2026-09-01T10:00:00Z") })];
  const r = await scan();
  assert.equal(r.refundsNotInRevos[0].fix, undefined);
  assert.equal(r.refundsNotInRevos[0].kind, "refund (its sale isn't in RevOS)");
  await assert.rejects(recordRefund({ fortisTransactionId: T(3) }, actor), /isn't in RevOS/);
  assert.equal(charges[0].refundedCents, 0);
});

test("a marked sale explains refunds only up to its own amount", async () => {
  txns = [
    sale(T(1), 1000, "2026-09-05T10:00:00Z", "tok-co", "9492"),
    refund(T(2), 1000, "2026-09-06T10:00:00Z", "tok-co", "9492"),
    refund(T(3), 1000, "2026-09-07T10:00:00Z", "tok-co", "9492"),
  ];
  notes = [{ fortisTransactionId: T(1), reason: "company card test" }];
  const r = await scan();
  assert.equal(r.explained.filter((e) => e.kind === "refund").length, 1);
  assert.equal(r.refundsNotInRevos.length, 1);
});

test("recording a sale records only the sale; its refunds are recorded one by one", async () => {
  txns = [sale(T(1), 26014, "2026-09-24T02:00:00Z", "tok-a"), refund(T(2), 26014, "2026-09-25T02:00:00Z", "tok-a")];
  await recordSale({ fortisTransactionId: T(1), customerId: "p-1", kind: "renewal" }, actor);
  assert.equal(charges[0].refundedCents, 0);
  assert.match(String(charges[0].description), /^Subscription renewal/);
  const r = await scan();
  assert.deepEqual(r.refundsNotInRevos.map((x) => [x.fix, x.chargeId]), [["record_refund", charges[0].id]]);
  await recordRefund({ fortisTransactionId: T(2), expectChargeId: String(charges[0].id) }, actor);
  assert.equal(charges[0].status, "refunded");
});

test("one patient paying two plans from two cards: each row links to the sale on its own card", async () => {
  txns = [sale(T(1), 26014, "2026-09-03T02:00:00Z", "tok-1", "1093"), sale(T(2), 26014, "2026-09-03T02:00:05Z", "tok-2", "2546")];
  cards = [
    { fortisAccountVaultId: "tok-1", customerId: "p-1" },
    { fortisAccountVaultId: "tok-2", customerId: "p-1" },
  ];
  charges = [
    charge({ id: "c-a", lunarpayChargeId: "recon:sub:134:2026-09-03", createdAt: new Date("2026-09-03T00:00:00Z"), lastDigits: "1093" }),
    charge({ id: "c-b", lunarpayChargeId: "recon:sub:135:2026-09-03", createdAt: new Date("2026-09-03T00:00:00Z"), lastDigits: "2546" }),
  ];
  const r = await scan();
  assert.deepEqual(r.linkable.map((l) => [l.chargeId, l.ref]).sort(), [["c-a", T(1)], ["c-b", T(2)]]);
});

test("a refund whose charge changed under it is refused before its audit row, so it isn't marked recorded", async () => {
  txns = [sale(T(1), 50000, "2026-09-05T10:00:00Z", "tok-a"), refund(T(2), 20000, "2026-09-06T10:00:00Z", "tok-a")];
  charges = [charge({ id: "c-1", amountCents: 50000, fortisTransactionId: T(1) })];
  // Someone refunds from RevOS between the read and the write.
  const real = prisma.charge.updateMany;
  mock.method(prisma.charge, "updateMany", async (a: { where: Row; data: Row }) => {
    charges[0].refundedCents = 10000;
    return (real as unknown as (x: unknown) => Promise<{ count: number }>)(a);
  });
  await assert.rejects(recordRefund({ fortisTransactionId: T(2) }, actor), /changed that charge/);
  assert.equal(audits.filter((a) => a.action === "fortis_scan.record_refund").length, 0);
});

test("payouts date a back-dated scan refund by its own amount, not by the total when it was recorded", async () => {
  const { refundTimelines } = await import("./payouts/sources");
  audits = [
    { action: "charge.refund", targetType: "Charge", targetId: "c-1", createdAt: new Date("2026-12-20T15:00:00Z"), metadata: JSON.stringify({ refundedAmount: 5000, totalRefundedCents: 5000 }) },
    {
      action: "fortis_scan.record_refund",
      targetType: "Charge",
      targetId: "c-1",
      createdAt: new Date("2026-12-22T15:00:00Z"),
      metadata: JSON.stringify({ refundedAmount: 3000, totalRefundedCents: 8000, refundedAt: "2026-11-10T15:00:00.000Z" }),
    },
  ];
  const steps = (await refundTimelines([{ id: "c-1", amountCents: 20000, refundedCents: 8000, createdAt: new Date("2026-11-01T15:00:00Z") }])).get("c-1")!;
  assert.deepEqual(
    steps.map((s) => [s.to - s.from, s.at.toISOString().slice(0, 10)]),
    [
      [3000, "2026-11-10"],
      [5000, "2026-12-20"],
    ],
  );
});

test("refunds of several marked sales on one card are each explained; an unmarked sale in between stops it", async () => {
  txns = [
    sale(T(1), 26014, "2026-09-24T02:00:00Z", "tok-co", "9492"),
    sale(T(2), 26014, "2026-10-24T02:00:00Z", "tok-co", "9492"),
    sale(T(3), 26014, "2026-11-24T02:00:00Z", "tok-co", "9492"),
    refund(T(4), 26014, "2026-12-15T04:32:00Z", "tok-co", "9492"),
    refund(T(5), 26014, "2026-12-15T04:33:00Z", "tok-co", "9492"),
    refund(T(6), 26014, "2026-12-15T04:34:00Z", "tok-co", "9492"),
  ];
  notes = [T(1), T(2), T(3)].map((id) => ({ fortisTransactionId: id, reason: "company card test" }));
  const scanAll = () => scanUnmatchedPayments({ from: new Date("2026-09-01T00:00:00Z"), to: new Date("2026-12-31T23:59:59Z") });
  let r = await scanAll();
  assert.equal(r.explained.filter((e) => e.kind === "refund").length, 3);
  assert.deepEqual(r.refundsNotInRevos, []);
  // The October sale isn't marked: only the November one explains a refund.
  notes = [T(1), T(3)].map((id) => ({ fortisTransactionId: id, reason: "company card test" }));
  r = await scanAll();
  assert.equal(r.explained.filter((e) => e.kind === "refund").length, 1);
  assert.equal(r.refundsNotInRevos.length, 2);
});
