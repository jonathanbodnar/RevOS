import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../prisma";
import { isolatePrisma } from "../test-helpers/prisma";
import { installPayoutsDb, payoutsDb, saveRun, type PayoutsDb } from "../test-helpers/payouts-world";
import { calcFee } from "../fees";
import { computeRunLines, settleRun } from "./runs";
import { clinicLines } from "./ledger";
import { commissionLines } from "./payroll";
import { chargeGoneAsOf, chargeLine, clinicBalance, periodBounds, sumLines } from "./rules";
import { chargebackTimelines, refundTimelines } from "./sources";
import { chargebackTimeline, chargedBackBefore, fortisDayStart } from "../disputes/chargeback-math";

// Lost chargebacks count like refunds (JB, Dec 2026): through payout runs,
// payroll and the clinic ledger, on the in-memory payouts database. Made-up
// ids only.

const NOW = new Date("2027-03-01T15:00:00Z");
const RENEWAL = calcFee(25_000).totalCents; // $260.14
type Row = Record<string, unknown>;

let db: PayoutsDb;
let restore: () => void;
let n = 0;
beforeEach(() => {
  restore = isolatePrisma();
  db = payoutsDb();
  db.customers.push({ id: "p", clinicId: "A", implementorId: "imp", firstName: "Pat", lastName: "Example", email: null });
  installPayoutsDb(db);
});
afterEach(() => {
  mock.restoreAll();
  restore();
});

const CFG = { revosDownPaymentSharePct: 50, implementorFeeCents: 14_000, revosRecurringShareCents: 7_500 };
const renewal = (at: string) => {
  const c = { id: `ch${++n}`, customerId: "p", clinicId: "A", amountCents: RENEWAL, refundedCents: 0, description: "Subscription renewal (auto)", createdAt: new Date(at), status: "paid" };
  db.charges.push(c);
  return c;
};
const share = () => chargeLine(db.charges[0] as never, CFG, null, 0).netCents;
/** A case on a charge, received `on` (a Fortis calendar day); RevOS saw it that day at noon UTC, with `status`. */
const dispute = (chargeId: string, on: string, over: Row = {}) => {
  const seen = new Date(`${on}T12:00:00Z`);
  const d: Row = { id: `d${++n}`, caseNumber: `case-${n}`, chargeId, cycle: 1, status: "OPEN", amountCents: RENEWAL, receivedOn: new Date(`${on}T00:00:00Z`), firstSeenAt: seen, statusChangedAt: seen, firstImport: false, ...over };
  db.disputes.push(d);
  db.audit.push({ targetType: "Dispute", targetId: d.id, action: "dispute.received", createdAt: d.firstSeenAt, metadata: JSON.stringify({ status: d.status, firstImport: d.firstImport }) });
  return d;
};
/** Fortis's status for a case changed, as a sync saw it at `at`. */
const status = (d: Row, to: string, at: string) => {
  db.audit.push({ targetType: "Dispute", targetId: d.id, action: "dispute.status_changed", createdAt: new Date(at), metadata: JSON.stringify({ from: d.status, to }) });
  Object.assign(d, { status: to, statusChangedAt: new Date(at) });
};
const refund = (ch: Row, at: string) => {
  ch.refundedCents = ch.amountCents;
  ch.status = "refunded";
  db.audit.push({ targetType: "Charge", targetId: ch.id, action: "charge.refund", createdAt: new Date(at), metadata: JSON.stringify({ refundedAmount: ch.amountCents, totalRefundedCents: ch.amountCents }) });
};
async function run(first: string, last: string, status = "paid") {
  return saveRun(db, "A", first, last, await computeRunLines("A", first, last, null, NOW), status);
}
const cb = (lines: { kind: string; netCents: number }[]) => lines.filter((l) => l.kind === "chargeback").map((l) => l.netCents);
const total = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
async function ledgerNet() {
  const { lines } = await clinicLines("A", { from: null, to: null }, NOW);
  return { net: sumLines(lines).netCents, lines };
}

test("the money's state comes from each case's history: out on arrival, back when first seen reversed", () => {
  const at = (d: string) => new Date(`${d}T12:00:00Z`);
  const c1 = { caseNumber: "1", cycle: 1, amountCents: RENEWAL, receivedOn: new Date("2026-12-01T00:00:00Z"), firstSeenAt: at("2026-12-01"), firstImport: false, statuses: [{ at: at("2026-12-01"), status: "OPEN" }, { at: at("2026-12-13"), status: "REVERSED" }] };
  const c2 = { caseNumber: "2", cycle: 2, amountCents: RENEWAL, receivedOn: new Date("2026-12-27T00:00:00Z"), firstSeenAt: at("2026-12-27"), firstImport: false, statuses: [{ at: at("2026-12-27"), status: "OPEN" }] };
  const t = chargebackTimeline([c2, c1], RENEWAL);
  assert.deepEqual(t.steps.map((s) => s.key), ["1:out:1", "1:back:1", "2:out:1"]);
  // A Fortis day is that calendar day in Central (where payout periods are), not UTC midnight.
  assert.equal(t.steps[0].at.toISOString(), fortisDayStart(new Date("2026-12-01T00:00:00Z")).toISOString());
  assert.equal(t.steps[0].at.toISOString(), "2026-12-01T06:00:00.000Z");
  assert.equal(chargedBackBefore(t, new Date("2026-12-05")), RENEWAL);
  assert.equal(chargedBackBefore(t, new Date("2026-12-20")), 0);
  assert.equal(chargedBackBefore(t, new Date("2026-12-28")), RENEWAL);
  // Kept reversed by the first import: nets to nothing (out and back the day it arrived).
  const old = chargebackTimeline([{ ...c1, firstImport: true, statuses: [{ at: at("2026-12-29"), status: "REVERSED" }] }], RENEWAL);
  assert.equal(old.steps[0].at.getTime(), old.steps[1].at.getTime());
  // Never reversed: CLOSED is still charged back.
  const closed = chargebackTimeline([{ ...c1, statuses: [{ at: at("2026-12-01"), status: "OPEN" }, { at: at("2026-12-20"), status: "CLOSED" }] }], RENEWAL);
  assert.equal(chargedBackBefore(closed, new Date("2027-01-01")), RENEWAL);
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
  status(dispute(ch.id, "2026-12-10"), "REVERSED", "2026-12-20T12:00:00Z");
  const dec = await run("2026-12-01", "2026-12-31");
  assert.deepEqual(cb(dec.lines), []);
  assert.equal((await ledgerNet()).net, share());
  // With no run for December yet, the ledger shows both days.
  db.payoutRuns = db.payoutRuns.filter((r) => r.id !== dec.runId);
  db.payoutLines = db.payoutLines.filter((l) => l.runId !== dec.runId);
  assert.deepEqual(cb((await ledgerNet()).lines), [-share(), share()]);
});

test("4. reversed after settlement: the next run gives the share back", async () => {
  const ch = renewal("2026-11-03T02:00:00Z");
  await run("2026-11-01", "2026-11-30");
  const d = dispute(ch.id, "2026-12-10");
  const dec = await run("2026-12-01", "2026-12-31");
  assert.deepEqual(cb(dec.lines), [-share()]);
  status(d, "REVERSED", "2027-01-05T12:00:00Z");
  const jan = await run("2027-01-01", "2027-01-31");
  assert.deepEqual(cb(jan.lines), [share()]);
  const l = await ledgerNet();
  assert.equal(l.net, share());
  assert.match(l.lines.filter((x) => x.kind === "chargeback").at(-1)!.description ?? "", /^Chargeback reversed \(case/);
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
  assert.equal((await ledgerNet()).net, 0);
});

test("7. a pre-arbitration after a reversal takes it out again", async () => {
  const ch = renewal("2026-11-26T02:00:00Z");
  await run("2026-11-01", "2026-11-30");
  status(dispute(ch.id, "2026-12-01"), "REVERSED", "2026-12-13T12:00:00Z");
  const dec = await run("2026-12-01", "2026-12-31");
  assert.equal(total(cb(dec.lines)), 0);
  dispute(ch.id, "2027-01-10", { cycle: 2 });
  const jan = await run("2027-01-01", "2027-01-31");
  assert.deepEqual(cb(jan.lines), [-share()]);
  assert.equal((await ledgerNet()).net, 0);
});

test("8. reversed, then closed: the case closed in our favour, so the money stays back", async () => {
  const ch = renewal("2026-11-03T02:00:00Z");
  await run("2026-11-01", "2026-11-30");
  const d = dispute(ch.id, "2026-12-10");
  status(d, "REVERSED", "2026-12-20T12:00:00Z");
  await run("2026-12-01", "2026-12-31");
  status(d, "CLOSED", "2027-01-05T12:00:00Z");
  const jan = await run("2027-01-01", "2027-01-31");
  assert.deepEqual(cb(jan.lines), []);
  assert.equal((await ledgerNet()).net, share());
});

test("9. reversed, then opened again: the bank took it back again", async () => {
  const ch = renewal("2026-11-03T02:00:00Z");
  await run("2026-11-01", "2026-11-30");
  const d = dispute(ch.id, "2026-12-10");
  status(d, "REVERSED", "2026-12-20T12:00:00Z");
  await run("2026-12-01", "2026-12-31");
  status(d, "OPEN", "2027-01-05T12:00:00Z");
  const jan = await run("2027-01-01", "2027-01-31");
  assert.deepEqual(cb(jan.lines), [-share()]);
  assert.equal((await ledgerNet()).net, 0);
  // One reconciling line per run that changed anything (December netted to nothing), keyed by how many came before.
  const keys = (await ledgerNet()).lines.filter((l) => l.kind === "chargeback").map((l) => l.lineKey.split(":").slice(2).join(":"));
  assert.deepEqual(keys, ["fix:1"]);
});

test("10. reopening a run after a later run gave the share back: it keeps its own chargeback, never twice", async () => {
  const ch = renewal("2026-11-03T02:00:00Z");
  await run("2026-11-01", "2026-11-30");
  const d = dispute(ch.id, "2026-12-10");
  const dec = await run("2026-12-01", "2026-12-31");
  assert.deepEqual(cb(dec.lines), [-share()]);
  status(d, "REVERSED", "2027-01-05T12:00:00Z");
  const jan = await run("2027-01-01", "2027-01-31");
  assert.deepEqual(cb(jan.lines), [share()]);
  // December reopened and worked out again: still its own −share, not −2 × share.
  db.payoutRuns.find((r) => r.id === dec.runId)!.status = "draft";
  const again = await computeRunLines("A", "2026-12-01", "2026-12-31", dec.runId, NOW);
  assert.deepEqual(cb(again), [-share()]);
});

test("11. settling still checks the total: a chargeback that arrived after the draft was worked out is refused", async () => {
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
  assert.deepEqual(cb(await computeRunLines("A", "2027-01-01", "2027-01-31", null, NOW)), []);
});

test("12. a sale fully charged back gives the commission back, like a full refund: the clinic nets $0 and payroll doesn't pay it", async () => {
  const T = calcFee(150_000).totalCents;
  db.charges.push({ id: "sale", customerId: "p", clinicId: "A", amountCents: T, refundedCents: 0, description: "Down payment", createdAt: new Date("2026-12-03T18:00:00Z"), status: "paid" });
  const dec = await run("2026-12-01", "2026-12-14");
  assert.equal(dec.net, 61_000);
  assert.equal(dec.fee, 14_000);
  dispute("sale", "2026-12-20", { amountCents: T });
  const late = await run("2026-12-15", "2026-12-31");
  // −$750 share, +$140 commission back, on the chargeback line.
  assert.equal(late.net, -61_000);
  assert.equal(late.fee, -14_000);
  const l = await ledgerNet();
  assert.equal(l.net, 0);
  // The share under Chargebacks, the commission it gave back under fees.
  const b = clinicBalance(l.lines, 0, 0);
  assert.deepEqual([b.chargebacksCents, b.implementorFeesCents], [-75_000, 0]);
  assert.equal(total((await commissionLines("2026-12-01", "2026-12-31")).map((l) => l.amountCents)), 0, "payroll pays nothing for it");
});

test("13. a chargeback on a charge the workbook paid (before the clinic's runs) never comes out of the clinic's share", async () => {
  db.clinics.A.payoutsPaidThrough = new Date("2026-11-30T00:00:00Z");
  const ch = renewal("2026-10-03T02:00:00Z");
  db.imports.push({ clinicId: "A", status: "applied", createdAt: new Date("2026-12-01T12:00:00Z"), changesJson: JSON.stringify({ paidThrough: { after: "2026-11-30" }, coveredChargeIds: [ch.id] }) });
  dispute(ch.id, "2026-12-10");
  const dec = await run("2026-12-01", "2026-12-31");
  assert.deepEqual(cb(dec.lines), []);
  const { lines } = await clinicLines("A", periodBounds("2026-10-01", "2026-12-31"), NOW);
  assert.deepEqual(cb(lines), [], "not in the ledger either: RevOS absorbs it");
});

/** Reports' view of a charge (rules.ts chargeGoneAsOf, as the page uses it): the clinic's share of what's still collected. */
async function reportsShare(chargeId: string, at = NOW) {
  const ch = db.charges.find((c) => c.id === chargeId)! as never as { id: string; amountCents: number; refundedCents: number; createdAt: Date; customerId: string; description: string };
  const steps = (await refundTimelines([ch])).get(ch.id) ?? [];
  const t = (await chargebackTimelines([ch])).get(ch.id);
  return chargeLine(ch as never, CFG, null, chargeGoneAsOf(steps, t, at)).netCents;
}

test("14. a status with no audit row (one that failed to write) still counts: a case marked REVERSED gives the share back", async () => {
  const ch = renewal("2026-11-03T02:00:00Z");
  await run("2026-11-01", "2026-11-30");
  const d = dispute(ch.id, "2026-12-10");
  await run("2026-12-01", "2026-12-31");
  // The row says REVERSED; its audit row never landed.
  Object.assign(d, { status: "REVERSED", statusChangedAt: new Date("2027-01-05T12:00:00Z") });
  const jan = await run("2027-01-01", "2027-01-31");
  assert.deepEqual(cb(jan.lines), [share()]);
  assert.equal((await ledgerNet()).net, share());
  assert.equal(await reportsShare(ch.id), share());
});

test("15. a refund recorded late, dated inside a period already paid, while charged back: corrected, never twice", async () => {
  const ch = renewal("2026-11-03T02:00:00Z");
  await run("2026-11-01", "2026-11-30");
  dispute(ch.id, "2026-12-10");
  const dec = await run("2026-12-01", "2026-12-31");
  assert.equal(dec.net, -share());
  // January: half refunded.
  const half = Math.round(RENEWAL / 2);
  db.audit.push({ id: "a-refund-1", targetType: "Charge", targetId: ch.id, action: "charge.refund", createdAt: new Date("2027-01-05T15:00:00Z"), metadata: JSON.stringify({ refundedAmount: half, totalRefundedCents: half }) });
  Object.assign(ch, { refundedCents: half });
  const jan = await run("2027-01-01", "2027-01-31");
  assert.equal(jan.net, 0, "the refund and the chargeback never both take it");
  // Then the unmatched-payments scan records a quarter refunded on Dec 20.
  const quarter = Math.round(RENEWAL / 4);
  db.audit.push({ id: "a-scan-1", targetType: "Charge", targetId: ch.id, action: "fortis_scan.record_refund", createdAt: new Date("2027-02-03T15:00:00Z"), metadata: JSON.stringify({ refundedAmount: quarter, refundedAt: "2026-12-20T15:00:00Z" }) });
  Object.assign(ch, { refundedCents: half + quarter });
  const feb = await run("2027-02-01", "2027-02-28");
  assert.equal(feb.net, 0);
  const l = await ledgerNet();
  assert.equal(l.net, 0);
  assert.equal(await reportsShare(ch.id), 0, "Reports agree");
});

test("16. a pre-arbitration listed late, received before a reversal already paid back: the next run takes it back", async () => {
  const ch = renewal("2026-11-03T02:00:00Z");
  await run("2026-11-01", "2026-11-30");
  const first = dispute(ch.id, "2026-12-01");
  const dec = await run("2026-12-01", "2026-12-31");
  assert.deepEqual(cb(dec.lines), [-share()]);
  status(first, "REVERSED", "2027-01-05T12:00:00Z");
  const jan = await run("2027-01-01", "2027-01-31");
  assert.deepEqual(cb(jan.lines), [share()]);
  // Fortis lists a 2nd case in February, received Jan 2: before the reversal.
  const late = dispute(ch.id, "2027-01-02", { cycle: 2 });
  Object.assign(late, { firstSeenAt: new Date("2027-02-03T12:00:00Z"), statusChangedAt: new Date("2027-02-03T12:00:00Z") });
  const feb = await run("2027-02-01", "2027-02-28");
  assert.deepEqual(cb(feb.lines), [-share()]);
  assert.equal(-share(), -17_500);
  assert.equal((await ledgerNet()).net, 0);
  assert.equal(await reportsShare(ch.id), 0, "Reports agree");
});

test("17. a case already REVERSED when first seen books nothing, on the first import or later", async () => {
  const ch = renewal("2026-11-03T02:00:00Z");
  await run("2026-11-01", "2026-11-30");
  dispute(ch.id, "2026-11-20", { status: "REVERSED", firstImport: true });
  const later = renewal("2026-11-05T02:00:00Z");
  dispute(later.id, "2026-11-25", { status: "REVERSED", firstSeenAt: new Date("2026-12-10T12:00:00Z"), statusChangedAt: new Date("2026-12-10T12:00:00Z") });
  const dec = await run("2026-12-01", "2026-12-31");
  assert.deepEqual(cb(dec.lines), []);
  assert.deepEqual(cb((await ledgerNet()).lines), []);
});
