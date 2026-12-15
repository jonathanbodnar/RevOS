/**
 * Lisa's program revenue workbook (one per clinic), read into rows RevOS can
 * match: the Members and Payout tabs (one row per sale: name, date, what came
 * through RevOS, what the clinic collected itself, the $250 RMR and its start,
 * the implementer, the check) and the Invoices tab. Pure: the server matches
 * the rows to patients, charges and plans (workbook-server.ts).
 *
 * The tabs are found by name and their columns by header text, so a moved
 * column still reads. Only the shape is assumed, never the data.
 */
import { cellText, parseDateCell, type Cell } from "../call-center/import";
import type { Day } from "../call-center/time";
import { isOutsideMethod, type OutsideMethod } from "./rules";

export const MAX_SHEET_ROWS = 5_000;
export const MAX_SHEET_COLS = 60;

export type WorkbookSheet = { name: string; rows: Cell[][] };

export type WorkbookSale = {
  sheet: string;
  /** 1-based row in the sheet, for the match report. */
  row: number;
  name: string;
  date: Day;
  /** Paid through RevOS (the price, without the card fee). */
  revosCents: number;
  /** Collected by the clinic (Care Credit, cash, Cherry, PatientNow). */
  outsideCents: number;
  outsideMethod: OutsideMethod | "care_credit";
  rmrCents: number;
  paymentStart: Day | null;
  implementer: string | null;
  checkCents: number | null;
  /** The Payout tab's section ("10/2-10/25 …") the row sits under. */
  section: string | null;
};

export type WorkbookInvoice = {
  row: number;
  type: string | null;
  date: Day | null;
  number: string;
  dueCents: number;
  paidCents: number;
  notes: string | null;
};

export type WorkbookCheck = { section: string; first: Day | null; last: Day | null; totalCents: number; lines: number };

export type ParsedWorkbook = {
  sales: WorkbookSale[];
  invoices: WorkbookInvoice[];
  checks: WorkbookCheck[];
  skipped: { sheet: string; row: number; reason: string }[];
  /** Tabs found, for the preview ("Members", "Payout", "Invoices"). */
  tabs: string[];
};

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** Money in dollars ("1500", "$1,500.00", "(890)", -890) → cents. */
export function moneyCell(v: Cell): number | null {
  if (v == null || typeof v === "boolean" || v instanceof Date) return null;
  let s = String(v).trim();
  if (!s || /^#/.test(s)) return null; // #REF!, #N/A
  let sign = 1;
  if (/^\(.*\)$/.test(s)) {
    sign = -1;
    s = s.slice(1, -1);
  }
  s = s.replace(/[$,\s]/g, "");
  if (s.startsWith("-")) {
    sign *= -1;
    s = s.slice(1);
  }
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  return sign * Math.round(Number(s) * 100);
}

const dayCell = (v: Cell): Day | null => parseDateCell(v)?.day ?? null;

/** "Care Credit", "cc", "cash", "Cherry", "Patient Now" … → a method. */
export function methodFrom(...texts: (string | null | undefined)[]): OutsideMethod | "care_credit" | null {
  for (const t of texts) {
    const s = norm(t ?? "");
    if (!s) continue;
    if (/\bcare ?credit\b|^cc$/.test(s)) return "care_credit";
    if (/\bcherry\b/.test(s)) return "cherry";
    if (/\bpatient ?now\b/.test(s)) return "patientnow";
    if (/\bcash\b/.test(s)) return "cash";
    const word = s.replace(/\s+/g, "");
    if (isOutsideMethod(word)) return word;
  }
  return null;
}

function findSheet(sheets: WorkbookSheet[], name: string): WorkbookSheet | null {
  return sheets.find((s) => norm(s.name) === name) ?? null;
}

/** The header row (first 10 rows): the one with the most known labels. */
function headerIndex(rows: Cell[][], labels: string[]): number {
  let best = -1;
  let bestHits = 1;
  for (let i = 0; i < Math.min(rows.length, 10); i++) {
    const cells = new Set(rows[i].map((c) => norm(cellText(c))));
    const hits = labels.filter((l) => cells.has(l)).length;
    if (hits > bestHits) {
      best = i;
      bestHits = hits;
    }
  }
  return best;
}

/** Column of the first header matching `test`. */
function col(header: Cell[], test: (h: string) => boolean): number {
  return header.findIndex((c) => test(norm(cellText(c))));
}

const SALE_LABELS = ["patient name", "date", "revos", "rmr", "implementer", "payment start"];

function readSales(sheet: WorkbookSheet, out: ParsedWorkbook) {
  const rows = sheet.rows.slice(0, MAX_SHEET_ROWS + 10);
  const hi = headerIndex(rows, SALE_LABELS);
  if (hi < 0) {
    out.skipped.push({ sheet: sheet.name, row: 1, reason: "No header row with Patient Name, Date and RevOS." });
    return;
  }
  const h = rows[hi];
  const c = {
    name: col(h, (x) => x === "patient name" || x === "name" || x === "patient"),
    date: col(h, (x) => x === "date"),
    method: col(h, (x) => x === "method"),
    revos: col(h, (x) => x === "revos"),
    outside: col(h, (x) => x.startsWith("care credit")),
    rmr: col(h, (x) => x === "rmr"),
    start: col(h, (x) => x === "payment start"),
    implementer: col(h, (x) => x === "implementer" || x === "implementor"),
    notes: col(h, (x) => x === "notes"),
    check: col(h, (x) => x === "check"),
  };
  if (c.name < 0 || c.date < 0 || (c.revos < 0 && c.outside < 0)) {
    out.skipped.push({ sheet: sheet.name, row: hi + 1, reason: "Missing the Patient Name, Date or RevOS column." });
    return;
  }
  const at = (r: Cell[], i: number): Cell => (i >= 0 ? r[i] : null);
  let section: string | null = null;
  for (let i = hi + 1; i < rows.length; i++) {
    const r = rows[i] ?? [];
    const filled = r.filter((x) => cellText(x) !== "");
    if (filled.length === 0) continue;
    const name = cellText(at(r, c.name));
    // A section label alone in the first column ("10/2-10/25 Payout").
    if (filled.length === 1 && name && !dayCell(at(r, c.date))) {
      section = name.slice(0, 80);
      continue;
    }
    const date = dayCell(at(r, c.date));
    const revos = moneyCell(at(r, c.revos)) ?? 0;
    const outside = moneyCell(at(r, c.outside)) ?? 0;
    if (!name) continue; // totals rows
    if (!date || (revos <= 0 && outside <= 0)) {
      out.skipped.push({ sheet: sheet.name, row: i + 1, reason: !date ? "No sale date." : "No amount in RevOS or the Care Credit / Cash column." });
      continue;
    }
    const methodText = cellText(at(r, c.method));
    out.sales.push({
      sheet: sheet.name,
      row: i + 1,
      name: name.slice(0, 120),
      date,
      revosCents: Math.max(0, revos),
      outsideCents: Math.max(0, outside),
      outsideMethod: methodFrom(methodText, cellText(at(r, c.notes))) ?? "other",
      rmrCents: Math.max(0, moneyCell(at(r, c.rmr)) ?? 0),
      paymentStart: dayCell(at(r, c.start)),
      implementer: cellText(at(r, c.implementer)).slice(0, 120) || null,
      checkCents: c.check >= 0 ? moneyCell(at(r, c.check)) : null,
      section,
    });
  }
}

function readInvoices(sheet: WorkbookSheet, out: ParsedWorkbook) {
  const rows = sheet.rows.slice(0, MAX_SHEET_ROWS + 10);
  const hi = headerIndex(rows, ["type", "date", "invoice", "due", "paid", "remaining"]);
  if (hi < 0) {
    out.skipped.push({ sheet: sheet.name, row: 1, reason: "No header row with Invoice, Due and Paid." });
    return;
  }
  const h = rows[hi];
  const c = {
    type: col(h, (x) => x === "type"),
    date: col(h, (x) => x === "date"),
    number: col(h, (x) => x === "invoice" || x === "invoice number" || x === "invoice #"),
    due: col(h, (x) => x === "due" || x === "amount"),
    paid: col(h, (x) => x === "paid"),
    notes: col(h, (x) => x === "notes" || x === "note"),
  };
  if (c.number < 0 || c.due < 0) {
    out.skipped.push({ sheet: sheet.name, row: hi + 1, reason: "Missing the Invoice or Due column." });
    return;
  }
  for (let i = hi + 1; i < rows.length; i++) {
    const r = rows[i] ?? [];
    const number = cellText(r[c.number]).replace(/^#/, "").slice(0, 40);
    if (!number) continue;
    const due = moneyCell(r[c.due]);
    if (due === null || due <= 0) {
      out.skipped.push({ sheet: sheet.name, row: i + 1, reason: "No amount due." });
      continue;
    }
    out.invoices.push({
      row: i + 1,
      type: c.type >= 0 ? cellText(r[c.type]).slice(0, 60) || null : null,
      date: c.date >= 0 ? dayCell(r[c.date]) : null,
      number,
      dueCents: due,
      paidCents: Math.min(due, Math.max(0, c.paid >= 0 ? moneyCell(r[c.paid]) ?? 0 : 0)),
      notes: c.notes >= 0 ? cellText(r[c.notes]).slice(0, 300) || null : null,
    });
  }
}

/** "10/2-10/25 Payout" with sales in 2026 → 2026-10-02 … 2026-10-25. */
export function sectionRange(label: string, saleDays: Day[]): { first: Day | null; last: Day | null } {
  const m = /(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\s*[-–]\s*(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?/.exec(label);
  if (!m) return { first: null, last: null };
  const years = saleDays.map((d) => Number(d.slice(0, 4))).sort();
  const fallbackYear = years.length ? years[years.length - 1] : null;
  const yr = (s: string | undefined) => (s ? (s.length === 2 ? 2000 + Number(s) : Number(s)) : fallbackYear);
  const pad = (n: number) => String(n).padStart(2, "0");
  const y1 = yr(m[3]);
  let y2 = yr(m[6]) ?? y1;
  if (!y1 || !y2) return { first: null, last: null };
  if (!m[6] && Number(m[4]) < Number(m[1])) y2 = y1 + 1; // 12/16-1/14
  return { first: `${y1}-${pad(Number(m[1]))}-${pad(Number(m[2]))}`, last: `${y2}-${pad(Number(m[4]))}-${pad(Number(m[5]))}` };
}

/** A sale's identity across tabs (Members and Payout list the same sales). */
export const saleKey = (s: Pick<WorkbookSale, "name" | "date" | "revosCents" | "outsideCents">) =>
  `${norm(s.name)}|${s.date}|${s.revosCents}|${s.outsideCents}`;

export function parseWorkbook(sheets: WorkbookSheet[]): ParsedWorkbook {
  const out: ParsedWorkbook = { sales: [], invoices: [], checks: [], skipped: [], tabs: [] };
  // Payout first: its rows carry the check, so they win over the same sale on Members.
  for (const tab of ["payout", "members"]) {
    const sheet = findSheet(sheets, tab);
    if (!sheet) continue;
    out.tabs.push(sheet.name);
    readSales(sheet, out);
  }
  const seen = new Set<string>();
  out.sales = out.sales.filter((s) => {
    const k = saleKey(s);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  const inv = findSheet(sheets, "invoices");
  if (inv) {
    out.tabs.push(inv.name);
    readInvoices(inv, out);
  }
  // Past checks: the Payout tab's sections and the sum of their lines' checks.
  const bySection = new Map<string, WorkbookSale[]>();
  for (const s of out.sales) {
    if (!s.section || s.checkCents === null) continue;
    bySection.set(s.section, [...(bySection.get(s.section) ?? []), s]);
  }
  for (const [section, sales] of bySection) {
    const { first, last } = sectionRange(section, sales.map((s) => s.date));
    out.checks.push({ section, first, last, totalCents: sales.reduce((t, s) => t + (s.checkCents ?? 0), 0), lines: sales.length });
  }
  return out;
}

// ── Matching names to patients ──────────────────────────────────────────────

export type PatientRef = { id: string; firstName: string | null; lastName: string | null };

const letters = (s: string | null | undefined) => (s ?? "").toLowerCase().replace(/[^a-z]+/g, " ").trim();

/**
 * Patients a workbook name could be: an exact first + last match, else first
 * name + last initial ("Jane D." or "Jane D"). Several means ambiguous.
 */
export function matchPatients(name: string, patients: PatientRef[]): PatientRef[] {
  const words = letters(name).split(" ").filter(Boolean);
  if (words.length === 0) return [];
  const full = words.join(" ");
  const exact = patients.filter((p) => letters(`${p.firstName ?? ""} ${p.lastName ?? ""}`) === full);
  if (exact.length) return exact;
  // "Doe, Jane"
  if (name.includes(",")) {
    const [last, first] = name.split(",", 2).map(letters);
    const flipped = patients.filter((p) => letters(p.firstName) === first && letters(p.lastName) === last);
    if (flipped.length) return flipped;
  }
  if (words.length === 2 && words[1].length === 1) {
    return patients.filter((p) => letters(p.firstName) === words[0] && letters(p.lastName).startsWith(words[1]));
  }
  return [];
}

/** An implementor by name: exact, else a unique first-name match. */
export function matchImplementor<T extends { id: string; name: string }>(name: string, implementors: T[]): T | null {
  const n = letters(name);
  if (!n) return null;
  const exact = implementors.filter((i) => letters(i.name) === n);
  if (exact.length === 1) return exact[0];
  const first = implementors.filter((i) => letters(i.name).split(" ")[0] === n.split(" ")[0]);
  return first.length === 1 && n.split(" ").length === 1 ? first[0] : null;
}
