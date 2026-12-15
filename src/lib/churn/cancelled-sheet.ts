/**
 * Reading a program revenue workbook's Cancelled tab in the browser: find the
 * header row and the columns the import needs, and turn each filled-in row
 * into the small record the server matches (src/lib/churn/cancelled-import.ts).
 * Isomorphic and pure, so it's unit-tested with made-up rows.
 *
 * The tab's columns (Dec 2026): Patient Name, Week, Month, Date, …, RevOS,
 * Care Credit / Cash / PatientNow, …, Reason, In writing?, Accounting.
 */
import { cellText, type Cell, type Grid } from "../call-center/import";

export type SheetRow = {
  row: number;
  name: string;
  saleDay: string | null;
  downPaymentCents: number | null;
  reason: string;
  writtenOn: string | null;
  accounting: string;
};

const COLUMNS = {
  name: /^(patient( name)?|client( name)?|name)$/i,
  date: /^(date|sale date|date sold)$/i,
  revos: /^revos$/i,
  reason: /^reason$/i,
  written: /in writing/i,
  accounting: /^accounting$/i,
} as const;
type Column = keyof typeof COLUMNS;
/** Without these the tab can't be imported. */
const REQUIRED: Column[] = ["name", "reason"];
export const COLUMN_LABEL: Record<Column, string> = {
  name: "Patient Name",
  date: "Date",
  revos: "RevOS",
  reason: "Reason",
  written: "In writing?",
  accounting: "Accounting",
};

/** A cell as a calendar day: Excel dates, "2026-12-03" or "12/3/2026". */
export function cellDay(v: Cell): string | null {
  const t = cellText(v);
  if (!t) return null;
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(t);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/.exec(t);
  if (us) {
    const year = us[3].length === 2 ? `20${us[3]}` : us[3];
    return `${year}-${us[1].padStart(2, "0")}-${us[2].padStart(2, "0")}`;
  }
  return null;
}

/** "$1,500" or 1500 → 150000 cents; anything else null. */
export function cellCents(v: Cell): number | null {
  if (typeof v === "number") return Number.isFinite(v) && v >= 0 ? Math.round(v * 100) : null;
  const t = cellText(v).replace(/[$,\s]/g, "");
  if (!t || !/^\d+(\.\d+)?$/.test(t)) return null;
  return Math.round(Number(t) * 100);
}

/** The header row (0-based): the first of the top 20 rows with a Reason column and a name column. */
export function findHeaderRow(rows: Grid): number {
  for (let r = 0; r < Math.min(rows.length, 20); r++) {
    const texts = (rows[r] ?? []).map((c) => cellText(c));
    if (texts.some((t) => COLUMNS.reason.test(t)) && texts.some((t) => COLUMNS.name.test(t))) return r;
  }
  return -1;
}

export function readCancelledSheet(rows: Grid):
  | { ok: true; rows: SheetRow[]; headerRow: number }
  | { ok: false; missing: string[] } {
  const header = findHeaderRow(rows);
  if (header < 0) return { ok: false, missing: REQUIRED.map((c) => COLUMN_LABEL[c]) };
  const titles = (rows[header] ?? []).map((c) => cellText(c));
  const col = {} as Record<Column, number>;
  for (const key of Object.keys(COLUMNS) as Column[]) col[key] = titles.findIndex((t) => COLUMNS[key].test(t));
  const missing = REQUIRED.filter((c) => col[c] < 0).map((c) => COLUMN_LABEL[c]);
  if (missing.length) return { ok: false, missing };
  const at = (row: Cell[], c: Column) => (col[c] >= 0 ? row[col[c]] : null);

  const out: SheetRow[] = [];
  for (let r = header + 1; r < rows.length; r++) {
    const row = rows[r] ?? [];
    const name = cellText(at(row, "name")).slice(0, 160);
    if (!name) continue;
    out.push({
      row: r + 1,
      name,
      saleDay: cellDay(at(row, "date")),
      downPaymentCents: cellCents(at(row, "revos")),
      reason: cellText(at(row, "reason")).slice(0, 120),
      writtenOn: cellDay(at(row, "written")),
      accounting: cellText(at(row, "accounting")).slice(0, 120),
    });
  }
  return { ok: true, rows: out, headerRow: header };
}
