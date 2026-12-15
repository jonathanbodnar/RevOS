import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { isolatePrisma } from "../test-helpers/prisma";
import { memoryDb, type MemoryDb } from "../test-helpers/memory-db";
import {
  importCancelledRows,
  importKeyFor,
  mapAccounting,
  mapReason,
  matchPatient,
  undoCancelledImport,
  type CancelledRow,
} from "./cancelled-import";
import { cellCents, cellDay, readCancelledSheet } from "./cancelled-sheet";

// The revenue workbook's Cancelled tab: reading the sheet, matching each row
// to a patient, and importing with preview, safe re-runs and undo. Every name
// and row here is made up.

const NOW = new Date("2027-01-20T16:00:00Z");
const d = (s: string) => new Date(`${s}T00:00:00Z`);
const actor = { id: "lisa", role: "SUPER_ADMIN" };
type Row = Record<string, unknown>;
let restore: () => void;
let db: MemoryDb;
beforeEach(() => {
  restore = isolatePrisma();
});
afterEach(() => restore());

test("the Reason and Accounting columns map to request fields", () => {
  assert.equal(mapReason("Push"), "push");
  assert.equal(mapReason("7-day clause"), "seven_day_clause");
  assert.equal(mapReason("7 Day"), "seven_day_clause");
  assert.equal(mapReason("Cancellation"), "cancellation");
  assert.equal(mapReason("Never paid cash"), "never_paid");
  assert.equal(mapReason("Moved away"), "other");
  assert.equal(mapAccounting("Refunded"), "refunded");
  assert.equal(mapAccounting("No refund"), "other");
  assert.equal(mapAccounting("TBD"), "tbd");
  assert.equal(mapAccounting(""), "blank");
});

test("reading the tab: header row, the columns it needs, one record per filled-in row", () => {
  const grid = [
    ["Program revenue", null],
    ["Patient Name", "Week", "Date", "RevOS", "Notes", "Reason", "In writing?", "Accounting"],
    ["Alex Example", 1, new Date(Date.UTC(2026, 8, 3)), 1500, null, "Push", null, null],
    [null, null, null, null, null, null, null, null],
    ["Sam Sample", 2, "9/10/2026", "$1,250.50", "x", "7-day clause", new Date(Date.UTC(2026, 8, 12)), "Refunded"],
  ];
  const read = readCancelledSheet(grid);
  assert.ok(read.ok);
  assert.equal(read.headerRow, 1);
  assert.deepEqual(read.rows, [
    { row: 3, name: "Alex Example", saleDay: "2026-09-03", downPaymentCents: 150000, reason: "Push", writtenOn: null, accounting: "" },
    { row: 5, name: "Sam Sample", saleDay: "2026-09-10", downPaymentCents: 125050, reason: "7-day clause", writtenOn: "2026-09-12", accounting: "Refunded" },
  ]);
  const missing = readCancelledSheet([["Patient Name", "Date"], ["A B", "x"]]);
  assert.deepEqual(missing, { ok: false, missing: ["Patient Name", "Reason"] });
  assert.equal(cellDay("2026-09-03 10:30"), "2026-09-03");
  assert.equal(cellDay("soon"), null);
  assert.equal(cellCents("abc"), null);
});

test("matching a name: first + last (or last initial, or 'Last, First'); the sale breaks ties", () => {
  const patients = [
    { id: "p1", firstName: "Alex", lastName: "Example", charges: [] },
    { id: "p2", firstName: "Sam", lastName: "Sample", charges: [{ createdAt: d("2026-09-10"), amountCents: 125050 }] },
    { id: "p3", firstName: "Sam", lastName: "Sample", charges: [{ createdAt: d("2026-03-01"), amountCents: 99900 }] },
  ];
  assert.deepEqual(matchPatient({ name: "alex  EXAMPLE", saleDay: null, downPaymentCents: null }, patients), { ok: true, id: "p1" });
  assert.deepEqual(matchPatient({ name: "Example, Alex", saleDay: null, downPaymentCents: null }, patients), { ok: true, id: "p1" });
  assert.deepEqual(matchPatient({ name: "Alex E.", saleDay: null, downPaymentCents: null }, patients), { ok: true, id: "p1" });
  assert.deepEqual(matchPatient({ name: "Sam Sample", saleDay: "2026-09-11", downPaymentCents: 125050 }, patients), { ok: true, id: "p2" });
  assert.deepEqual(matchPatient({ name: "Sam Sample", saleDay: null, downPaymentCents: null }, patients), { ok: false, why: "several" });
  assert.deepEqual(matchPatient({ name: "Nobody Here", saleDay: null, downPaymentCents: null }, patients), { ok: false, why: "none" });
  // A whole last name must match whole; only an initial matches by prefix.
  const smiths = [{ id: "p4", firstName: "Jo", lastName: "Smithson", charges: [] }];
  assert.deepEqual(matchPatient({ name: "Jo Smith", saleDay: null, downPaymentCents: null }, smiths), { ok: false, why: "none" });
  assert.deepEqual(matchPatient({ name: "Jo S.", saleDay: null, downPaymentCents: null }, smiths), { ok: true, id: "p4" });
});

test("a row with no date anywhere goes to the report as needing one, not to this month", async () => {
  setup();
  const undated: CancelledRow = { row: 9, name: "Sam Sample", saleDay: null, downPaymentCents: null, reason: "Cancellation", writtenOn: null, accounting: "" };
  db.tables.subscription.length = 0;
  const out = await importCancelledRows({ clinicId: "clinic-1", fileName: null, rows: [undated], commit: true, actor, now: NOW });
  assert.deepEqual([out.created, out.skipped], [0, 1]);
  assert.equal(out.report[0].result, "needs_date");
  assert.equal(db.rows("cancellationRequest").length, 0);
});

function setup() {
  // The clock moves on between writes, as it does for real.
  let tick = NOW.getTime();
  db = memoryDb(["customer", "charge", "subscription", "paymentSchedule", "cancellationRequest", "cancellationImport", "auditLog"], {
    now: () => new Date((tick += 5000)),
    seed: {
      customer: [
        { id: "p1", clinicId: "clinic-1", firstName: "Alex", lastName: "Example" },
        { id: "p2", clinicId: "clinic-1", firstName: "Sam", lastName: "Sample" },
        { id: "elsewhere", clinicId: "clinic-2", firstName: "Jo", lastName: "Else" },
      ],
      charge: [
        { id: "ch1", customerId: "p2", status: "refunded", amountCents: 125050, refundedCents: 125050, createdAt: d("2026-09-10") },
      ],
      subscription: [
        { id: "s1", customerId: "p1", status: "cancelled", cancelledAt: d("2026-10-01") },
        { id: "s2", customerId: "p2", status: "active", cancelledAt: null },
      ],
      paymentSchedule: [],
    },
  });
}
const rows: CancelledRow[] = [
  { row: 3, name: "Alex Example", saleDay: "2026-09-03", downPaymentCents: 150000, reason: "Push", writtenOn: null, accounting: "" },
  { row: 5, name: "Sam Sample", saleDay: "2026-09-10", downPaymentCents: 125050, reason: "7-day clause", writtenOn: "2026-09-12", accounting: "Refunded" },
  { row: 6, name: "Jo Else", saleDay: "2026-09-11", downPaymentCents: 150000, reason: "Cancellation", writtenOn: null, accounting: "TBD" },
];

test("preview saves nothing; import creates decided requests; a re-run changes nothing twice; undo removes them", async () => {
  setup();
  const preview = await importCancelledRows({ clinicId: "clinic-1", fileName: "book.xlsx", rows, commit: false, actor, now: NOW });
  assert.deepEqual([preview.created, preview.unmatched, preview.importId], [2, 1, null]);
  assert.equal(db.rows("cancellationRequest").length, 0);
  assert.equal(db.rows("cancellationImport").length, 0);
  assert.deepEqual(preview.report.map((l) => [l.row, l.result]), [[3, "created"], [5, "created"], [6, "unmatched"]]);
  assert.ok(preview.report[0].notes.includes("No written-notice date."));
  assert.ok(preview.report[1].notes.includes("A plan is still active in RevOS."));

  const done = await importCancelledRows({ clinicId: "clinic-1", fileName: "book.xlsx", rows, commit: true, actor, now: NOW });
  assert.equal(done.created, 2);
  const [alex, sam] = ["p1", "p2"].map((id) => db.rows("cancellationRequest", { customerId: id })[0]);
  assert.deepEqual([alex.reason, alex.status, alex.outcome, alex.refundDecision, alex.source], ["push", "closed", "cancelled", "none", "import"]);
  assert.deepEqual(alex.receivedAt, d("2026-10-01"), "no written date: when the plan ended");
  assert.deepEqual(alex.cancelledPlans, ["subscription:s1"]);
  assert.equal(alex.importKey, importKeyFor("clinic-1", rows[0]));
  assert.deepEqual([sam.reason, sam.refundDecision], ["seven_day_clause", "full"]);
  assert.deepEqual(sam.writtenNoticeOn, d("2026-09-12"));
  assert.equal(db.rows("cancellationImport")[0].created, 2);
  assert.equal(db.rows("auditLog")[0].action, "cancel_request.import");

  // The same workbook again: nothing new.
  const again = await importCancelledRows({ clinicId: "clinic-1", fileName: "book.xlsx", rows, commit: true, actor, now: NOW });
  assert.deepEqual([again.created, again.updated, again.skipped], [0, 0, 2]);
  assert.equal(db.rows("cancellationRequest").length, 2);

  // An updated workbook fills in only what's missing.
  const later = rows.map((r) => (r.row === 3 ? { ...r, writtenOn: "2026-09-20" } : r));
  const filled = await importCancelledRows({ clinicId: "clinic-1", fileName: "book2.xlsx", rows: later, commit: true, actor, now: NOW });
  assert.equal(filled.updated, 1);
  assert.deepEqual(db.rows("cancellationRequest", { customerId: "p1" })[0].writtenNoticeOn, d("2026-09-20"));

  // Undo the first import: the untouched row goes, the one changed since stays.
  const undo = await undoCancelledImport(String(done.importId), actor, NOW);
  assert.deepEqual(undo, { ok: true, removed: 1, kept: 1 });
  assert.deepEqual(db.rows("cancellationRequest").map((r) => r.customerId), ["p1"]);
  const twice = await undoCancelledImport(String(done.importId), actor, NOW);
  assert.equal(!twice.ok && twice.status, 409);
});
