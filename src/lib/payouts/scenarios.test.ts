import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { isolatePrisma } from "../test-helpers/prisma";
import { installPayoutsDb, payoutsDb, saveRun, type PayoutsDb } from "../test-helpers/payouts-world";
import { calcFee } from "../fees";
import { computeRunLines } from "./runs";
import { commissionLines } from "./payroll";
import { clinicLines } from "./ledger";
import { undoImport } from "./workbook-server";
import { prisma } from "../prisma";
import { chargeLine, dayToDate, periodBounds, sumLines, withCommission } from "./rules";

// A patient's money through payout runs, payroll and the clinic ledger
// (earnings, the clinic API, reports), end to end on an in-memory database.
// The PR #42 review's scenarios plus the cases its fixes are for. Made-up
// patients and ids only.

const NOW = new Date("2027-06-01T15:00:00Z");
const T = (base: number) => calcFee(base).totalCents;

let db: PayoutsDb;
let restore: () => void;
let n = 0;
beforeEach(() => {
  restore = isolatePrisma();
  db = payoutsDb();
  db.customers.push({ id: "p", clinicId: "A", implementorId: "imp", firstName: "Pat", lastName: "Example", email: null });
  installPayoutsDb(db);
});
afterEach(() => restore());

const charge = (base: number, at: string, over: Record<string, unknown> = {}) => {
  const c = { id: `ch${++n}`, customerId: "p", clinicId: "A", amountCents: T(base), refundedCents: 0, description: "Down payment", createdAt: new Date(at), status: "paid", ...over };
  db.charges.push(c);
  return c;
};
async function run(clinicId: string, first: string, last: string, status = "paid") {
  return saveRun(db, clinicId, first, last, await computeRunLines(clinicId, first, last, null, NOW), status);
}
async function payroll(first: string, last: string) {
  const lines = await commissionLines(first, last);
  const runId = `pr${++n}`;
  db.payrollRuns.push({ id: runId, periodStart: dayToDate(first), periodEnd: dayToDate(last), status: "paid" });
  for (const l of lines) db.payrollLines.push({ runId, kind: "commission", ...l });
  return lines.reduce((s, l) => s + l.amountCents, 0);
}
async function ledger(clinicId: string, first?: string, last?: string) {
  const { lines } = await clinicLines(clinicId, first ? periodBounds(first, last ?? first) : { from: null, to: null }, NOW);
  const t = sumLines(lines);
  return { net: t.netCents, fee: t.implementorFeeCents, lines };
}
const sum = (rs: { net: number; fee: number }[]) => rs.reduce((t, r) => ({ net: t.net + r.net, fee: t.fee + r.fee }), { net: 0, fee: 0 });

test("1. $1,500 at once: the clinic is paid $610, payroll pays $140 once, earnings agree", async () => {
  charge(150_000, "2026-12-03T18:00:00Z");
  const r = await run("A", "2026-12-01", "2026-12-14");
  assert.deepEqual([r.net, r.fee], [61_000, 14_000]);
  assert.equal(await payroll("2026-12-01", "2026-12-14"), 14_000);
  const l = await ledger("A");
  assert.deepEqual([l.net, l.fee], [61_000, 14_000]);
});

test("2. 3 × $500 across three runs: docked once, on the first", async () => {
  charge(50_000, "2026-11-03T18:00:00Z");
  charge(50_000, "2026-12-03T18:00:00Z", { description: "Installment payment" });
  charge(50_000, "2027-01-03T18:00:00Z", { description: "Installment payment" });
  const runs = [await run("A", "2026-11-01", "2026-11-30"), await run("A", "2026-12-01", "2026-12-31"), await run("A", "2027-01-01", "2027-01-31")];
  assert.deepEqual(runs.map((r) => r.fee), [14_000, 0, 0]);
  assert.deepEqual(sum(runs), { net: 61_000, fee: 14_000 });
  const p = (await payroll("2026-11-01", "2026-11-14")) + (await payroll("2026-11-15", "2026-11-30")) + (await payroll("2026-12-01", "2027-01-31"));
  assert.equal(p, 14_000);
  const l = await ledger("A");
  assert.deepEqual([l.net, l.fee], [61_000, 14_000]);
});

test("3. 6 × $250 across six monthly runs", async () => {
  const months = ["2026-08", "2026-09", "2026-10", "2026-11", "2026-12", "2027-01"];
  months.forEach((m, i) => charge(25_000, `${m}-05T18:00:00Z`, { description: i ? "Installment payment" : "Down payment" }));
  const runs = [];
  for (const m of months) {
    const end = new Date(Date.UTC(+m.slice(0, 4), +m.slice(5, 7), 0)).toISOString().slice(0, 10);
    runs.push(await run("A", `${m}-01`, end));
  }
  assert.deepEqual(sum(runs), { net: 61_000, fee: 14_000 });
  assert.equal(await payroll("2026-08-01", "2027-01-31"), 14_000);
  const l = await ledger("A");
  assert.deepEqual([l.net, l.fee], [61_000, 14_000]);
});

test("4. $750 Care Credit + $750 card the same day: one commission, on the first payment", async () => {
  db.careCredits.push({ id: "cc1", customerId: "p", clinicId: "A", amountCents: 75_000, collectedOn: new Date("2026-12-03T12:00:00Z") });
  charge(75_000, "2026-12-03T18:00:00Z");
  const r = await run("A", "2026-12-01", "2026-12-14");
  assert.deepEqual([r.net, r.fee], [-14_000, 14_000]);
  assert.equal(r.net + 75_000, 61_000, "the clinic's due, counting the $750 it holds");
  assert.equal(await payroll("2026-12-01", "2026-12-14"), 14_000);
  const l = await ledger("A");
  assert.deepEqual([l.net, l.fee], [-14_000, 14_000]);
});

test("5. Care Credit logged after the card's run settled, dated before it: not docked twice", async () => {
  charge(75_000, "2026-12-03T18:00:00Z");
  const a = await run("A", "2026-12-01", "2026-12-14");
  const p1 = await payroll("2026-12-01", "2026-12-14");
  db.careCredits.push({ id: "cc1", customerId: "p", clinicId: "A", amountCents: 75_000, collectedOn: new Date("2026-12-01T12:00:00Z") });
  const b = await run("A", "2026-12-15", "2026-12-31");
  const p2 = await payroll("2026-12-15", "2026-12-31");
  assert.deepEqual([a.fee, b.fee], [14_000, 0]);
  assert.equal(a.net + b.net, -14_000);
  assert.equal(p1 + p2, 14_000);
  const l = await ledger("A");
  assert.deepEqual([l.net, l.fee], [-14_000, 14_000]);
});

test("5b. a hold authorized before a paid sale charge, captured after its run: not docked twice", async () => {
  const hold = charge(75_000, "2026-12-02T18:00:00Z", { status: "authorized" });
  charge(75_000, "2026-12-04T18:00:00Z", { description: "Installment payment" });
  const a = await run("A", "2026-12-01", "2026-12-14");
  hold.status = "paid";
  const b = await run("A", "2026-12-15", "2026-12-31");
  assert.deepEqual([a.fee, b.fee], [14_000, 0]);
  assert.ok(b.lines.some((l) => l.chargeId === hold.id), "the captured hold is paid by the next run");
  assert.equal((await ledger("A")).fee, 14_000);
});

test("6. the first installment refunded after the second was paid: docked once, and November stays as November's run paid it", async () => {
  const i1 = charge(50_000, "2026-11-03T18:00:00Z");
  charge(50_000, "2026-12-03T18:00:00Z", { description: "Installment payment" });
  const a = await run("A", "2026-11-01", "2026-11-30");
  const b = await run("A", "2026-12-01", "2026-12-14");
  const p1 = await payroll("2026-11-01", "2026-11-14");
  i1.refundedCents = i1.amountCents;
  i1.status = "refunded";
  const c = await run("A", "2026-12-15", "2026-12-31");
  const p2 = await payroll("2026-11-15", "2026-12-31");
  assert.deepEqual([a.fee, b.fee, c.fee], [14_000, 0, 0], "installment 2 is still paid: the commission stays");
  assert.deepEqual([a.net, b.net, c.net], [11_000, 25_000, -25_000]);
  assert.equal(p1 + p2, 14_000);
  assert.equal((await ledger("A")).fee, 14_000);
  assert.equal((await ledger("A", "2026-11-01", "2026-11-30")).net, a.net, "November's earnings are November's run");
  assert.equal((await ledger("A", "2026-12-15", "2026-12-31")).net, c.net, "the refund counts on the run that took it");
});

test("6b. the last sale money refunded: the commission comes back, once", async () => {
  const i1 = charge(50_000, "2026-11-03T18:00:00Z");
  const i2 = charge(50_000, "2026-11-20T18:00:00Z", { description: "Installment payment" });
  const a = await run("A", "2026-11-01", "2026-11-30");
  for (const c of [i1, i2]) {
    c.refundedCents = c.amountCents;
    c.status = "refunded";
  }
  const b = await run("A", "2026-12-01", "2026-12-31");
  assert.equal(a.fee, 14_000);
  assert.equal(b.fee, -14_000);
  assert.equal(a.net + b.net, 0);
  assert.equal(b.lines.filter((l) => l.implementorFeeCents !== 0).length, 1, "given back on one refund line");
  const c = await run("A", "2027-01-01", "2027-01-31");
  assert.equal(c.lines.length, 0);
});

test("7. a merge after payroll paid the duplicate's sale: never paid again", async () => {
  db.customers.push({ id: "dup", clinicId: "A", implementorId: "imp", firstName: "Pat", lastName: "Example", email: null });
  const c = charge(150_000, "2026-12-03T18:00:00Z", { customerId: "dup" });
  const p1 = await payroll("2026-12-01", "2026-12-14");
  // The merge route moves the charge and the payroll line to the kept patient.
  c.customerId = "p";
  for (const l of db.payrollLines) if (l.customerId === "dup") l.customerId = "p";
  db.customers = db.customers.filter((x) => x.id !== "dup");
  const p2 = await payroll("2026-12-15", "2026-12-31");
  assert.deepEqual([p1, p2], [14_000, 0]);
});

test("8. a patient who moved: the sale and its refund stay with the clinic whose run paid it", async () => {
  const c = charge(150_000, "2026-12-03T18:00:00Z");
  const a1 = await run("A", "2026-12-01", "2026-12-14");
  const b1 = await run("B", "2026-12-01", "2026-12-14");
  c.clinicId = "B";
  db.customers[0].clinicId = "B";
  db.audit.push({ action: "customer.move_clinic", targetType: "Customer", targetId: "p", createdAt: new Date("2026-12-16T18:00:00Z"), metadata: JSON.stringify({ fromClinicId: "A", toClinicId: "B" }) });
  c.refundedCents = Math.round(c.amountCents / 2);
  db.audit.push({ action: "charge.refund", targetType: "Charge", targetId: c.id, createdAt: new Date("2026-12-20T18:00:00Z"), metadata: JSON.stringify({ totalRefundedCents: c.refundedCents }) });
  const a2 = await run("A", "2026-12-15", "2026-12-31");
  const b2 = await run("B", "2026-12-15", "2026-12-31");
  assert.equal(a1.net, 61_000);
  assert.ok(a2.net < 0, "the refund goes back to A");
  assert.deepEqual([b1.lines.length, b2.lines.length], [0, 0]);
  assert.equal((await ledger("A")).net, a1.net + a2.net);
  assert.equal((await ledger("B")).net, 0);
});

test("8b. paid at A, moved to B before A's run: A's run pays it, B's doesn't, and earnings say A", async () => {
  const c = charge(150_000, "2026-12-03T18:00:00Z");
  c.clinicId = "B";
  db.customers[0].clinicId = "B";
  db.audit.push({ action: "customer.move_clinic", targetType: "Customer", targetId: "p", createdAt: new Date("2026-12-10T18:00:00Z"), metadata: JSON.stringify({ fromClinicId: "A", toClinicId: "B" }) });
  assert.equal((await ledger("A", "2026-12-01", "2026-12-31")).net, 61_000, "before any run");
  assert.equal((await ledger("B", "2026-12-01", "2026-12-31")).net, 0);
  const b = await run("B", "2026-12-01", "2026-12-14");
  const a = await run("A", "2026-12-01", "2026-12-14");
  assert.equal(b.lines.length, 0);
  assert.deepEqual([a.net, a.fee], [61_000, 14_000]);
  assert.equal(await payroll("2026-12-01", "2026-12-14"), 14_000);
  assert.equal(db.payrollLines[0].clinicId, "A", "payroll credits the clinic the patient paid at");
});

test("8c. a patient with no clinic, assigned one later: earlier payments are that clinic's in runs, payroll and the ledger", async () => {
  db.customers[0].clinicId = null;
  const c = charge(150_000, "2026-12-03T18:00:00Z", { clinicId: null });
  // "Assign clinic" (the move route): the patient and their charges go to A; the audit row says from none.
  db.customers[0].clinicId = "A";
  c.clinicId = "A";
  db.audit.push({ action: "customer.move_clinic", targetType: "Customer", targetId: "p", createdAt: new Date("2026-12-10T18:00:00Z"), metadata: JSON.stringify({ fromClinicId: null, toClinicId: "A" }) });
  assert.deepEqual([(await ledger("A", "2026-12-01", "2026-12-31")).net, (await ledger("A", "2026-12-01", "2026-12-31")).fee], [61_000, 14_000], "earnings, the API and Reports before the run");
  const r = await run("A", "2026-12-01", "2026-12-14");
  assert.deepEqual([r.net, r.fee], [61_000, 14_000]);
  assert.equal(await payroll("2026-12-01", "2026-12-14"), 14_000);
  assert.equal(db.payrollLines[0].clinicId, "A");
  assert.deepEqual([(await ledger("A")).net, (await ledger("B")).net], [61_000, 0]);
});

test("8d. a charge saved with no clinic for a patient at a clinic: paid and docked by that clinic", async () => {
  const c = charge(150_000, "2026-12-03T18:00:00Z", { clinicId: null });
  db.careCredits.push({ id: "cc-none", customerId: "p", clinicId: null, amountCents: 20_000, collectedOn: new Date("2026-12-05T12:00:00Z") });
  assert.equal((await ledger("A", "2026-12-01", "2026-12-31")).lines.filter((l) => l.chargeId === c.id || l.careCreditId === "cc-none").length, 2);
  const r = await run("A", "2026-12-01", "2026-12-14");
  assert.deepEqual(r.lines.map((l) => [l.chargeId ?? l.careCreditId, l.implementorFeeCents]), [[c.id, 14_000], ["cc-none", 0]]);
  assert.equal((await run("B", "2026-12-01", "2026-12-14")).lines.length, 0);
  assert.equal(await payroll("2026-12-01", "2026-12-14"), 14_000);
  assert.equal(db.payrollLines[0].clinicId, "A");
  assert.equal((await ledger("A")).net, r.net);
});

test("a sale paid at the clinic logged with no implementor earns the patient's", async () => {
  db.outside.push({ id: "op-none", customerId: "p", clinicId: "A", amountCents: 150_000, collectedOn: new Date("2026-12-03T12:00:00Z"), method: "cash", implementorId: null });
  const r = await run("A", "2026-12-01", "2026-12-14");
  assert.deepEqual([r.net, r.fee], [-89_000, 14_000], "the clinic owes $750 + $140");
  const p = await commissionLines("2026-12-01", "2026-12-14");
  assert.deepEqual(p.map((l) => [l.outsidePaymentId, l.implementorId, l.amountCents]), [["op-none", "imp", 14_000]]);
});

test("9. an ACH payment pending at month end: the next run pays it, and November's earnings don't change", async () => {
  const c = charge(150_000, "2026-11-28T18:00:00Z", { status: "pending" });
  const a = await run("A", "2026-11-01", "2026-11-30");
  const p1 = await payroll("2026-11-15", "2026-11-30");
  c.status = "paid";
  const b = await run("A", "2026-12-01", "2026-12-14");
  const p2 = await payroll("2026-12-01", "2026-12-14");
  assert.equal(a.lines.length, 0);
  assert.deepEqual([b.net, b.fee], [61_000, 14_000]);
  assert.deepEqual([p1, p2], [0, 14_000]);
  assert.equal((await ledger("A", "2026-11-01", "2026-11-30")).net, 0, "settled November stays as its run paid it");
  assert.equal((await ledger("A", "2026-12-01", "2026-12-14")).net, 61_000, "it counts on the run that paid it");
});

test("10. a returning patient's second program: docked once per patient (the rule as it stands)", async () => {
  charge(150_000, "2026-01-05T18:00:00Z");
  charge(150_000, "2026-12-05T18:00:00Z");
  const a = await run("A", "2026-01-01", "2026-11-30");
  const p1 = await payroll("2026-01-01", "2026-11-30");
  const b = await run("A", "2026-12-01", "2026-12-14");
  const p2 = await payroll("2026-12-01", "2026-12-14");
  assert.deepEqual([a.fee, p1, b.fee, b.net, p2], [14_000, 14_000, 0, 75_000, 0]);
});

test("11. credited after the payout run settled: docked on the clinic's next run, as payroll pays it", async () => {
  db.customers[0].implementorId = null;
  charge(150_000, "2026-12-03T18:00:00Z");
  const a = await run("A", "2026-12-01", "2026-12-14");
  const p1 = await payroll("2026-12-01", "2026-12-14");
  db.customers[0].implementorId = "imp";
  const b = await run("A", "2026-12-15", "2026-12-31");
  const p2 = await payroll("2026-12-15", "2026-12-31");
  assert.deepEqual([a.fee, b.fee], [0, 14_000]);
  assert.deepEqual([p1, p2], [0, 14_000]);
  assert.deepEqual(b.lines.map((l) => [l.kind, l.lineKey, l.netCents]), [["commission", "commission:p:1", -14_000]]);
  const c = await run("A", "2027-01-01", "2027-01-31");
  assert.equal(c.lines.length, 0, "and only once");
  assert.equal((await ledger("A")).fee, 14_000);
});

test("a refund after the period's last day is the next run's, even when the run is made later", async () => {
  const c = charge(150_000, "2026-12-03T18:00:00Z");
  c.refundedCents = c.amountCents;
  c.status = "refunded";
  db.audit.push({ action: "charge.refund", targetType: "Charge", targetId: c.id, createdAt: new Date("2027-01-05T18:00:00Z"), metadata: JSON.stringify({ totalRefundedCents: c.amountCents }) });
  // December's run made on Jan 6: the sale as it stood on Dec 31.
  const dec = await run("A", "2026-12-01", "2026-12-31");
  const jan = await run("A", "2027-01-01", "2027-01-31");
  assert.deepEqual([dec.lines.length, dec.lines[0].grossCents], [1, c.amountCents]);
  assert.equal(jan.lines.filter((l) => l.kind === "refund").length, 1);
  assert.equal(dec.net + jan.net, 0);
  assert.equal((await ledger("A", "2026-12-01", "2026-12-31")).net, dec.net);
});

test("before any run, earnings show each refund in the month it was made", async () => {
  const c = charge(150_000, "2026-12-03T18:00:00Z");
  c.refundedCents = c.amountCents;
  c.status = "refunded";
  db.audit.push({ action: "charge.refunded.webhook", targetType: "Charge", targetId: c.id, createdAt: new Date("2027-01-05T18:00:00Z"), metadata: JSON.stringify({ refundedCents: 0, fullRefund: true }) });
  const dec = await ledger("A", "2026-12-01", "2026-12-31");
  const jan = await ledger("A", "2027-01-01", "2027-01-31");
  assert.ok(dec.net > 0);
  assert.equal(dec.net + jan.net, 0);
});

test("the workbook's paid-through day: what it had is never paid again, what came after the import is", async () => {
  db.clinics.A.payoutsPaidThrough = dayToDate("2026-11-30");
  const had = charge(150_000, "2026-11-10T18:00:00Z");
  const captured = charge(75_000, "2026-11-25T18:00:00Z", { customerId: "q", status: "authorized" });
  db.customers.push({ id: "q", clinicId: "A", implementorId: "imp", firstName: "Quinn", lastName: "Example", email: null });
  const importedAt = new Date("2026-12-02T18:00:00Z");
  db.imports.push({ id: "imp1", clinicId: "A", status: "applied", createdAt: importedAt, changesJson: JSON.stringify({ paidThrough: { before: null, after: "2026-11-30" }, coveredChargeIds: [had.id] }) });
  db.careCredits.push({ id: "cc-old", customerId: "p", clinicId: "A", amountCents: 10_000, collectedOn: new Date("2026-11-12T12:00:00Z"), createdAt: new Date("2026-11-12T19:00:00Z") });
  db.careCredits.push({ id: "cc-late", customerId: "q", clinicId: "A", amountCents: 10_000, collectedOn: new Date("2026-11-15T12:00:00Z"), createdAt: new Date("2026-12-08T19:00:00Z") });
  captured.status = "paid"; // captured after the import
  const r = await run("A", "2026-12-01", "2026-12-14");
  assert.deepEqual(r.lines.map((l) => l.chargeId ?? l.careCreditId).sort(), [captured.id, "cc-late"].sort());
  assert.equal(r.fee, 14_000, "q's first payment (the late Care Credit) carries q's one commission");
  const history = await ledger("A", "2026-11-01", "2026-11-30");
  assert.ok(history.lines.some((l) => l.chargeId === had.id), "the workbook's sale still shows in November");
  assert.ok(!history.lines.some((l) => l.chargeId === captured.id), "the late one counts on the run that paid it");
  // Payroll: the workbook paid p's commission; q's came after it.
  db.payrollRuns.push({ id: "pr-nov", periodStart: dayToDate("2026-11-01"), periodEnd: dayToDate("2026-11-30"), status: "paid" });
  const pay = await commissionLines("2026-12-01", "2026-12-14");
  assert.deepEqual(pay.map((l) => [l.customerId, l.careCreditId]), [["q", "cc-late"]]);
});

// ── Undoing a workbook import that settled money relied on ──────────────────

const IMPORTED_AT = new Date("2026-12-02T18:00:00Z");
function anImport() {
  Reflect.set(prisma, "$transaction", async (fn: (tx: typeof prisma) => unknown) => fn(prisma));
  db.imports.push({
    id: "imp1",
    clinicId: "A",
    status: "applied",
    createdAt: IMPORTED_AT,
    changesJson: JSON.stringify({ implementorCredits: [{ customerId: "p", implementorId: "imp" }], invoicePaymentIds: [], paidThrough: { before: null, after: "2026-11-30" }, coveredChargeIds: [] }),
  });
}
const settledRun = (id: string, createdAt: string, settledAt: string) =>
  db.payoutRuns.push({ id, clinicId: "A", periodStart: dayToDate("2026-12-01"), periodEnd: dayToDate("2026-12-14"), status: "paid", createdAt: new Date(createdAt), settledAt: new Date(settledAt) });

test("undoing an import: refused when a run created before it was settled after it", async () => {
  anImport();
  settledRun("r1", "2026-12-01T18:00:00Z", "2026-12-20T18:00:00Z");
  await assert.rejects(undoImport("imp1", "u"), /settled after this import/);
});

test("undoing an import: refused when a settled run took the commission of a patient it credited", async () => {
  anImport();
  settledRun("r1", "2026-11-20T18:00:00Z", "2026-11-25T18:00:00Z");
  const c = charge(150_000, "2026-12-03T18:00:00Z");
  db.payoutLines.push({ runId: "r1", ...withCommission(chargeLine(c, db.clinics.A as never, null), { implementorId: "imp", cents: 14_000 }) });
  await assert.rejects(undoImport("imp1", "u"), /took the commission for a patient this import credited/);
});

test("undoing an import: refused when a settled run paid a later payment without a commission because the import's came first", async () => {
  anImport();
  db.customers.push({ id: "q", clinicId: "A", implementorId: "imp", firstName: "Quinn", lastName: "Example", email: null });
  db.outside.push({ id: "op1", customerId: "q", clinicId: "A", amountCents: 50_000, collectedOn: new Date("2026-11-10T12:00:00Z"), importBatchId: "imp1", method: "cash" });
  settledRun("r1", "2026-11-20T18:00:00Z", "2026-11-25T18:00:00Z");
  const c = charge(100_000, "2026-12-03T18:00:00Z", { customerId: "q" });
  db.payoutLines.push({ runId: "r1", ...chargeLine(c, db.clinics.A as never, null) });
  await assert.rejects(undoImport("imp1", "u"), /without a commission because a payment from this import came first/);
});
