/**
 * The past-records importers' columns and rows (made-up rows only).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ConsultRowSchema,
  FlashHistoryRowSchema,
  guessSheetColumns,
  missingFields,
  normalizeSheetRows,
  NoteRowSchema,
  parseFlashMethod,
  parseFlashStatus,
  parseMoneyCents,
  parseTimeCell,
  splitPatient,
} from "./sheet-import";

test("Consults Booked columns are guessed from the form's titles", () => {
  const headers = ["Timestamp", "Your name", "Clinic", "Patient name", "Phone", "Email", "Consult date", "Time"];
  const pick = guessSheetColumns("consults_booked", headers);
  assert.deepEqual(pick, { phone: 4, appt: 6, apptTime: 7, name: 3, email: 5, bookedBy: 1, bookedAt: 0, clinic: 2 });
  assert.deepEqual(missingFields("consults_booked", pick), []);
  assert.deepEqual(missingFields("consults_booked", {}), ["Phone", "Consult date"]);
});

test("Consults Booked rows: phone, consult day and time, who booked it and when", () => {
  const pick = { phone: 0, name: 1, appt: 2, apptTime: 3, bookedBy: 4, bookedAt: 5, clinic: 6 };
  const data = [
    ["(555) 201-0001", "Doe, Jane", "11/13/2026", "2:30 PM", "Caller One", new Date(Date.UTC(2026, 10, 10, 9, 15)), "FBC"],
    ["", "No Phone", "11/14/2026", null, null, null, null],
    ["5552010003", "Sam Lee", "not a date", null, null, null, null],
    [null, null, null, null, null, null, null],
  ];
  const out = normalizeSheetRows("consults_booked", data, pick, 2);
  assert.deepEqual(out.rows, [
    {
      row: 2,
      phone: "5552010001",
      email: null,
      firstName: "Jane",
      lastName: "Doe",
      apptDay: "2026-11-13",
      apptTime: "14:30",
      bookedBy: "Caller One",
      bookedAt: "2026-11-10T09:15",
      clinic: "FBC",
    },
  ]);
  assert.deepEqual(out.problems, [
    { row: 3, code: "no_phone" },
    { row: 4, code: "bad_date" },
  ]);
  assert.ok(ConsultRowSchema.safeParse(out.rows[0]).success);
});

test("flash history: one row per consult, with the sale's payment", () => {
  const headers = ["Date", "Implementer", "Clinic", "Patient", "Time", "Status", "Down Payment", "Down Payment Date", "Method", "Signed RPA"];
  const pick = guessSheetColumns("flash_history", headers);
  assert.deepEqual(pick, { day: 0, implementor: 1, status: 5, patient: 3, time: 4, downPayment: 6, downPaymentDay: 7, method: 8, rpa: 9, clinic: 2 });
  const data = [
    ["10/05/2026", "Imp One", "FBC", "Jane D.", "10:30 AM", "Sold", "$1,500.00", "10/05/2026", "Care Credit", "Yes"],
    ["10/05/2026", "Imp One", "FBC", "Sam Lee", "11:00", "Not sold", "", "", "", ""],
    ["10/05/2026", "Imp One", "FBC", "Al K", null, "maybe", null, null, null, null],
  ];
  const out = normalizeSheetRows("flash_history", data, pick, 2);
  assert.equal(out.rows.length, 2);
  const [sold, notSold] = out.rows as unknown as Record<string, unknown>[];
  assert.deepEqual(
    [sold.firstName, sold.lastInitial, sold.time, sold.status, sold.downPaymentCents, sold.downPaymentDay, sold.method, sold.rpaFiled, sold.totals],
    ["Jane", "D", "10:30", "sold", 150000, "2026-10-05", "care_credit", true, null],
  );
  assert.deepEqual([notSold.status, notSold.downPaymentCents, notSold.method, notSold.rpaFiled], ["not_sold", null, null, false]);
  assert.deepEqual(out.problems, [{ row: 4, code: "no_result" }]);
  for (const r of out.rows) assert.ok(FlashHistoryRowSchema.safeParse(r).success);
});

test("flash history: a sheet of daily totals (no result column) becomes counts", () => {
  const headers = ["Date", "Name", "# Consults", "Sold", "Not Sold", "NQ", "Push"];
  const pick = guessSheetColumns("flash_history", headers);
  assert.equal(pick.status, undefined);
  assert.deepEqual(missingFields("flash_history", pick), []);
  const out = normalizeSheetRows("flash_history", [["10/06/2026", "Imp Two", "5", "3", "1", "0", "1"]], pick, 2);
  const row = out.rows[0] as unknown as Record<string, unknown>;
  assert.deepEqual(row.totals, { consults: 5, sold: 3, notSold: 1, nq: 0, push: 1 });
  assert.equal(row.status, null);
  assert.ok(FlashHistoryRowSchema.safeParse(row).success);
});

test("clinic notes export rows: patient keys, date, multi-line note, author", () => {
  const headers = ["Client Name", "Mobile", "Email", "Date", "Provider", "Notes"];
  const pick = guessSheetColumns("clinic_notes", headers);
  assert.deepEqual(pick, { note: 5, date: 3, phone: 1, email: 2, name: 0, author: 4 });
  const data = [
    ["Jane Doe", "555-201-0001", "JANE@EXAMPLE.TEST", "2026-10-02 3:15 PM", "Provider A", "Line one\r\n\r\n\r\nLine   two"],
    ["Sam Lee", "", "", "2026-10-03", "", ""],
    ["", "", "", "2026-10-03", "", "Orphan note"],
  ];
  const out = normalizeSheetRows("clinic_notes", data, pick, 2);
  assert.equal(out.rows.length, 1);
  const r = out.rows[0] as unknown as Record<string, unknown>;
  assert.deepEqual([r.phone, r.email, r.firstName, r.lastName, r.day, r.time, r.note, r.author], [
    "5552010001",
    "jane@example.test",
    "Jane",
    "Doe",
    "2026-10-02",
    "15:15",
    "Line one\n\nLine two",
    "Provider A",
  ]);
  assert.deepEqual(out.problems, [
    { row: 3, code: "no_note" },
    { row: 4, code: "no_patient_key" },
  ]);
  assert.ok(NoteRowSchema.safeParse(r).success);
});

test("cell readers: results, methods, money, times and patient names", () => {
  assert.equal(parseFlashStatus("SOLD"), "sold");
  assert.equal(parseFlashStatus("Not Sold"), "not_sold");
  assert.equal(parseFlashStatus("NQ"), "nq");
  assert.equal(parseFlashStatus("Push"), "push");
  assert.equal(parseFlashStatus("tbd"), null);
  assert.deepEqual(parseFlashMethod("RevOS card"), { method: "revos", other: null });
  assert.deepEqual(parseFlashMethod("CareCredit"), { method: "care_credit", other: null });
  assert.deepEqual(parseFlashMethod("Cherry"), { method: "cherry", other: null });
  assert.deepEqual(parseFlashMethod("PatientNow"), { method: "patientnow", other: null });
  assert.deepEqual(parseFlashMethod("Zelle"), { method: "other", other: "Zelle" });
  assert.equal(parseMoneyCents("$1,500"), 150000);
  assert.equal(parseMoneyCents(250.5), 25050);
  assert.equal(parseMoneyCents("n/a"), null);
  assert.equal(parseTimeCell("2:30 PM"), "14:30");
  assert.equal(parseTimeCell("12am"), "00:00");
  assert.equal(parseTimeCell("9"), null);
  assert.deepEqual(splitPatient("Jane D."), { firstName: "Jane", lastInitial: "D" });
  assert.deepEqual(splitPatient("Doe, Jane"), { firstName: "Jane", lastInitial: "D" });
  assert.deepEqual(splitPatient("Kim"), { firstName: "Kim", lastInitial: null });
});
