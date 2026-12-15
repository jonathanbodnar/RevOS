/**
 * The past-records importers on a clinic's Sheets tab
 * (src/lib/schedule/sheet-import-server.ts writes them). Pure and isomorphic:
 * the browser reads the file, picks the columns and sends normalized rows;
 * the server checks every row again with the schemas below.
 *
 *  - consults_booked: the Consults Booked sheet (fed by the call center's
 *    Consults form). Each row is a consult booked for a lead, with who booked
 *    it. Becomes ConsultBooking rows on the clinic's leads.
 *  - flash_history: the Daily Flash Sheet (fed by the implementors' Daily
 *    Flash form). One row per consult, or one row of totals per day. Becomes
 *    past FlashReports, so close ratios and the anomaly checks cover them.
 *  - clinic_notes: an Aesthetic Record (or other CRM) notes export. Becomes
 *    read-only clinic notes on the patient's Notes tab.
 *
 * Neither the Consults Booked sheet nor the Daily Flash Sheet was available
 * as a file (both are Google Sheets behind a sign-in), so their columns are
 * guessed from the forms' fields and every column can be picked by hand.
 */
import { z } from "zod";
import { cellText, parseDateCell, parseEmail, parsePhone, splitName, type Cell } from "../call-center/import";
import { FLASH_METHODS, FLASH_STATUSES, type FlashMethod, type FlashStatus } from "../flash/report";

export const SHEET_KINDS = ["consults_booked", "flash_history", "clinic_notes"] as const;
export type SheetKind = (typeof SHEET_KINDS)[number];

export function isSheetKind(v: unknown): v is SheetKind {
  return typeof v === "string" && (SHEET_KINDS as readonly string[]).includes(v);
}

export const SHEET_KIND_LABEL: Record<SheetKind | "team_schedule", string> = {
  team_schedule: "Team schedule",
  consults_booked: "Consults Booked",
  flash_history: "Daily Flash history",
  clinic_notes: "Clinic notes export",
};

/** Rows per import request (one request per import). */
export const MAX_SHEET_ROWS = 5000;
/** A note longer than this is cut. */
export const MAX_NOTE = 4000;

export type FieldDef = { key: string; label: string; required?: boolean; help?: string; guess: RegExp };

export const SHEET_FIELDS: Record<SheetKind, FieldDef[]> = {
  consults_booked: [
    { key: "phone", label: "Phone", required: true, guess: /phone|mobile|cell/i },
    { key: "appt", label: "Consult date", required: true, help: "The consult's date, with its time if the same column has it.", guess: /consult|appointment|appt|booked for|visit date|date of/i },
    { key: "apptTime", label: "Consult time", help: "Only if the time is in its own column.", guess: /^(consult |appointment |appt )?time$/i },
    { key: "name", label: "Patient name", help: "A full name in one column.", guess: /^(patient|client|customer|guest|lead)( full)? name$|^name$|^patient$|^client$/i },
    { key: "firstName", label: "First name", guess: /first/i },
    { key: "lastName", label: "Last name", guess: /last/i },
    { key: "email", label: "Email", guess: /e-?mail/i },
    { key: "bookedBy", label: "Booked by", guess: /booked by|caller|agent|your name|setter|scheduler|rep\b/i },
    { key: "bookedAt", label: "Booked on", help: "The form's timestamp.", guess: /timestamp|booked on|date booked|submitted/i },
    { key: "clinic", label: "Clinic", help: "Rows for other clinics are skipped.", guess: /clinic|location|office/i },
  ],
  flash_history: [
    { key: "day", label: "Consult date", required: true, guess: /^date$|consult date|day|report date/i },
    { key: "implementor", label: "Implementor", required: true, guess: /implement|your name|^name$|rep\b|staff/i },
    { key: "status", label: "Result", help: "Sold, Not sold, NQ or Push. Leave empty for a sheet of daily totals.", guess: /status|result|outcome/i },
    { key: "patient", label: "Patient name", help: "First name and last initial, or a full name.", guess: /patient|client|guest|consult name|first name, last/i },
    { key: "time", label: "Consult time", guess: /^time$|consult time|appt time/i },
    { key: "downPayment", label: "Down payment", guess: /down ?payment(?! date)|amount|collected/i },
    { key: "downPaymentDay", label: "Down payment date", guess: /down ?payment date|payment date|paid on/i },
    { key: "method", label: "Payment method", guess: /method|paid with|payment type/i },
    { key: "rpa", label: "Signed RPA filed", guess: /rpa|signed/i },
    { key: "clinic", label: "Clinic", help: "Rows for other clinics are skipped.", guess: /clinic|location|office/i },
    { key: "consults", label: "# Consults (totals)", guess: /# ?consults|consults$|total consults/i },
    { key: "sold", label: "Sold (totals)", guess: /^sold$|# ?sold/i },
    { key: "notSold", label: "Not sold (totals)", guess: /not ?sold/i },
    { key: "nq", label: "NQ (totals)", guess: /^nq$|# ?nq|not qualified/i },
    { key: "push", label: "Push (totals)", guess: /^push$|# ?push/i },
  ],
  clinic_notes: [
    { key: "note", label: "Note", required: true, guess: /note|comment|chart|description|treatment notes/i },
    { key: "date", label: "Date", required: true, guess: /date|created|visit|when/i },
    { key: "phone", label: "Phone", guess: /phone|mobile|cell/i },
    { key: "email", label: "Email", guess: /e-?mail/i },
    { key: "name", label: "Patient name", help: "A full name in one column.", guess: /^(patient|client|customer|guest)( full)? name$|^name$|^patient$|^client$/i },
    { key: "firstName", label: "First name", guess: /first/i },
    { key: "lastName", label: "Last name", guess: /last/i },
    { key: "author", label: "Written by", guess: /provider|author|staff|by|employee|clinician/i },
  ],
};

export type ColumnPick = Record<string, number>;

/** Guess each field's column from the titles; each column is used once. */
export function guessSheetColumns(kind: SheetKind, headers: string[]): ColumnPick {
  const taken = new Set<number>();
  const out: ColumnPick = {};
  for (const f of SHEET_FIELDS[kind]) {
    const i = headers.findIndex((h, idx) => !taken.has(idx) && h.trim() !== "" && f.guess.test(h.trim()));
    if (i >= 0) {
      out[f.key] = i;
      taken.add(i);
    }
  }
  return out;
}

/** The fields still missing before an import can run. */
export function missingFields(kind: SheetKind, pick: ColumnPick): string[] {
  const missing = SHEET_FIELDS[kind].filter((f) => f.required && pick[f.key] === undefined).map((f) => f.label);
  if (kind === "consults_booked" || kind === "clinic_notes") {
    // A patient has to be found by something.
    const has = ["phone", "email", "name", "firstName"].some((k) => pick[k] !== undefined);
    if (!has && kind === "clinic_notes") missing.push("Phone, email or patient name");
  }
  if (kind === "flash_history" && pick.status === undefined && pick.sold === undefined) {
    missing.push("Result (or Sold totals)");
  }
  return missing;
}

// ── Cell readers ─────────────────────────────────────────────────────────────

function text(v: Cell, max = 120): string | null {
  const t = cellText(v);
  return t ? t.slice(0, max) : null;
}

function multiline(v: Cell, max = MAX_NOTE): string | null {
  if (typeof v !== "string") return text(v, max);
  const t = v
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.replace(/[ \t]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return t ? t.slice(0, max) : null;
}

/** "$1,500.00" → 150000 cents; null when there's no amount. */
export function parseMoneyCents(v: Cell): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return Math.round(v * 100);
  const s = cellText(v).replace(/[$,\s]/g, "");
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
  const cents = Math.round(Number(s) * 100);
  return cents >= 0 && cents <= 10_000_000 ? cents : null;
}

export function parseFlashStatus(v: Cell): FlashStatus | null {
  const s = cellText(v).toLowerCase().replace(/[^a-z ]/g, " ").replace(/\s+/g, " ").trim();
  if (!s) return null;
  if (/^(not sold|no sale|unsold|didn t buy|did not buy|lost|declined|no)$/.test(s) || s.startsWith("not sold")) return "not_sold";
  if (/^(nq|not qualified|dnq|unqualified)/.test(s)) return "nq";
  if (s.startsWith("push") || s === "no card" || s === "pushed") return "push";
  if (/^(sold|closed|yes|sale|won)/.test(s)) return "sold";
  return null;
}

export function parseFlashMethod(v: Cell): { method: FlashMethod | null; other: string | null } {
  const raw = cellText(v);
  const s = raw.toLowerCase();
  if (!s) return { method: null, other: null };
  if (/care ?credit|\bcc\b care|carecredit/.test(s)) return { method: "care_credit", other: null };
  if (/cherry/.test(s)) return { method: "cherry", other: null };
  if (/patient ?now/.test(s)) return { method: "patientnow", other: null };
  if (/cash|check/.test(s)) return { method: "cash", other: null };
  if (/revos|card|credit|debit|visa|master|amex|\bcc\b/.test(s)) return { method: "revos", other: null };
  return { method: "other", other: raw.slice(0, 60) };
}

function yes(v: Cell): boolean {
  if (typeof v === "boolean") return v;
  return /^(y|yes|true|x|✓|✔|1|filed|signed)$/i.test(cellText(v));
}

function count(v: Cell): number | null {
  const s = cellText(v);
  if (!/^\d{1,3}$/.test(s)) return null;
  return Number(s);
}

/** "Jane D." / "Jane Doe" / "Doe, Jane" → first name and last initial. */
export function splitPatient(v: Cell): { firstName: string | null; lastInitial: string | null } {
  const t = cellText(v);
  if (!t) return { firstName: null, lastInitial: null };
  const { firstName, lastName } = splitName(t);
  const initial = (lastName ?? "").replace(/[^\p{L}]/gu, "").charAt(0).toUpperCase();
  return { firstName: firstName ? firstName.slice(0, 40) : null, lastInitial: initial || null };
}

function hhmm(v: string | null): string | null {
  return v && /^([01]\d|2[0-3]):[0-5]\d$/.test(v) ? v : null;
}

/** A time cell on its own ("2:30 PM", "14:30"). */
export function parseTimeCell(v: Cell): string | null {
  if (v instanceof Date) return parseDateCell(v)?.time ?? null;
  const s = cellText(v).trim();
  const m = /^(\d{1,2})(?::(\d{2}))?\s*([ap])\.?m?\.?$/i.exec(s) ?? /^(\d{1,2}):(\d{2})$/.exec(s);
  if (!m) return null;
  let h = Number(m[1]);
  const min = m[2] ? Number(m[2]) : 0;
  const ap = m[3]?.toLowerCase();
  if (ap === "p" && h < 12) h += 12;
  if (ap === "a" && h === 12) h = 0;
  if (h > 23 || min > 59) return null;
  return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
}

// ── Normalized rows (what the browser sends) ─────────────────────────────────

const dayStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const timeStr = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const short = (max: number) => z.string().trim().min(1).max(max);

export const ConsultRowSchema = z.strictObject({
  row: z.number().int().min(1).max(1_000_000),
  phone: z.string().regex(/^\d{10}$/).nullable(),
  email: z.string().max(200).nullable(),
  firstName: short(60).nullable(),
  lastName: short(60).nullable(),
  apptDay: dayStr,
  apptTime: timeStr.nullable(),
  bookedBy: short(80).nullable(),
  bookedAt: z.string().regex(/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$/).nullable(),
  clinic: short(120).nullable(),
});
export type ConsultRow = z.infer<typeof ConsultRowSchema>;

export const FlashHistoryRowSchema = z.strictObject({
  row: z.number().int().min(1).max(1_000_000),
  day: dayStr,
  implementor: short(80),
  clinic: short(120).nullable(),
  firstName: short(40).nullable(),
  lastInitial: z.string().regex(/^\p{L}$/u).nullable(),
  time: timeStr.nullable(),
  status: z.enum(FLASH_STATUSES).nullable(),
  downPaymentCents: z.number().int().min(0).max(10_000_000).nullable(),
  downPaymentDay: dayStr.nullable(),
  method: z.enum(FLASH_METHODS).nullable(),
  methodOther: short(60).nullable(),
  rpaFiled: z.boolean(),
  /** A row of daily totals instead of one consult. */
  totals: z
    .strictObject({
      consults: z.number().int().min(0).max(200),
      sold: z.number().int().min(0).max(200),
      notSold: z.number().int().min(0).max(200),
      nq: z.number().int().min(0).max(200),
      push: z.number().int().min(0).max(200),
    })
    .nullable(),
});
export type FlashHistoryRow = z.infer<typeof FlashHistoryRowSchema>;

export const NoteRowSchema = z.strictObject({
  row: z.number().int().min(1).max(1_000_000),
  phone: z.string().regex(/^\d{10}$/).nullable(),
  email: z.string().max(200).nullable(),
  firstName: short(60).nullable(),
  lastName: short(60).nullable(),
  day: dayStr,
  time: timeStr.nullable(),
  note: z.string().trim().min(1).max(MAX_NOTE),
  author: short(80).nullable(),
});
export type NoteRow = z.infer<typeof NoteRowSchema>;

export type SheetRow = ConsultRow | FlashHistoryRow | NoteRow;

/** A row the browser couldn't use, by sheet row number. */
export type RowProblem = { row: number; code: "no_phone" | "bad_date" | "no_result" | "no_note" | "no_patient_key" | "no_implementor" };

export type NormalizedSheet<T> = { rows: T[]; problems: RowProblem[] };

function pickCell(r: Cell[], pick: ColumnPick, key: string): Cell {
  const i = pick[key];
  return i === undefined ? null : (r[i] as Cell);
}

function names(r: Cell[], pick: ColumnPick): { firstName: string | null; lastName: string | null } {
  const first = text(pickCell(r, pick, "firstName"), 60);
  const last = text(pickCell(r, pick, "lastName"), 60);
  if (first || last) return { firstName: first, lastName: last };
  const full = text(pickCell(r, pick, "name"), 120);
  if (!full) return { firstName: null, lastName: null };
  const s = splitName(full);
  return { firstName: s.firstName?.slice(0, 60) ?? null, lastName: s.lastName?.slice(0, 60) ?? null };
}

/**
 * Normalize the data rows of a sheet. `firstRow` is the 1-based sheet row of
 * data[0], so problems point at the row the person sees in their sheet.
 */
export function normalizeSheetRows(kind: SheetKind, data: Cell[][], pick: ColumnPick, firstRow: number): NormalizedSheet<SheetRow> {
  const rows: SheetRow[] = [];
  const problems: RowProblem[] = [];
  data.forEach((r, i) => {
    const row = firstRow + i;
    if (!r || r.every((c) => cellText(c as Cell) === "")) return;
    if (kind === "consults_booked") {
      const appt = parseDateCell(pickCell(r, pick, "appt"));
      if (!appt) return problems.push({ row, code: "bad_date" });
      const phone = parsePhone(pickCell(r, pick, "phone"));
      if (!phone) return problems.push({ row, code: "no_phone" });
      const booked = parseDateCell(pickCell(r, pick, "bookedAt"));
      const n = names(r, pick);
      rows.push({
        row,
        phone,
        email: parseEmail(pickCell(r, pick, "email")),
        firstName: n.firstName,
        lastName: n.lastName,
        apptDay: appt.day,
        apptTime: hhmm(appt.time) ?? parseTimeCell(pickCell(r, pick, "apptTime")),
        bookedBy: text(pickCell(r, pick, "bookedBy"), 80),
        bookedAt: booked ? (booked.time ? `${booked.day}T${booked.time}` : booked.day) : null,
        clinic: text(pickCell(r, pick, "clinic")),
      });
    } else if (kind === "flash_history") {
      const day = parseDateCell(pickCell(r, pick, "day"));
      if (!day) return problems.push({ row, code: "bad_date" });
      const implementor = text(pickCell(r, pick, "implementor"), 80);
      if (!implementor) return problems.push({ row, code: "no_implementor" });
      const status = parseFlashStatus(pickCell(r, pick, "status"));
      const totalsCols = ["consults", "sold", "notSold", "nq", "push"].some((k) => pick[k] !== undefined);
      let totals: FlashHistoryRow["totals"] = null;
      if (!status && totalsCols) {
        const sold = count(pickCell(r, pick, "sold")) ?? 0;
        const notSold = count(pickCell(r, pick, "notSold")) ?? 0;
        const nq = count(pickCell(r, pick, "nq")) ?? 0;
        const push = count(pickCell(r, pick, "push")) ?? 0;
        const consults = Math.max(count(pickCell(r, pick, "consults")) ?? 0, sold + notSold + nq + push);
        if (consults > 0) totals = { consults, sold, notSold, nq, push };
      }
      if (!status && !totals) return problems.push({ row, code: "no_result" });
      const patient = splitPatient(pickCell(r, pick, "patient"));
      const pay = status === "sold" ? parseMoneyCents(pickCell(r, pick, "downPayment")) : null;
      const payDay = status === "sold" ? parseDateCell(pickCell(r, pick, "downPaymentDay")) : null;
      const method = status === "sold" ? parseFlashMethod(pickCell(r, pick, "method")) : { method: null, other: null };
      const time = parseTimeCell(pickCell(r, pick, "time")) ?? hhmm(day.time);
      rows.push({
        row,
        day: day.day,
        implementor,
        clinic: text(pickCell(r, pick, "clinic")),
        firstName: totals ? null : patient.firstName,
        lastInitial: totals ? null : patient.lastInitial,
        time: totals ? null : time,
        status: totals ? null : status,
        downPaymentCents: pay,
        downPaymentDay: payDay?.day ?? (status === "sold" ? day.day : null),
        method: method.method,
        methodOther: method.other,
        rpaFiled: status === "sold" ? yes(pickCell(r, pick, "rpa")) : false,
        totals,
      });
    } else {
      const note = multiline(pickCell(r, pick, "note"));
      if (!note) return problems.push({ row, code: "no_note" });
      const date = parseDateCell(pickCell(r, pick, "date"));
      if (!date) return problems.push({ row, code: "bad_date" });
      const n = names(r, pick);
      const phone = parsePhone(pickCell(r, pick, "phone"));
      const email = parseEmail(pickCell(r, pick, "email"));
      if (!phone && !email && !n.firstName) return problems.push({ row, code: "no_patient_key" });
      rows.push({
        row,
        phone,
        email,
        firstName: n.firstName,
        lastName: n.lastName,
        day: date.day,
        time: hhmm(date.time),
        note,
        author: text(pickCell(r, pick, "author"), 80),
      });
    }
  });
  return { rows, problems };
}

/** What a server-side match report line says, by code. Row numbers only; no names. */
export const REPORT_CODE_LABEL: Record<string, string> = {
  // browser
  no_phone: "No usable phone number",
  bad_date: "No date the importer could read",
  no_result: "No result (Sold, Not sold, NQ or Push)",
  no_note: "Empty note",
  no_patient_key: "No phone, email or name to find the patient by",
  no_implementor: "No implementor name",
  // team schedule
  no_date: "No date in the first column; skipped",
  unknown_name: "Not matched to anyone in RevOS (kept as a note)",
  tentative_from_here: "Rows below this are marked tentative",
  // consults booked
  no_lead: "No lead with this phone or email at this clinic",
  other_clinic: "For another clinic; skipped",
  already_there: "Already in RevOS; skipped",
  // flash history
  no_login: "No implementor login with this name; add one in Admin → Users, then import again",
  ambiguous_login: "More than one login with this name",
  already_in_revos: "This implementor already has a report for this day; skipped",
  sale_no_patient: "Sold, but no patient in RevOS matches the name",
  sale_no_payment: "Sold, but RevOS has no payment for it near that date",
  sale_matched: "Sold and matched to a RevOS payment",
  sale_outside: "Sold and paid outside RevOS",
  // clinic notes
  no_patient: "No patient at this clinic matches",
  ambiguous_patient: "More than one patient matches",
  patient_mismatch: "The phone matches a patient but the email is someone else's; skipped",
  matched_by_name: "No phone or email in the row; matched by name only (check it)",
  future_day: "Today or a future day; a flash report can only be imported for a past day",
};
