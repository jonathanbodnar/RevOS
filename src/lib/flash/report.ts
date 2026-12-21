/**
 * The Daily Flash Report: the paper "RevOS Implementor Daily Flash Report" as
 * data. Pure and isomorphic: the /flash page uses it in the browser for the
 * live totals, the server for Slack, the admin summary and the CSV.
 *
 * The paper's rules, kept here so every screen says the same thing:
 *  - Each consult is Sold, Not sold, NQ (not qualified) or Push (moved to
 *    another day). Consults = every consult with one of those results.
 *  - Close ratio = sold ÷ consults. The goal is 75%+; 50% or less is a problem.
 *  - RMR (the monthly membership) is always $250, always on a card in RevOS,
 *    and starts 30 days after the down payment.
 *  - Names are first name + last initial only.
 */
import { addDays, formatDay, type Day } from "../call-center/time";

/** A calendar day, YYYY-MM-DD. */
export const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export const FLASH_STATUSES = ["sold", "not_sold", "nq", "push"] as const;
export type FlashStatus = (typeof FLASH_STATUSES)[number];
export const FLASH_STATUS_LABEL: Record<FlashStatus, string> = {
  sold: "Sold",
  not_sold: "Not sold",
  nq: "NQ",
  push: "Push",
};
/** What the short labels mean, for help text and the admin view. */
export const FLASH_STATUS_HELP: Record<FlashStatus, string> = {
  sold: "Signed up",
  not_sold: "Came in, didn't buy",
  nq: "Not qualified",
  push: "Moved to another day",
};
export function isFlashStatus(v: unknown): v is FlashStatus {
  return typeof v === "string" && (FLASH_STATUSES as readonly string[]).includes(v);
}

/** How the down payment was paid. The monthly membership is always a card in RevOS. */
/**
 * The down payment's method, as the Program Revenue Stats form lists them
 * (RevOS, Care Credit, Cherry and HSA through the clinic, Cash, Split), plus
 * PatientNow and Other from the paper sheet.
 */
export const FLASH_METHODS = ["revos", "care_credit", "cherry", "hsa", "cash", "split", "patientnow", "other"] as const;
export type FlashMethod = (typeof FLASH_METHODS)[number];
export const FLASH_METHOD_LABEL: Record<FlashMethod, string> = {
  revos: "RevOS",
  care_credit: "Care Credit",
  cherry: "Cherry",
  hsa: "HSA",
  cash: "Cash",
  split: "Split",
  patientnow: "PatientNow",
  other: "Other",
};
/** What the form's picker adds, as the Program Revenue Stats form says it. */
export const FLASH_METHOD_HINT: Partial<Record<FlashMethod, string>> = {
  care_credit: "through the clinic",
  cherry: "through the clinic",
  hsa: "through the clinic",
  cash: "add a note",
  split: "add a note",
};
export function isFlashMethod(v: unknown): v is FlashMethod {
  return typeof v === "string" && (FLASH_METHODS as readonly string[]).includes(v);
}
export function methodLabel(method: string | null | undefined, other?: string | null): string {
  if (!method) return "";
  if (method === "other") return other?.trim() ? `Other: ${other.trim()}` : "Other";
  return isFlashMethod(method) ? FLASH_METHOD_LABEL[method] : method;
}

/** The paper's footnotes. */
export const RMR_CENTS = 25_000;
export const RMR_START_DAYS = 30;
export const CLOSE_GOAL = 0.75;
export const CLOSE_PROBLEM = 0.5;

/** RMR starts 30 days after the down payment. */
export function rmrStartDay(downPaymentDay: Day): Day {
  return addDays(downPaymentDay, RMR_START_DAYS);
}

export type FlashRowLike = {
  status: string | null;
  downPaymentCents: number | null;
  method: string | null;
  rpaFiled?: boolean;
};

export type FlashTotals = {
  consults: number;
  sold: number;
  notSold: number;
  nq: number;
  push: number;
  /** Rows without a result yet (not counted as consults). */
  open: number;
  /** sold ÷ consults, or null with no consults. */
  closeRatio: number | null;
  /** Down payments on Sold rows. */
  downPaymentCents: number;
  byMethod: Record<FlashMethod, number>;
  /** Sold rows without the signed RPA ticked. */
  rpaMissing: number;
};

export function emptyByMethod(): Record<FlashMethod, number> {
  return { revos: 0, care_credit: 0, cherry: 0, hsa: 0, cash: 0, split: 0, patientnow: 0, other: 0 };
}

export function flashTotals(rows: FlashRowLike[]): FlashTotals {
  const t: FlashTotals = {
    consults: 0,
    sold: 0,
    notSold: 0,
    nq: 0,
    push: 0,
    open: 0,
    closeRatio: null,
    downPaymentCents: 0,
    byMethod: emptyByMethod(),
    rpaMissing: 0,
  };
  for (const r of rows) {
    if (!isFlashStatus(r.status)) {
      t.open++;
      continue;
    }
    t.consults++;
    if (r.status === "sold") {
      t.sold++;
      const cents = r.downPaymentCents ?? 0;
      t.downPaymentCents += cents;
      if (isFlashMethod(r.method)) t.byMethod[r.method] += cents;
      if (r.rpaFiled === false) t.rpaMissing++;
    } else if (r.status === "not_sold") t.notSold++;
    else if (r.status === "nq") t.nq++;
    else t.push++;
  }
  t.closeRatio = t.consults ? t.sold / t.consults : null;
  return t;
}

/** Add totals together (admin summaries). */
export function addTotals(a: FlashTotals, b: FlashTotals): FlashTotals {
  const byMethod = emptyByMethod();
  for (const m of FLASH_METHODS) byMethod[m] = a.byMethod[m] + b.byMethod[m];
  const consults = a.consults + b.consults;
  const sold = a.sold + b.sold;
  return {
    consults,
    sold,
    notSold: a.notSold + b.notSold,
    nq: a.nq + b.nq,
    push: a.push + b.push,
    open: a.open + b.open,
    closeRatio: consults ? sold / consults : null,
    downPaymentCents: a.downPaymentCents + b.downPaymentCents,
    byMethod,
    rpaMissing: a.rpaMissing + b.rpaMissing,
  };
}

export type CloseTone = "good" | "warn" | "bad" | "none";

/** Green at the 75% goal or better, red at 50% or less, amber between. */
export function closeTone(ratio: number | null): CloseTone {
  if (ratio === null) return "none";
  if (ratio >= CLOSE_GOAL) return "good";
  if (ratio <= CLOSE_PROBLEM) return "bad";
  return "warn";
}

/** Tailwind classes per tone (text and a soft background). */
export const CLOSE_TONE_CLASS: Record<CloseTone, string> = {
  good: "text-emerald-700 bg-emerald-50 border-emerald-200",
  warn: "text-amber-800 bg-amber-50 border-amber-200",
  bad: "text-red-700 bg-red-50 border-red-200",
  none: "text-ink-muted bg-surface-base border-line",
};

export function formatRatio(ratio: number | null): string {
  return ratio === null ? "—" : `${Math.round(ratio * 100)}%`;
}

function money(cents: number): string {
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(cents / 100);
}

// ── Names ────────────────────────────────────────────────────────────────

/** A first name as stored: trimmed, single spaces, at most 40 characters. */
export function cleanFirstName(v: string | null | undefined): string {
  return String(v ?? "").replace(/\s+/g, " ").trim().slice(0, 40);
}

/** The last initial as stored: the first letter, upper case ("" if none). */
export function cleanInitial(v: string | null | undefined): string {
  const m = /\p{L}/u.exec(String(v ?? ""));
  return m ? m[0].toUpperCase() : "";
}

/** "Jane D." */
export function consultName(r: { firstName: string; lastInitial: string }): string {
  const first = r.firstName.trim() || "(no name)";
  return r.lastInitial ? `${first} ${r.lastInitial}.` : first;
}

/** "14:30" → "2:30 PM". */
export function timeLabel(time: string | null | undefined): string {
  const m = /^(\d{2}):(\d{2})$/.exec(time ?? "");
  if (!m) return "";
  const h = Number(m[1]);
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${m[2]} ${h < 12 ? "AM" : "PM"}`;
}

// ── Submit checks ────────────────────────────────────────────────────────

export type SubmitRow = FlashRowLike & {
  firstName: string;
  lastInitial: string;
  methodOther?: string | null;
};

/**
 * What still needs filling in before a report can be submitted, in plain
 * words for the person filling it in (these name the consult, so they are
 * shown on the page only, never logged).
 */
export function submitProblems(rows: SubmitRow[]): string[] {
  const out: string[] = [];
  rows.forEach((r, i) => {
    const who = r.firstName.trim() ? consultName(r) : `Consult ${i + 1}`;
    if (!r.firstName.trim()) out.push(`${who}: add the first name.`);
    if (r.status !== "sold") return;
    if (r.downPaymentCents === null || r.downPaymentCents === undefined) out.push(`${who}: add the down payment.`);
    if (!isFlashMethod(r.method)) out.push(`${who}: pick how the down payment was paid.`);
    else if (r.method === "other" && !r.methodOther?.trim()) out.push(`${who}: say what "Other" payment it was.`);
  });
  return out;
}

// ── Slack ────────────────────────────────────────────────────────────────

/** Slack's three reserved characters. */
function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export type FlashSlackInput = {
  clinicName: string;
  implementorName: string;
  day: Day;
  totals: FlashTotals;
  url: string;
  /** Submitted before (a same-day correction). */
  corrected: boolean;
};

/**
 * The Slack post for a submitted report. Counts, money, the clinic and the
 * implementor (staff) only: never a patient's name or initial, and never the
 * notes (free text that may name someone). The paper photo had names; this
 * stops that.
 */
export function flashSlackText(r: FlashSlackInput): string {
  const t = r.totals;
  const lines: string[] = [];
  lines.push(`*Daily flash${r.corrected ? " (corrected)" : ""} · ${esc(r.clinicName)} · ${formatDay(r.day)}*`);
  lines.push(`Implementor: ${esc(r.implementorName)}`);
  lines.push(`Consults: ${t.consults} · Sold ${t.sold} · Not sold ${t.notSold} · NQ ${t.nq} · Push ${t.push}`);
  lines.push(`Close ratio: ${formatRatio(t.closeRatio)} (goal 75%+)`);
  if (t.sold) {
    const parts = FLASH_METHODS.filter((m) => t.byMethod[m] > 0).map((m) => `${FLASH_METHOD_LABEL[m]} ${money(t.byMethod[m])}`);
    lines.push(`Down payments: ${money(t.downPaymentCents)}${parts.length ? ` (${parts.join(" · ")})` : ""}`);
  }
  if (t.rpaMissing) lines.push(`Signed RPA not filed yet: ${t.rpaMissing}`);
  lines.push(`<${r.url}|Open the report in RevOS>`);
  return lines.join("\n");
}

// ── CSV ──────────────────────────────────────────────────────────────────

export const FLASH_CSV_HEADERS = [
  "Day",
  "Clinic",
  "Implementor",
  "Filled in by",
  "Submitted",
  "First name",
  "Last initial",
  "Time",
  "Status",
  "Down payment",
  "Down payment date",
  "Method",
  "Signed RPA filed",
  "RMR",
  "RMR start",
];

export type FlashCsvConsult = {
  day: Day;
  clinicName: string;
  implementorName: string;
  filledBy: string;
  submitted: boolean;
  firstName: string;
  lastInitial: string;
  time: string | null;
  status: string | null;
  downPaymentCents: number | null;
  downPaymentDay: string | null;
  method: string | null;
  methodOther: string | null;
  rpaFiled: boolean;
};

/** One CSV row per consult (first name + last initial, as on the paper). */
export function flashCsvRows(rows: FlashCsvConsult[]): (string | number | null)[][] {
  return rows.map((r) => {
    const sold = r.status === "sold";
    const dpDay = sold ? (r.downPaymentDay ?? r.day) : null;
    return [
      r.day,
      r.clinicName,
      r.implementorName,
      r.filledBy,
      r.submitted ? "yes" : "draft",
      r.firstName,
      r.lastInitial,
      r.time ?? "",
      isFlashStatus(r.status) ? FLASH_STATUS_LABEL[r.status] : "",
      sold && r.downPaymentCents !== null ? (r.downPaymentCents / 100).toFixed(2) : "",
      dpDay ?? "",
      sold ? methodLabel(r.method, r.methodOther) : "",
      sold ? (r.rpaFiled ? "yes" : "no") : "",
      sold ? (RMR_CENTS / 100).toFixed(2) : "",
      dpDay ? rmrStartDay(dpDay) : "",
    ];
  });
}

// ── Monthly summary ──────────────────────────────────────────────────────

export type SummaryInput = {
  day: Day;
  key: string;
  name: string;
  totals: FlashTotals;
};

export type SummaryRow = { month: string; key: string; name: string; reports: number; totals: FlashTotals };

/** Reports added up per month and key (an implementor or a clinic), newest month first. */
export function summarizeByMonth(items: SummaryInput[]): SummaryRow[] {
  const map = new Map<string, SummaryRow>();
  for (const it of items) {
    const month = it.day.slice(0, 7);
    const k = `${month}|${it.key}`;
    const cur = map.get(k);
    if (cur) {
      cur.reports++;
      cur.totals = addTotals(cur.totals, it.totals);
    } else {
      map.set(k, { month, key: it.key, name: it.name, reports: 1, totals: it.totals });
    }
  }
  return [...map.values()].sort((a, b) => (a.month === b.month ? a.name.localeCompare(b.name) : a.month < b.month ? 1 : -1));
}
