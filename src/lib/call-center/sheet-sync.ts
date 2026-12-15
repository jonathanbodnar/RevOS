/**
 * Google Sheet sync: the pure half (isomorphic, no server imports).
 *
 * Each clinic's call center team keeps a Google Sheet ("Client Marketing
 * Sheet"). The RevOS Apps Script in that sheet (sheet-sync-script.ts) pushes
 * rows people add or edit, and pulls what the desk changed. This file holds
 * the request shapes, the pull cursor, and the small conversions both sides
 * agree on; sheet-sync-server.ts does the database work. See
 * docs/sheet-sync.md.
 */
import { z } from "zod";
import { parseDateCell } from "./import";
import { sameStatus, SHEET_STYLES, statusLabel, type LabelLead, type SheetStyle } from "./status-text";
import { localInputValue, zonedTimeToUtc } from "./time";

/** Sync keys look like "rvs_" + 32 random bytes in base64url (47 characters). */
export const SHEET_KEY_PREFIX = "rvs_";
const SHEET_KEY_RE = /^rvs_[A-Za-z0-9_-]{43}$/;

/** Rows per push request (the script sends 400). */
export const PUSH_MAX_ROWS = 500;
/** Leads per pull page. */
export const PULL_MAX_LIMIT = 1000;
export const PULL_DEFAULT_LIMIT = 500;
/** Longest notes cell the sheet may send (the newest text is kept). */
export const MAX_SHEET_NOTE = 4000;
/** Desk notes per lead in one pull (the newest). */
export const MAX_PULL_NOTES = 20;

export function isWellFormedSheetKey(key: unknown): key is string {
  return typeof key === "string" && SHEET_KEY_RE.test(key);
}

export function isSheetStyle(v: unknown): v is SheetStyle {
  return typeof v === "string" && (SHEET_STYLES as readonly string[]).includes(v);
}

/** What the style picker says about each style, with an example. */
export const STYLE_INFO: Record<SheetStyle, { label: string; help: string; example: string }> = {
  detailed: {
    label: "Detailed",
    help: "Counts each try and says why someone was lost or didn't qualify. This is the current template (St. Mary's).",
    example: "Attempt 2 · Call Back · Lost - Unable to Contact · Wrong Number · Appointment Set via Phone",
  },
  simple: {
    label: "Simple",
    help: "A few broad words. Older sheets (Youthful Magnolia) use these.",
    example: "Not Called Yet · No Answer · Nurturing · Lost · Not Qualified · Booked",
  },
};

// ── Requests ────────────────────────────────────────────────────────────────

const cell = (max: number) => z.string().max(max).nullish();

/** One sheet row in a push. Checked row by row, so one bad row doesn't sink the rest. */
export const PushRowSchema = z.object({
  /** The sheet's row number, echoed back so the script knows where to write. */
  row: z.number().int().min(1).max(10_000_000),
  /** The row's hidden RevOS ID cell, once it has one. */
  leadId: z.string().min(1).max(40).nullish(),
  /** In column order: mobile / phone / cell first, then home, then work. */
  phones: z.array(z.union([z.string().max(60), z.number()])).max(6).default([]),
  firstName: cell(200),
  lastName: cell(200),
  email: cell(254),
  /** The clinic's own id column ("ID"). */
  externalId: cell(100),
  status: cell(200),
  notes: cell(MAX_SHEET_NOTE),
  /** What a person changed since the last sync (the row's hidden "RevOS edited" cell). */
  statusEdited: z.boolean().optional(),
  notesEdited: z.boolean().optional(),
  appointmentEdited: z.boolean().optional(),
  callbackEdited: z.boolean().optional(),
  /** Clinic-local "YYYY-MM-DD HH:mm", or a date as the sheet shows it. */
  appointment: cell(40),
  callback: cell(40),
  /** "Date of last call", used only when the row starts a new lead. */
  lastCalled: cell(40),
});
export type PushRow = z.infer<typeof PushRowSchema>;

const sheetUrl = z
  .string()
  .max(500)
  .nullish()
  // Only a Google Sheets address is kept, so the page never links anywhere else.
  .transform((v) => (v && /^https:\/\/docs\.google\.com\/spreadsheets\/[A-Za-z0-9_\-/?=&#.]+$/.test(v) ? v : null));

/** How a sync started: Sync now (or Turn on) vs the 5-minute timer. For telemetry. */
export const SYNC_VIA = ["manual", "auto"] as const;
export type SyncVia = (typeof SYNC_VIA)[number];

export const PushBodySchema = z.object({
  sheetName: z.string().trim().max(200).nullish(),
  sheetUrl,
  /** Optional: sets the clinic's status words (the RevOS page does the same). */
  style: z.enum(SHEET_STYLES).optional(),
  via: z.enum(SYNC_VIA).optional(),
  rows: z.array(z.unknown()).max(PUSH_MAX_ROWS),
});

/** RevOS menu items and failures the script reports (POST /api/sheet-sync/v1/event). */
export const SCRIPT_EVENTS = ["setup", "connect", "turn_on", "turn_off", "set_up_status", "check_columns", "find_merged", "disconnect", "error"] as const;
export const ScriptEventSchema = z.strictObject({
  action: z.enum(SCRIPT_EVENTS),
  /** A short code ("http_401", "rows_moved"): never free text, so no patient data. */
  detail: z.string().regex(/^[a-z0-9_]{1,40}$/).optional(),
});
export type PushBody = z.infer<typeof PushBodySchema>;

export type PushRowResult = {
  row: number;
  leadId: string | null;
  created: boolean;
  /** Why the row wasn't synced: "invalid" (bad shape) or "no_phone". */
  error?: "invalid" | "no_phone";
};

export type PushCounts = {
  received: number;
  created: number;
  /** Existing leads linked to a row for the first time. */
  linked: number;
  updated: number;
  statusChanges: number;
  notes: number;
  dnc: number;
  invalid: number;
  noPhone: number;
};

export function emptyPushCounts(): PushCounts {
  return { received: 0, created: 0, linked: 0, updated: 0, statusChanges: 0, notes: 0, dnc: 0, invalid: 0, noPhone: 0 };
}

/** One lead in a pull. */
export type PulledLead = {
  leadId: string;
  phone: string;
  firstName: string | null;
  lastName: string | null;
  email: string | null;
  /** The text for the sheet's Status cell. */
  status: string;
  stage: string;
  /** Initials of whoever last worked the lead on the desk ("JW"). */
  caller: string | null;
  /** Clinic-local YYYY-MM-DD. */
  lastCalled: string | null;
  calls: number;
  answered: 0 | 1;
  booked: 0 | 1;
  /** Clinic-local "YYYY-MM-DD HH:mm". */
  appointment: string | null;
  callback: string | null;
  /** Desk notes since the cursor, oldest first. */
  newNotes: { day: string; by: string; text: string }[];
};

// ── Conversions ─────────────────────────────────────────────────────────────

/** "Jamaine Williams" → "JW"; "Cher" → "C"; nothing usable → "". */
export function initials(name: string | null | undefined): string {
  const words = String(name ?? "")
    .replace(/[^\p{L}\s'-]/gu, " ")
    .split(/\s+/)
    .filter((w) => /\p{L}/u.test(w));
  if (!words.length) return "";
  const first = words[0].match(/\p{L}/u)![0];
  const last = words.length > 1 ? words[words.length - 1].match(/\p{L}/u)![0] : "";
  return (first + last).toUpperCase();
}

/** Clinic-local "YYYY-MM-DD HH:mm" for a sheet cell. */
export function sheetDateTime(date: Date | null | undefined, tz: string): string | null {
  return date ? localInputValue(date, tz).replace("T", " ") : null;
}

/**
 * A date (and maybe time) from a sheet cell → the instant, read as clinic
 * time. A date with no time is noon, like a file import.
 */
export function parseSheetWhen(text: string | null | undefined, tz: string): Date | null {
  const d = parseDateCell(text ?? null);
  return d ? zonedTimeToUtc(`${d.day}T${d.time ?? "12:00"}`, tz) : null;
}

/** "YYYY-MM-DDTHH:mm" wall time for an import row (clinic time), or null. */
export function sheetWallTime(text: string | null | undefined): string | null {
  const d = parseDateCell(text ?? null);
  return d ? `${d.day}T${d.time ?? "12:00"}` : null;
}

/**
 * The Status cell text for a lead: the sheet's own wording when it already
 * means the lead's status ("Voicemail" for a no-answer lead stays
 * "Voicemail"), else the style's label.
 */
export function pullStatus(lead: LabelLead & { sheetStatus: string | null }, style: SheetStyle): string {
  if (lead.sheetStatus != null && sameStatus(lead.sheetStatus, lead)) return lead.sheetStatus;
  return statusLabel(lead, style);
}

/** Stages that mean the person was booked at some point. */
export const EVER_BOOKED_STAGES = new Set(["booked", "showed", "resched", "handed"]);

/** Lines of a notes cell, trimmed, blanks dropped. */
export function noteLines(text: string | null | undefined): string[] {
  return String(text ?? "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

/** A desk note as the script writes it into the Notes cell: "12/3 JW: left a voicemail". */
export function sheetNoteLine(n: { day: string; by: string; text: string }): string {
  return `${n.day}${n.by ? ` ${n.by}` : ""}: ${n.text.replace(/\s+/g, " ").trim()}`;
}
