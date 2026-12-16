import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "./prisma";
import { isolatePrisma } from "./test-helpers/prisma";
import { memoryDb, type MemoryDb } from "./test-helpers/memory-db";
import { payments } from "./payments";
import { lunarpay, LunarPayError } from "./lunarpay";
import { fortis, FortisError, type FortisTransaction } from "./fortis";
import { backfillFortisIds, fortisMatches } from "./fortis-id-backfill";
import { POST } from "../app/api/cron/backfill-fortis-ids/route";

// The one-time backfill of Fortis ids onto Charge rows from LunarPay days.
// Made-up ids and amounts throughout.

const FX = {
  a: "aaaaaaaaaaaaaaaaaaaaaa01",
  b: "aaaaaaaaaaaaaaaaaaaaaa02",
  c: "aaaaaaaaaaaaaaaaaaaaaa03",
  d: "aaaaaaaaaaaaaaaaaaaaaa04",
  e: "aaaaaaaaaaaaaaaaaaaaaa05",
  f: "aaaaaaaaaaaaaaaaaaaaaa06",
  kept: "bbbbbbbbbbbbbbbbbbbbbb99",
};
const cid = (n: number) => `ctestcharge${String(n).padStart(14, "0")}`;

let saved: string | undefined;
let restorePrisma: () => void;
let db: MemoryDb;
beforeEach(() => {
  saved = process.env.CRON_SECRET;
  process.env.CRON_SECRET = "s3cret";
  restorePrisma = isolatePrisma();
  db = memoryDb(["charge", "paymentSchedule", "auditLog"]);
  mock.method(payments, "configured", () => true);
  mock.method(lunarpay, "configured", () => true);
});
afterEach(() => {
  if (saved === undefined) delete process.env.CRON_SECRET;
  else process.env.CRON_SECRET = saved;
  mock.restoreAll();
  restorePrisma();
});

const call = (qs: string, auth = "Bearer s3cret") =>
  POST(new Request(`https://revosportal.com/api/cron/backfill-fortis-ids${qs}`, { method: "POST", headers: { authorization: auth } }));

/** When the made-up charges happened (RevOS's createdAt), and Fortis's time for them. */
const CHARGED_AT = new Date("2026-10-01T15:00:00Z");
const FORTIS_TS = Date.parse("2026-10-01T15:00:04Z") / 1000;

function charge(n: number, over: Record<string, unknown> = {}) {
  db.tables.charge.push({
    id: cid(n),
    customerId: "cust1",
    clinicId: "cl1",
    amountCents: 10439,
    refundedCents: 0,
    status: "paid",
    fortisTransactionId: null,
    lunarpayChargeId: String(9000 + n),
    createdAt: CHARGED_AT,
    // memory-db keeps rows whole; this stands in for the paymentMethod relation.
    paymentMethod: { lastDigits: "4242" },
    ...over,
  });
}
const sale = (id: string, amount: number, over: Partial<FortisTransaction> = {}): FortisTransaction => ({
  id,
  status_code: 101,
  reason_code_id: 1000,
  transaction_amount: amount,
  created_ts: FORTIS_TS,
  last_four: "4242",
  ...over,
});

/** LunarPay: charge 900n → Fortis id; Fortis: those ids → sales of 104.39. */
function world(lp: Record<string, string | null>, fx: Record<string, FortisTransaction>) {
  const getCharge = mock.method(lunarpay, "getCharge", async (id: string) => {
    if (!(id in lp)) throw new LunarPayError("Charge not found", 404);
    return { data: { id, amount: 10439, status: "paid", fortisTransactionId: lp[id] } };
  });
  const getTxn = mock.method(fortis, "getTransaction", async (id: string) => {
    if (!fx[id]) throw new FortisError("Not found", 404);
    return fx[id];
  });
  return { getCharge, getTxn };
}

test("no or wrong secret is 401, bad limit or cursor 400, and nothing is read", async () => {
  const lp = mock.method(lunarpay, "getCharge", async () => ({ data: {} }));
  assert.equal((await call("?dryRun=0", "")).status, 401);
  assert.equal((await call("?dryRun=0", "Bearer nope")).status, 401);
  assert.equal((await call("?limit=0")).status, 400);
  assert.equal((await call("?limit=101")).status, 400);
  assert.equal((await call("?limit=abc")).status, 400);
  assert.equal((await call("?cursor=../../x")).status, 400);
  assert.equal(lp.mock.callCount(), 0);
});

test("LunarPay not configured: 503 before anything is read", async () => {
  mock.method(lunarpay, "configured", () => false);
  const res = await call("?dryRun=0");
  assert.equal(res.status, 503);
  assert.match((await res.json()).error, /LunarPay/);
});

test("dry run is the default: it checks every row and writes nothing", async () => {
  charge(1);
  world({ "9001": FX.a }, { [FX.a]: sale(FX.a, 10439) });
  const res = await call("");
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.dryRun, true);
  assert.deepEqual(body.counts, { would_write: 1 });
  assert.equal(db.tables.charge[0].fortisTransactionId, null);
  const audit = db.tables.auditLog;
  assert.equal(audit.length, 1);
  assert.equal(audit[0].action, "fortis_backfill.batch.dry_run");
  assert.equal(audit[0].actorRole, "WORKFLOW");
  // Counts only: no charge ids or amounts in the audit row.
  assert.doesNotMatch(String(audit[0].metadata), /ctestcharge|10439|aaaaaaaa/);
});

test("writes the verified Fortis id; skips placeholders, declines and rows that have one; never overwrites", async () => {
  charge(1);
  charge(2, { lunarpayChargeId: "failed:abc-123", status: "failed" });
  charge(3, { lunarpayChargeId: "recon:sub:212:2026-10-01" });
  charge(4, { lunarpayChargeId: "recon:schedule:56:64" });
  charge(5, { fortisTransactionId: FX.kept });
  charge(6, { status: "refunded", refundedCents: 10439 });
  const { getCharge } = world({ "9001": FX.a, "9005": FX.b, "9006": FX.c }, { [FX.a]: sale(FX.a, 10439), [FX.b]: sale(FX.b, 10439), [FX.c]: sale(FX.c, 10439) });

  const res = await call("?dryRun=0");
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body.counts, { written: 2 });
  assert.equal(body.scanned, 2);
  assert.equal(body.nextCursor, null);
  const byId = Object.fromEntries(db.tables.charge.map((r) => [r.id, r.fortisTransactionId]));
  assert.equal(byId[cid(1)], FX.a);
  assert.equal(byId[cid(5)], FX.kept); // untouched: it already had one
  assert.equal(byId[cid(6)], FX.c); // refunded rows get theirs too (later refunds and lookups)
  assert.equal(byId[cid(2)], null);
  assert.equal(byId[cid(3)], null);
  assert.equal(byId[cid(4)], null);
  // LunarPay was only asked about the real (numeric) LunarPay ids.
  assert.deepEqual(getCharge.mock.calls.map((c) => c.arguments[0]).sort(), ["9001", "9006"]);
  // Every write is listed and has its own audit row (charge id + Fortis id only).
  assert.deepEqual(body.written, [
    { chargeId: cid(1), fortisTransactionId: FX.a },
    { chargeId: cid(6), fortisTransactionId: FX.c },
  ]);
  const writes = db.tables.auditLog.filter((r) => r.action === "fortis_backfill.write");
  assert.deepEqual(
    writes.map((r) => [r.targetType, r.targetId, JSON.parse(String(r.metadata))]),
    [
      ["Charge", cid(1), { fortisTransactionId: FX.a }],
      ["Charge", cid(6), { fortisTransactionId: FX.c }],
    ],
  );
  assert.equal(db.tables.auditLog.filter((r) => r.action === "fortis_backfill.batch").length, 1);
});

test("a Fortis transaction that doesn't match isn't written: amount, date, card, decline, not found, no id at LunarPay, id used elsewhere", async () => {
  charge(1); // amount differs at Fortis
  charge(2); // declined at Fortis
  charge(3); // Fortis has no such transaction
  charge(4); // LunarPay has no Fortis id (and no plan)
  charge(5); // LunarPay doesn't know the charge
  charge(6); // another row already has this Fortis id
  charge(7, { lunarpayChargeId: "9007", fortisTransactionId: FX.d, status: "paid" });
  charge(8); // same amount and card, but Fortis made it 3 days later
  charge(9); // same amount and day, another card
  world(
    { "9001": FX.a, "9002": FX.b, "9003": FX.c, "9004": null, "9006": FX.d, "9008": FX.e, "9009": FX.f },
    {
      [FX.a]: sale(FX.a, 9999),
      [FX.b]: sale(FX.b, 10439, { status_code: 301, reason_code_id: 1500 }),
      [FX.d]: sale(FX.d, 10439),
      [FX.e]: sale(FX.e, 10439, { created_ts: FORTIS_TS + 3 * 86_400 }),
      [FX.f]: sale(FX.f, 10439, { last_four: "1111" }),
    },
  );
  const res = await call("?dryRun=0");
  const body = await res.json();
  assert.deepEqual(body.counts, {
    amount_mismatch: 1,
    not_approved: 1,
    fortis_not_found: 1,
    no_fortis_id: 1,
    lunarpay_not_found: 1,
    id_in_use: 1,
    date_mismatch: 1,
    card_mismatch: 1,
  });
  assert.deepEqual(
    body.problems.map((p: { chargeId: string; outcome: string }) => `${p.chargeId.slice(-2)}:${p.outcome}`),
    ["01:amount_mismatch", "02:not_approved", "03:fortis_not_found", "04:no_fortis_id", "05:lunarpay_not_found", "06:id_in_use", "08:date_mismatch", "09:card_mismatch"],
  );
  assert.deepEqual(body.written, []);
  assert.ok(db.tables.charge.filter((r) => r.id !== cid(7)).every((r) => r.fortisTransactionId === null));
  assert.equal(db.tables.auditLog.filter((r) => r.action === "fortis_backfill.write").length, 0);
});

test("an installment with no Fortis id on LunarPay's charge takes it from the plan's payment", async () => {
  charge(1);
  db.tables.paymentSchedule.push({ id: "csched1", customerId: "cust1", lunarpayScheduleId: 56, processor: "fortis", status: "active" });
  world({ "9001": null }, { [FX.a]: sale(FX.a, 10439) });
  const getSchedule = mock.method(lunarpay, "getSchedule", async () => ({
    data: { id: 56, payments: [{ id: 63, amount: 10439, date: "2026-10-01", status: "paid", transactionId: "8888", fortisTransactionId: FX.b }, { id: 64, amount: 10439, date: "2026-11-01", status: "paid", transactionId: "9001", fortisTransactionId: FX.a }] },
  }));
  const body = await (await call("?dryRun=0")).json();
  assert.deepEqual(body.counts, { written: 1 });
  assert.equal(db.tables.charge[0].fortisTransactionId, FX.a);
  assert.equal(getSchedule.mock.callCount(), 1);
});

test("batches: limit and cursor walk the rows in order; the last batch says nextCursor null", async () => {
  for (const n of [1, 2, 3]) charge(n);
  world({ "9001": FX.a, "9002": FX.b, "9003": FX.c }, { [FX.a]: sale(FX.a, 10439), [FX.b]: sale(FX.b, 10439), [FX.c]: sale(FX.c, 10439) });
  const first = await (await call("?dryRun=0&limit=2")).json();
  assert.equal(first.scanned, 2);
  assert.equal(first.remaining, 3);
  assert.equal(first.nextCursor, cid(2));
  const second = await (await call(`?dryRun=0&limit=2&cursor=${first.nextCursor}`)).json();
  assert.equal(second.scanned, 1);
  assert.equal(second.nextCursor, null);
  assert.deepEqual(db.tables.charge.map((r) => r.fortisTransactionId), [FX.a, FX.b, FX.c]);
});

test("Fortis refusing our credentials stops the batch: 503, nothing after that row, an audit row says why", async () => {
  charge(1);
  charge(2);
  mock.method(lunarpay, "getCharge", async (id: string) => ({ data: { id, fortisTransactionId: FX.a } }));
  const getTxn = mock.method(fortis, "getTransaction", async () => {
    throw new FortisError("Unauthorized", 401);
  });
  const res = await call("?dryRun=0");
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.match(body.error, /Fortis refused our credentials \(401\)/);
  assert.equal(body.cursor, null, "nothing finished: resume from the start");
  assert.equal(getTxn.mock.callCount(), 1);
  assert.ok(db.tables.charge.every((r) => r.fortisTransactionId === null));
  assert.match(String(db.tables.auditLog[0].metadata), /"stopped":"Fortis refused/);
});

test("LunarPay rate limiting (429) stops like a credentials error: 503, the cursor after the last finished row, the writes so far", async () => {
  charge(1);
  charge(2);
  charge(3);
  mock.method(lunarpay, "getCharge", async (id: string) => {
    if (id === "9002") throw new LunarPayError("Too many requests from 10.0.0.9, slow down", 429);
    return { data: { id, fortisTransactionId: FX.a } };
  });
  mock.method(fortis, "getTransaction", async (id: string) => sale(id, 10439));
  const res = await call("?dryRun=0");
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.match(body.error, /LunarPay is rate limiting us \(429\)/);
  assert.doesNotMatch(body.error, /10\.0\.0\.9/, "the processor's own message isn't echoed");
  assert.equal(body.cursor, cid(1));
  assert.deepEqual(body.written, [{ chargeId: cid(1), fortisTransactionId: FX.a }]);
  assert.equal(db.tables.charge[0].fortisTransactionId, FX.a);
  assert.equal(db.tables.charge[2].fortisTransactionId, null, "nothing after the stop was touched");
});

test("an unexpected error is a 500 that doesn't echo its message", async () => {
  mock.method(console, "error", () => {});
  mock.method(prisma.charge, "count", async () => {
    throw new Error("connection to db.internal:5432 refused for user postgres");
  });
  const res = await call("?dryRun=0");
  assert.equal(res.status, 500);
  const body = await res.json();
  assert.doesNotMatch(JSON.stringify(body), /db\.internal|postgres/);
  assert.match(body.error, /server log/);
});

test("time budget: no new row starts after it; nextCursor resumes after the last finished row", async () => {
  for (const n of [1, 2, 3]) charge(n);
  world({ "9001": FX.a, "9002": FX.b, "9003": FX.c }, { [FX.a]: sale(FX.a, 10439), [FX.b]: sale(FX.b, 10439), [FX.c]: sale(FX.c, 10439) });
  const ticks = [0, 30_000, 60_000];
  let i = 0;
  const r = await backfillFortisIds({ dryRun: false, limit: 25, actor: { id: null, role: "WORKFLOW" }, budgetMs: 55_000, now: () => ticks[Math.min(i++, ticks.length - 1)] });
  assert.equal(r.stoppedEarly, "time");
  assert.equal(r.scanned, 2);
  assert.equal(r.nextCursor, cid(2));
  assert.deepEqual(r.written.map((w) => w.chargeId), [cid(1), cid(2)]);
  assert.equal(db.tables.charge[2].fortisTransactionId, null);
});

test("fortisMatches: voids only for refunded / voided rows, open holds only for authorized rows, never a refund transaction", () => {
  const paid = { amountCents: 5000, status: "paid", createdAt: CHARGED_AT, lastFour: "4242" };
  const as = (status: string) => ({ ...paid, status });
  assert.equal(fortisMatches(sale(FX.a, 5000), paid), "ok");
  assert.equal(fortisMatches(sale(FX.a, 5000, { status_code: 201, reason_code_id: 1200 }), paid), "status_mismatch");
  assert.equal(fortisMatches(sale(FX.a, 5000, { status_code: 201, reason_code_id: 1200 }), as("refunded")), "ok");
  assert.equal(fortisMatches(sale(FX.a, 5000, { status_code: 111 }), as("refunded")), "status_mismatch");
  assert.equal(fortisMatches(sale(FX.a, 5000, { status_code: 102 }), as("authorized")), "ok");
  assert.equal(fortisMatches(sale(FX.a, 5000, { status_code: 102 }), paid), "status_mismatch");
  assert.equal(fortisMatches(sale(FX.a, 5000, { status_code: 102, reason_code_id: 1001 }), paid), "ok"); // a captured hold
  assert.equal(fortisMatches(sale(FX.a, 5000, { reason_code_id: 1201 }), paid), "not_approved"); // partial approval
  assert.equal(fortisMatches(sale(FX.a, 5001), paid), "amount_mismatch");
});

test("fortisMatches: within 2 days of the row, and the same card whenever both sides know it", () => {
  const paid = { amountCents: 26014, status: "paid", createdAt: CHARGED_AT, lastFour: "4242" };
  const at = (hours: number) => FORTIS_TS + hours * 3600;
  assert.equal(fortisMatches(sale(FX.a, 26014, { created_ts: at(47) }), paid), "ok");
  assert.equal(fortisMatches(sale(FX.a, 26014, { created_ts: at(-47) }), paid), "ok");
  assert.equal(fortisMatches(sale(FX.a, 26014, { created_ts: at(49) }), paid), "date_mismatch");
  assert.equal(fortisMatches(sale(FX.a, 26014, { created_ts: at(-49) }), paid), "date_mismatch");
  assert.equal(fortisMatches(sale(FX.a, 26014, { created_ts: undefined }), paid), "date_mismatch", "no time at Fortis: not proven");
  assert.equal(fortisMatches(sale(FX.a, 26014, { last_four: "1111" }), paid), "card_mismatch");
  assert.equal(fortisMatches(sale(FX.a, 26014, { last_four: null }), paid), "ok", "Fortis doesn't say: not checked");
  assert.equal(fortisMatches(sale(FX.a, 26014, { last_four: "1111" }), { ...paid, lastFour: null }), "ok", "RevOS doesn't know the card: not checked");
});
