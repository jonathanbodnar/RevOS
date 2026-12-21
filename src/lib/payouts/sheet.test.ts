import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../prisma";
import { isolatePrisma } from "../test-helpers/prisma";
import { installPayoutsDb, payoutsDb, saveRun, type PayoutsDb } from "../test-helpers/payouts-world";
import { calcFee } from "../fees";
import { computeRunLines } from "./runs";
import { cleanValue, dueEffect, rowKeyOf } from "./sheet";
import { addRow, archiveColumn, createColumn, deleteRow, saveCell, sheetData, sheetTotals } from "./sheet-server";
import { periodBounds } from "./rules";

// The payouts sheet against the in-memory payouts database. Made-up ids.

const NOW = new Date("2026-12-15T15:00:00Z");
const lisa = { id: "u-lisa", role: "SUPER_ADMIN" };
type Row = Record<string, unknown>;
let db: PayoutsDb & { adjustments?: Row[]; sheetCells?: Row[]; sheetColumns?: Row[] };
let restorePrisma: () => void;
let audits: Row[] = [];

beforeEach(() => {
  restorePrisma = isolatePrisma();
  db = payoutsDb();
  installPayoutsDb(db);
  mock.method(prisma, "$transaction", async (fn: (tx: typeof prisma) => unknown) => fn(prisma));
  audits = [];
  Reflect.set(prisma.auditLog, "create", async (a: { data: Row }) => audits.push(a.data));
});
afterEach(() => {
  mock.restoreAll();
  restorePrisma();
});

const sale = (id: string, day = "2026-12-03") => {
  db.customers.push({ id: `cust-${id}`, clinicId: "A", implementorId: "imp", firstName: id, lastName: null, email: null });
  db.charges.push({ id, customerId: `cust-${id}`, clinicId: "A", amountCents: calcFee(150_000).totalCents, refundedCents: 0, description: "Down payment", createdAt: new Date(`${day}T18:00:00Z`), status: "paid" });
};
const sheetOnly = <T extends { kind: string }>(lines: T[]) => lines.filter((l) => l.kind === "adjustment");

test("values are checked for their column's type", () => {
  assert.equal(cleanValue({ type: "money", options: [] }, "$1,250.50"), "125050");
  assert.equal(cleanValue({ type: "money", options: [] }, "-40"), "-4000");
  assert.equal(cleanValue({ type: "number", options: [] }, "1,200"), "1200");
  assert.equal(cleanValue({ type: "checkbox", options: [] }, "false"), null);
  assert.equal(cleanValue({ type: "text", options: [] }, "   "), null);
  assert.throws(() => cleanValue({ type: "select", options: ["Check", "ACH"] }, "Wire"), /Pick one of/);
  assert.throws(() => cleanValue({ type: "date", options: [] }, "12/3"), /YYYY-MM-DD/);
  assert.throws(() => cleanValue({ type: "money", options: [] }, "abc"), /amount/);
});

test("a money column adds to or takes from the due by its setting, whatever the sign typed", () => {
  assert.equal(dueEffect("subtract", "2500"), -2500);
  assert.equal(dueEffect("subtract", "-2500"), -2500);
  assert.equal(dueEffect("add", "-2500"), 2500);
  assert.equal(dueEffect("none", "2500"), 0);
  assert.equal(rowKeyOf({ kind: "sale", lineKey: "sale:x", chargeId: "ch1", careCreditId: null, outsidePaymentId: null }), "charge:ch1");
});

test("a row Lisa adds is paid by the next run, once", async () => {
  sale("s1");
  const row = await addRow({ clinicId: "A", day: "2026-12-05", description: "Supplement credit", amountCents: 12_500 }, lisa);
  const lines = await computeRunLines("A", "2026-12-01", "2026-12-14", null, NOW);
  const adj = sheetOnly(lines);
  assert.deepEqual(adj.map((l) => [l.lineKey, l.netCents]), [[`adjustment:${row.id}`, 12_500]]);
  saveRun(db, "A", "2026-12-01", "2026-12-14", lines);
  assert.equal(sheetOnly(await computeRunLines("A", "2026-12-15", "2026-12-20", null, new Date("2026-12-21T15:00:00Z"))).length, 0);
  // Paid: it can't change or go any more.
  await assert.rejects(deleteRow(row.id, lisa), /already paid/);
});

test("a money column that takes from the due: each value is a line; notes and removed columns don't count", async () => {
  sale("s1");
  const fee = await createColumn({ label: "Chargeback fee", type: "money", effect: "subtract", inReports: true }, lisa);
  const note = await createColumn({ label: "Check #", type: "money", effect: "none" }, lisa);
  await saveCell({ columnId: fee.id, rowKey: "charge:s1", clinicId: "A", day: "2026-12-09", customerId: null, value: "25" }, lisa);
  await saveCell({ columnId: note.id, rowKey: "charge:s1", clinicId: "A", day: "2026-12-03", customerId: null, value: "1001" }, lisa);
  const cell = db.sheetCells!.find((c) => c.columnId === fee.id)!;
  // The day and patient come from the payment, not what the grid sent.
  assert.equal((cell.occurredOn as Date).toISOString(), periodBounds("2026-12-03", "2026-12-03").from.toISOString());
  assert.equal(cell.customerId, "cust-s1");
  const lines = sheetOnly(await computeRunLines("A", "2026-12-01", "2026-12-14", null, NOW));
  assert.deepEqual(lines.map((l) => [l.lineKey, l.netCents]), [[`cell:${fee.id}:charge:s1`, -2_500]]);
  await archiveColumn(fee.id, lisa);
  assert.equal(sheetOnly(await computeRunLines("A", "2026-12-01", "2026-12-14", null, NOW)).length, 0);
});

test("a value a settled run paid is locked; one on a draft run isn't", async () => {
  sale("s1");
  const fee = await createColumn({ label: "Bonus", type: "money", effect: "add" }, lisa);
  const put = (value: string) => saveCell({ columnId: fee.id, rowKey: "charge:s1", clinicId: "A", day: "2026-12-03", customerId: null, value }, lisa);
  await put("50");
  const draft = saveRun(db, "A", "2026-12-01", "2026-12-14", await computeRunLines("A", "2026-12-01", "2026-12-14", null, NOW), "draft");
  await put("60");
  db.payoutRuns.find((r) => r.id === draft.runId)!.status = "paid";
  await assert.rejects(put("70"), /already paid/);
  assert.equal(db.sheetCells!.find((c) => c.columnId === fee.id)!.value, "6000");
  // Every change is audited, with amounts but never free text.
  assert.ok(audits.some((a) => a.action === "payout_sheet.cell"));
});

test("the grid: payments as rows, values by column, the column's own lines as totals not rows", async () => {
  sale("s1");
  const fee = await createColumn({ label: "Chargeback fee", type: "money", effect: "subtract" }, lisa);
  const status = await createColumn({ label: "Status", type: "select", options: ["Sent", "Hold"] }, lisa);
  await saveCell({ columnId: fee.id, rowKey: "charge:s1", clinicId: "A", day: "2026-12-03", customerId: null, value: "25" }, lisa);
  await saveCell({ columnId: status.id, rowKey: "charge:s1", clinicId: "A", day: "2026-12-03", customerId: null, value: "Hold" }, lisa);
  const data = await sheetData("A", "2026-12", NOW);
  assert.deepEqual(data.rows.map((r) => r.rowKey), ["charge:s1"]);
  assert.equal(data.cells[status.id]["charge:s1"], "Hold");
  assert.equal(data.totals.sheetAdjustmentsCents, -2_500);
  await assert.rejects(sheetData("A", "2026-13", NOW), /month/);
});

test("Reports totals the columns shown there, per clinic, in the period (checkboxes counted)", async () => {
  sale("s1");
  sale("s2", "2026-11-20");
  const bonus = await createColumn({ label: "Bonus", type: "money", effect: "add", inReports: true }, lisa);
  const done = await createColumn({ label: "Reviewed", type: "checkbox", inReports: true }, lisa);
  await createColumn({ label: "Hidden", type: "number" }, lisa);
  for (const id of ["s1", "s2"]) {
    await saveCell({ columnId: bonus.id, rowKey: `charge:${id}`, clinicId: "A", day: "2026-12-01", customerId: null, value: "10" }, lisa);
    await saveCell({ columnId: done.id, rowKey: `charge:${id}`, clinicId: "A", day: "2026-12-01", customerId: null, value: "true" }, lisa);
  }
  const { from, to } = periodBounds("2026-12-01", "2026-12-31");
  const totals = await sheetTotals(from, to);
  assert.deepEqual(totals.map((t) => [t.column.label, t.byClinic.get("A")]), [["Bonus", 1_000], ["Reviewed", 1]]);
});
