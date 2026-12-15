/**
 * The past-records importers' matching on the server: consults to leads,
 * flash history to implementor logins, patients and payments, notes to
 * patients; previews save nothing; re-runs skip what's there; undo removes
 * only what the import made. The database is mocked; rows are made up.
 */
import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../prisma";
import { isolatePrisma } from "../test-helpers/prisma";
import { decryptField } from "../encryption";
import { exportNoteId, runSheetImport, undoSheetImport } from "./sheet-import-server";

let restorePrisma: () => void;
let audits: string[];
beforeEach(() => {
  restorePrisma = isolatePrisma();
  audits = [];
  mock.method(prisma.auditLog, "create", async (a: { data: { action: string } }) => {
    audits.push(a.data.action);
    return {};
  });
  mock.method(prisma.callRules, "findUnique", async () => null);
  mock.method(prisma.clinic, "findUnique", async () => ({ id: "clinic-a", name: "Frisco Body Contouring", state: "TX" }));
  mock.method(prisma.clinic, "findMany", async () => [
    { id: "clinic-a", name: "Frisco Body Contouring" },
    { id: "clinic-b", name: "Youthful Magnolia" },
  ]);
});
afterEach(() => {
  mock.restoreAll();
  restorePrisma();
});

const actor = { id: "admin-1", role: "SUPER_ADMIN" };
const consult = (row: number, phone: string | null, extra: Record<string, unknown> = {}) => ({
  row,
  phone,
  email: null,
  firstName: "Test",
  lastName: "Person",
  apptDay: "2026-11-13",
  apptTime: "14:30",
  bookedBy: "Agent One",
  bookedAt: "2026-11-10T09:15",
  clinic: null,
  ...extra,
});

test("Consults Booked: matched to leads by phone, other clinics skipped, a lead's day booked once, who booked it kept", async () => {
  mock.method(prisma.lead, "findMany", async () => [{ id: "lead-1", phone: "5552010001", email: null }]);
  mock.method(prisma.user, "findMany", async () => [{ id: "agent-1", name: "Agent One" }]);
  mock.method(prisma.consultBooking, "findMany", async () => []);
  const body = {
    kind: "consults_booked" as const,
    fileName: "consults.csv",
    dryRun: true,
    problems: [{ row: 9, code: "no_phone" }],
    rows: [
      consult(2, "5552010001"),
      consult(3, "5552010001", { apptTime: "16:00" }),
      consult(4, "5552019999"),
      consult(5, "5552010001", { clinic: "YM" }),
      { row: 6, phone: { not: "" } },
    ],
  };
  const preview = await runSheetImport("clinic-a", body, actor);
  assert.equal(preview.importId, null);
  assert.equal(preview.created, 1);
  assert.deepEqual(preview.report.map((r) => [r.row, r.code]), [
    [3, "already_there"],
    [4, "no_lead"],
    [5, "other_clinic"],
    [6, "bad_row"],
    [9, "no_phone"],
  ]);
  assert.deepEqual(audits, ["sheet_import.preview"]);

  const createImport = mock.method(prisma.sheetImport, "create", async () => ({ id: "imp-1" }));
  const createMany = mock.method(prisma.consultBooking, "createMany", async () => ({ count: 1 }));
  const done = await runSheetImport("clinic-a", { ...body, dryRun: false }, actor);
  assert.equal(done.importId, "imp-1");
  const rows = createMany.mock.calls[0].arguments[0]!.data as Record<string, unknown>[];
  assert.equal(rows.length, 1);
  assert.deepEqual(
    [rows[0].leadId, rows[0].source, rows[0].crmStatus, rows[0].bookedById, rows[0].bookedByName, rows[0].importId],
    ["lead-1", "sheet", "not_needed", "agent-1", "Agent One", "imp-1"],
  );
  assert.equal((rows[0].apptAt as Date).toISOString(), "2026-11-13T20:30:00.000Z", "2:30 PM Central");
  assert.equal(rows[0].importKey, "clinic-a|lead-1|2026-11-13", "a unique key per lead per day");
  assert.equal(createMany.mock.calls[0].arguments[0]!.skipDuplicates, true, "two imports at once can't add it twice");
  const saved = createImport.mock.calls[0].arguments[0]!.data as unknown as { report: { items: { row: number; code: string }[] } };
  assert.ok(JSON.stringify(saved.report).match(/Test|Person|555/) === null, "the stored report has no names or phones");
});

test("Consults Booked again: a lead already booked that day (by the desk or a past import) is skipped", async () => {
  mock.method(prisma.lead, "findMany", async () => [{ id: "lead-1", phone: "5552010001", email: null }]);
  mock.method(prisma.user, "findMany", async () => []);
  mock.method(prisma.consultBooking, "findMany", async () => [{ leadId: "lead-1", apptAt: new Date("2026-11-13T16:00:00Z") }]);
  const res = await runSheetImport("clinic-a", { kind: "consults_booked", fileName: "c.csv", dryRun: true, problems: [], rows: [consult(2, "5552010001")] }, actor);
  assert.equal(res.created, 0);
  assert.deepEqual(res.report.map((r) => r.code), ["already_there"]);
});

const flashRow = (row: number, extra: Record<string, unknown> = {}) => ({
  row,
  day: "2026-10-05",
  implementor: "Imp One",
  clinic: null,
  firstName: "Jane",
  lastInitial: "D",
  time: "10:30",
  status: "sold",
  downPaymentCents: 150000,
  downPaymentDay: "2026-10-05",
  method: "revos",
  methodOther: null,
  rpaFiled: true,
  totals: null,
  ...extra,
});

test("flash history: one report per implementor per day, sales matched to patients and RevOS payments", async () => {
  mock.method(prisma.user, "findMany", async () => [{ id: "imp-user-1", name: "Imp One", implementorId: "impl-1" }]);
  mock.method(prisma.flashReport, "findMany", async () => []);
  mock.method(prisma.customer, "findMany", async () => [
    { id: "cust-1", phone: null, email: null, firstName: "Jane", lastName: "Doe" },
    { id: "cust-2", phone: null, email: null, firstName: "Sam", lastName: "Lee" },
  ]);
  mock.method(prisma.charge, "findMany", async () => [{ customerId: "cust-1", createdAt: new Date("2026-10-05T18:00:00Z"), description: "Down payment" }]);
  mock.method(prisma.careCredit, "findMany", async () => []);
  const rows = [
    flashRow(2),
    flashRow(3, { firstName: "Sam", lastInitial: "L", method: "cherry", downPaymentCents: 100000 }),
    flashRow(4, { firstName: "Al", lastInitial: "K", status: "not_sold", downPaymentCents: null, method: null, rpaFiled: false }),
    flashRow(5, { firstName: "Nobody", lastInitial: "Z" }),
    flashRow(6, { implementor: "Who Else" }),
    flashRow(7, { day: "2026-10-06", firstName: null, lastInitial: null, status: null, time: null, totals: { consults: 3, sold: 1, notSold: 1, nq: 0, push: 1 } }),
    flashRow(8, { day: "2999-01-01" }),
  ];
  const body = { kind: "flash_history" as const, fileName: "flash.xlsx", dryRun: true, problems: [], rows };
  const preview = await runSheetImport("clinic-a", body, actor);
  assert.equal(preview.created, 2, "two reports: Oct 5 and Oct 6 for Imp One");
  assert.deepEqual(preview.report.map((r) => [r.row, r.code]), [
    [2, "sale_matched"],
    [3, "sale_outside"],
    [5, "sale_no_patient"],
    [6, "no_login"],
    [8, "future_day"],
  ]);
  assert.deepEqual(preview.closeRatios, [{ implementor: "Imp One", consults: 7, sold: 4, ratio: 57.1 }]);

  let n = 0;
  mock.method(prisma.sheetImport, "create", async () => ({ id: "imp-2" }));
  const reports = mock.method(prisma.flashReport, "create", async () => ({ id: `rep-${++n}` }));
  const consults = mock.method(prisma.flashConsult, "createMany", async () => ({ count: 1 }));
  // Each report and its consults are written in one transaction.
  const txs = mock.method(prisma, "$transaction", async (fn: (tx: typeof prisma) => unknown) => fn(prisma));
  await runSheetImport("clinic-a", { ...body, dryRun: false }, actor);
  assert.equal(txs.mock.callCount(), 2, "one transaction per report");
  const r1 = reports.mock.calls[0].arguments[0]!.data as Record<string, unknown>;
  assert.deepEqual([r1.clinicId, r1.day, r1.userId, r1.implementorId, r1.importId], ["clinic-a", "2026-10-05", "imp-user-1", "impl-1", "imp-2"]);
  assert.ok(r1.submittedAt instanceof Date, "imported reports count as submitted");
  const c1 = consults.mock.calls[0].arguments[0]!.data as Record<string, unknown>[];
  assert.deepEqual(c1.map((c) => [c.firstName, c.status, c.customerId]), [
    ["Jane", "sold", "cust-1"],
    ["Sam", "sold", "cust-2"],
    ["Al", "not_sold", null],
    ["Nobody", "sold", null],
  ]);
  const c2 = consults.mock.calls[1].arguments[0]!.data as Record<string, unknown>[];
  assert.deepEqual(c2.map((c) => c.status), ["sold", "not_sold", "push"]);
  assert.ok(c2.every((c) => c.firstName === "Not named"));
});

test("flash history: a day an implementor already reported (typed or imported) is never touched", async () => {
  mock.method(prisma.user, "findMany", async () => [{ id: "imp-user-1", name: "Imp One", implementorId: null }]);
  mock.method(prisma.flashReport, "findMany", async () => [{ day: "2026-10-05", userId: "imp-user-1" }]);
  mock.method(prisma.customer, "findMany", async () => []);
  const res = await runSheetImport("clinic-a", { kind: "flash_history", fileName: "f.csv", dryRun: true, problems: [], rows: [flashRow(2)] }, actor);
  assert.equal(res.created, 0);
  assert.deepEqual(res.report.map((r) => r.code), ["already_in_revos"]);
});

const noteRow = (row: number, extra: Record<string, unknown> = {}) => ({
  row,
  phone: "5552010001",
  email: null,
  firstName: "Jane",
  lastName: "Doe",
  day: "2026-10-02",
  time: "15:15",
  note: "Visit note text",
  author: "Provider A",
  ...extra,
});

test("clinic notes: matched by phone, then email, then name; shared keys find nobody; stored encrypted once", async () => {
  mock.method(prisma.customer, "findMany", async () => [
    { id: "cust-1", phone: "(555) 201-0001", email: "jane@example.test", firstName: "Jane", lastName: "Doe" },
    { id: "cust-2", phone: "5552010002", email: "twin@example.test", firstName: "Twin", lastName: "One" },
    { id: "cust-3", phone: "5552010002", email: "twin2@example.test", firstName: "Twin", lastName: "Two" },
  ]);
  mock.method(prisma.crmNote, "findMany", async () => []);
  const rows = [
    noteRow(2),
    noteRow(3, { phone: null, email: "JANE@example.test", note: "Second note" }),
    noteRow(4, { phone: "5552010002", email: null, firstName: null, lastName: null }),
    noteRow(5, { phone: "5559999999", email: null, firstName: "Nobody", lastName: "Here" }),
    noteRow(6),
  ];
  const body = { kind: "clinic_notes" as const, fileName: "notes.xlsx", dryRun: false, problems: [], rows, source: "aesthetic_record" as const };
  mock.method(prisma.sheetImport, "create", async () => ({ id: "imp-3" }));
  const createMany = mock.method(prisma.crmNote, "createMany", async () => ({ count: 2 }));
  const res = await runSheetImport("clinic-a", body, actor);
  assert.deepEqual(res.report.map((r) => [r.row, r.code]), [
    [4, "ambiguous_patient"],
    [5, "no_patient"],
    [6, "already_there"],
  ]);
  const data = createMany.mock.calls[0].arguments[0]!.data as Record<string, unknown>[];
  assert.equal(data.length, 2);
  assert.deepEqual([data[0].customerId, data[0].source, data[0].author, data[0].importId], ["cust-1", "aesthetic_record", "Provider A", "imp-3"]);
  assert.equal(decryptField(data[0].body as string), "Visit note text");
  assert.equal(data[0].externalId, exportNoteId("phone:5552010001", { day: "2026-10-02", time: "15:15", note: "Visit note text" }), "keyed by the row, not the patient id");
});

test("clinic notes never land on the wrong patient: a phone or email that points at nobody is never overridden by a name", async () => {
  mock.method(prisma.customer, "findMany", async () => [
    { id: "cust-jane", phone: "5551112222", email: "jane@example.test", firstName: "Jane", lastName: "Smith" },
    { id: "cust-kim", phone: "5553334444", email: "kim@example.test", firstName: "Kim", lastName: "Lee" },
  ]);
  mock.method(prisma.crmNote, "findMany", async () => []);
  const row = (n: number, extra: Record<string, unknown>) => noteRow(n, { firstName: "Jane", lastName: "Smith", ...extra });
  const res = await runSheetImport(
    "clinic-a",
    {
      kind: "clinic_notes",
      fileName: "notes.csv",
      dryRun: true,
      problems: [],
      source: "aesthetic_record",
      rows: [
        // Another Jane Smith: her phone and email aren't any RevOS patient's.
        row(2, { phone: "5559998888", email: "other@example.test", note: "other Jane's chart" }),
        row(3, { phone: null, email: "other@example.test" }),
        // The phone is Jane's but the email is Kim's: skipped.
        row(4, { phone: "5551112222", email: "kim@example.test" }),
        // No phone, no email: a name match is imported but listed for checking.
        row(5, { phone: null, email: null }),
      ],
    },
    actor,
  );
  assert.equal(res.created, 1);
  assert.deepEqual(res.report.map((r) => [r.row, r.code, r.id ?? null]), [
    [2, "no_patient", null],
    [3, "no_patient", null],
    [4, "patient_mismatch", "cust-jane"],
    [5, "matched_by_name", "cust-jane"],
  ]);
  assert.equal(res.flagged, 4);
});

test("undo removes exactly what the import made, once, and only for its own clinic", async () => {
  mock.method(prisma.sheetImport, "findUnique", async () => ({ id: "imp-1", kind: "consults_booked", clinicId: "clinic-a", status: "done" }));
  const del = mock.method(prisma.consultBooking, "deleteMany", async () => ({ count: 4 }));
  const upd = mock.method(prisma.sheetImport, "update", async () => ({}));
  assert.deepEqual(await undoSheetImport("imp-1", { clinicId: "clinic-a" }, actor), { ok: true, removed: 4 });
  assert.deepEqual(del.mock.calls[0].arguments[0], { where: { importId: "imp-1" } });
  assert.equal((upd.mock.calls[0].arguments[0]!.data as { status: string }).status, "undone");
  assert.equal(audits.at(-1), "sheet_import.undo");
  const other = await undoSheetImport("imp-1", { clinicId: "clinic-b" }, actor);
  assert.deepEqual(other, { ok: false, status: 404, error: "That import wasn't found." });
  mock.method(prisma.sheetImport, "findUnique", async () => ({ id: "imp-1", kind: "flash_history", clinicId: "clinic-a", status: "undone" }));
  assert.equal((await undoSheetImport("imp-1", { clinicId: "clinic-a" }, actor)).ok, false);
});
