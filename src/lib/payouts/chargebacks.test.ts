import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../prisma";
import { isolatePrisma } from "../test-helpers/prisma";
import { installPayoutsDb, payoutsDb, saveRun, type PayoutsDb } from "../test-helpers/payouts-world";
import { calcFee } from "../fees";
import { computeRunLines, settleRun } from "./runs";
import { clinicLines } from "./ledger";
import { chargeLine, clinicBalance, periodBounds, sumLines } from "./rules";
import { chargebackTimeline, chargedBackBefore } from "../disputes/chargeback-math";

// Lost chargebacks count like refunds (JB, Dec 2026): through payout runs and
// the clinic ledger, on the in-memory payouts database. Made-up ids only.

const NOW = new Date("2027-03-01T15:00:00Z");
const RENEWAL = calcFee(25_000).totalCents; // $260.14
const FIRST_IMPORT = new Date("2026-10-01T12:00:00Z");
type Row = Record<string, unknown>;

let db: PayoutsDb;
let restore: () => void;
let n = 0;
beforeEach(() => {
  restore = isolatePrisma();
  db = payoutsDb();
  db.customers.push({ id: "p", clinicId: "A", implementorId: "imp", firstName: "Pat", lastName: "Example", email: null });
  // The first import ran before any of these cases: they're news, not history.
  db.disputes.push({ id: "d0", caseNumber: "old-0", chargeId: "elsewhere", cycle: 1, status: "CLOSED", amountCents: 100, receivedOn: new Date("2026-09-01"), firstSeenAt: FIRST_IMPORT, statusChangedAt: FIRST_IMPORT });
  installPayoutsDb(db);
});
afterEach(() => {
  mock.restoreAll();
  restore();
});

const renewal = (at: string) => {
  const c = { id: `ch${++n}`, customerId: "p", clinicId: "A", amountCents: RENEWAL, refundedCents: 0, description: "Subscription renewal (auto)", createdAt: new Date(at), status: "paid" };
  db.charges.push(c);
  return c;
};
const share = () => chargeLine(db.charges[0] as never, { revosDownPaymentSharePct: 50, implementorFeeCents: 14_000, revosRecurringShareCents: 7_500 }, null, 0).netCents;
/** A case on a charge, received `on`; RevOS saw it `seen` (default: that day at noon). */
const dispute = (chargeId: string, on: string, over: Row = {}) => {
  const seen = new Date(`${on}T12:00:00Z`);
  const d = { id: `d${++n}`, caseNumber: `case-${n}`, chargeId, cycle: 1, status: "OPEN", amountCents: RENEWAL, receivedOn: new Date(`${on}T00:00:00Z`), firstSeenAt: seen, statusChangedAt: seen, ...over };
  db.disputes.push(d);
  return d;
};
const reverse = (d: Row, at: string) => Object.assign(d, { status: "REVERSED", statusChangedAt: new Date(at) });
const refund = (ch: Row, at: string) => {
  ch.refundedCents = ch.amountCents;
  ch.status = "refunded";
  db.audit.push({ targetType: "Charge", targetId: ch.id, action: "charge.refund", createdAt: new Date(at), metadata: JSON.stringify({ refundedAmount: ch.amountCents, totalRefundedCents: ch.amountCents }) });
};
async function run(first: string, last: string, status = "paid") {
  return saveRun(db, "A", first, last, await computeRunLines("A", first, last, null, NOW), status);
}
const cb = (lines: { kind: string; netCents: number }[]) => lines.filter((l) => l.kind === "chargeback").map((l) => l.netCents);
async function ledgerNet() {
  const { lines } = await clinicLines("A", { from: null, to: null }, NOW);
  return { net: sumLines(lines).netCents, lines };
}

test("the money's state: out when a case arrives, back only while the latest case is reversed", () => {
  const seen = (d: string) => new Date(`${d}T12:00:00Z`);
  const c1 = { caseNumber: "1", cycle: 1, status: "REVERSED", amountCents: RENEWAL, receivedOn: new Date("2026-12-01"), firstSeenAt: seen("2026-12-01"), statusChangedAt: seen("2026-12-13") };
  const c2 = { caseNumber: "2", cycle: 2, status: "OPEN", amountCents: RENEWAL, receivedOn: new Date("2026-12-27"), firstSeenAt: seen("2026-12-27"), statusChangedAt: seen("2026-12-27") };
  const t = chargebackTimeline([c2, c1], RENEWAL, FIRST_IMPORT);
  assert.deepEqual(t.steps.map((s) => [s.caseNumber, s.out]), [["1", true], ["1", false], ["2", true]]);
  assert.equal(chargedBackBefore(t, new Date("2026-12-05")), RENEWAL);
  assert.equal(chargedBackBefore(t, new Date("2026-12-20")), 0);
  assert.equal(chargedBackBefore(t, new Date("2026-12-28")), RENEWAL);
  // Already reversed on the very first import: nets to nothing (out and back the day it arrived).
  const old = chargebackTimeline([{ ...c1, firstSeenAt: FIRST_IMPORT, statusChangedAt: FIRST_IMPORT }], RENEWAL, FIRST_IMPORT);
  assert.equal(old.steps[0].at.getTime(), old.steps[1].at.getTime());
  assert.equal(chargedBackBefore(old, new Date("2026-12-05")), 0);
  // CLOSED doesn't say we won: still charged back.
  assert.equal(chargedBackBefore(chargebackTimeline([{ ...c1, status: "CLOSED" }], RENEWAL, FIRST_IMPORT), new Date("2027-01-01")), RENEWAL);
});

test("1. a chargeback in an open period: the run that pays the renewal takes the clinic's share back", async () => {
  const ch = renewal("2026-12-03T02:00:00Z");
  dispute(ch.id, "2026-12-10");
  const r = await run("2026-12-01", "2026-12-31");
  assert.deepEqual(cb(r.lines), [-share()]);
  assert.equal(r.net, 0);
  assert.equal((await ledgerNet()).net, 0);
});

test("2. after the charge's run settled: the next run takes it back, once", async () => {
  const ch = renewal("2026-11-03T02:00:00Z");
  const nov = await run("2026-11-01", "2026-11-30");
  assert.equal(nov.net, share());
  dispute(ch.id, "2026-12-10");
  const dec = await run("2026-12-01", "2026-12-31");
  assert.deepEqual(cb(dec.lines), [-share()]);
  const jan = await run("2027-01-01", "2027-01-31");
  assert.deepEqual(cb(jan.lines), []);
  const l = await ledgerNet();
  assert.equal(l.net, 0);
  assert.equal(clinicBalance(l.lines, 0, 0).chargebacksCents, -share());
  assert.match(l.lines.find((x) => x.kind === "chargeback")!.description ?? "", /^Chargeback \(case case-/);
});

test("3. reversed in the same period: nothing on the run; the ledger shows it out and back", async () => {
  const ch = renewal("2026-11-03T02:00:00Z");
  await run("2026-11-01", "2026-11-30");
  reverse(dispute(ch.id, "2026-12-10"), "2026-12-20T12:00:00Z");
  const dec = await run("2026-12-01", "2026-12-31");
  assert.deepEqual(cb(dec.lines), []);
  const l = await ledgerNet();
  assert.equal(l.net, share());
});

test("4. reversed after settlement: the next run gives the share back", async () => {
  const ch = renewal("2026-11-03T02:00:00Z");
  await run("2026-11-01", "2026-11-30");
  const d = dispute(ch.id, "2026-12-10");
  const dec = await run("2026-12-01", "2026-12-31");
  assert.deepEqual(cb(dec.lines), [-share()]);
  reverse(d, "2027-01-05T12:00:00Z");
  const jan = await run("2027-01-01", "2027-01-31");
  assert.deepEqual(cb(jan.lines), [share()]);
  const l = await ledgerNet();
  assert.equal(l.net, share());
  assert.match(l.lines.filter((x) => x.kind === "chargeback").at(-1)!.description ?? "", /^Chargeback reversed/);
});

test("5. refunded, then charged back: the share comes back once (the refund), not twice", async () => {
  const ch = renewal("2026-11-03T02:00:00Z");
  await run("2026-11-01", "2026-11-30");
  refund(ch, "2026-12-05T15:00:00Z");
  dispute(ch.id, "2026-12-10");
  const dec = await run("2026-12-01", "2026-12-31");
  assert.equal(dec.net, -share());
  assert.deepEqual(cb(dec.lines), []);
  assert.equal((await ledgerNet()).net, 0);
});

test("6. charged back, then refunded: the refund line and a chargeback line that gives the extra back", async () => {
  const ch = renewal("2026-11-03T02:00:00Z");
  await run("2026-11-01", "2026-11-30");
  dispute(ch.id, "2026-12-10");
  const dec = await run("2026-12-01", "2026-12-31");
  assert.equal(dec.net, -share());
  refund(ch, "2027-01-05T15:00:00Z");
  const jan = await run("2027-01-01", "2027-01-31");
  assert.equal(jan.net, 0);
  assert.deepEqual(cb(jan.lines), [share()]);
  const l = await ledgerNet();
  assert.equal(l.net, 0);
});

test("7. a pre-arbitration after a reversal takes it out again", async () => {
  const ch = renewal("2026-11-26T02:00:00Z");
  await run("2026-11-01", "2026-11-30");
  reverse(dispute(ch.id, "2026-12-01"), "2026-12-13T12:00:00Z");
  const dec = await run("2026-12-01", "2026-12-31");
  assert.deepEqual(cb(dec.lines), []);
  dispute(ch.id, "2027-01-10", { cycle: 2 });
  const jan = await run("2027-01-01", "2027-01-31");
  assert.deepEqual(cb(jan.lines), [-share()]);
  assert.equal((await ledgerNet()).net, 0);
});

test("8. settling still checks the total: a chargeback that arrived after the draft was worked out is refused", async () => {
  const ch = renewal("2026-12-03T02:00:00Z");
  const draft = saveRun(db, "A", "2026-12-01", "2026-12-31", await computeRunLines("A", "2026-12-01", "2026-12-31", null, NOW), "draft");
  // Just enough writes for refreshRun/settleRun on the in-memory rows.
  mock.method(prisma, "$transaction", async (fn: (tx: typeof prisma) => unknown) => fn(prisma));
  const runRow = () => db.payoutRuns.find((r) => r.id === draft.runId)!;
  Reflect.set(prisma.payoutRun, "updateMany", async (a: { where: Row; data: Row }) => {
    const r = runRow();
    if (a.where.status && r.status !== a.where.status) return { count: 0 };
    Object.assign(r, a.data);
    return { count: 1 };
  });
  Reflect.set(prisma.payoutRun, "findUniqueOrThrow", async () => runRow());
  Reflect.set(prisma.payoutLine, "deleteMany", async (a: { where: Row }) => {
    db.payoutLines = db.payoutLines.filter((l) => l.runId !== a.where.runId);
    return { count: 1 };
  });
  Reflect.set(prisma.payoutLine, "createMany", async (a: { data: Row[] }) => {
    db.payoutLines.push(...a.data.map((l) => ({ id: `pl-${++n}`, ...l })));
    return { count: a.data.length };
  });
  Reflect.set(prisma, "clinicPayout", { ...prisma.clinicPayout, create: async (a: { data: Row }) => ({ id: `po-${++n}`, ...a.data }) });
  dispute(ch.id, "2026-12-10");
  await assert.rejects(settleRun({ runId: draft.runId, expectedTotalCents: draft.net, paidOn: "2027-01-02", actorId: "u", now: NOW }), /numbers changed/);
  // Looked at again (total now 0): settles, closed, the chargeback line on it.
  const done = await settleRun({ runId: draft.runId, expectedTotalCents: 0, paidOn: "2027-01-02", actorId: "u", now: NOW });
  assert.equal(done.status, "closed");
  assert.deepEqual(cb(db.payoutLines.filter((l) => l.runId === draft.runId) as never), [-share()]);
  // Worked out again it's the same lines (same keys), so nothing is taken twice.
  const again = await computeRunLines("A", "2027-01-01", "2027-01-31", null, NOW);
  assert.deepEqual(cb(again), []);
});

test("a chargeback before the clinic's runs start is history: shown on its day, not taken by a run", async () => {
  db.clinics.A.payoutsPaidThrough = new Date("2026-11-30T00:00:00Z");
  const ch = renewal("2026-10-03T02:00:00Z");
  // The revenue workbook paid it (and so through November).
  db.imports.push({ clinicId: "A", status: "applied", createdAt: new Date("2026-12-01T12:00:00Z"), changesJson: JSON.stringify({ paidThrough: { after: "2026-11-30" }, coveredChargeIds: [ch.id] }) });
  dispute(ch.id, "2026-10-20");
  const dec = await run("2026-12-01", "2026-12-31");
  assert.deepEqual(cb(dec.lines), []);
  const { lines } = await clinicLines("A", periodBounds("2026-10-01", "2026-10-31"), NOW);
  assert.deepEqual(cb(lines), [-share()]);
});
