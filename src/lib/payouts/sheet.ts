/**
 * The payouts sheet (Admin → Payouts → Sheet): every payment of a clinic and
 * month as a row with RevOS's numbers (read-only: they come from the payments),
 * plus columns Lisa adds and rows she adds. It works with payouts, not beside them:
 *  - a row she adds is a PayoutAdjustment: money owed to the clinic (+) or by
 *    it (−) that day, paid by the next run as its own line (adjustment:<id>);
 *  - a money column can change the due (effect add / subtract): each value is
 *    its own line too (cell:<column>:<row>), paid by the next run;
 *  - any column can show its totals in Reports and on the Payouts page.
 * Once a run that holds one of those lines is settled, its value can't change
 * (add another row instead). Other columns (notes, a check number, a
 * checkbox) can be edited any time. Every change is one payout_sheet.* audit row.
 *
 * This file is isomorphic (the grid checks values with it); the database side
 * is sheet-server.ts.
 */
import { PayoutError } from "./errors";
import type { PayoutLineDraft } from "./rules";

export const COLUMN_TYPES = ["text", "number", "money", "date", "checkbox", "select"] as const;
export type ColumnType = (typeof COLUMN_TYPES)[number];
export const EFFECTS = ["none", "add", "subtract"] as const;
export type Effect = (typeof EFFECTS)[number];
export const MAX_COLUMNS = 40;

export type SheetColumn = { id: string; label: string; type: ColumnType; options: string[]; effect: Effect; inReports: boolean; position: number };

export function isColumnType(v: unknown): v is ColumnType {
  return typeof v === "string" && (COLUMN_TYPES as readonly string[]).includes(v);
}

/** The row a payout line belongs to on the sheet (stable as refunds and runs change it). */
export function rowKeyOf(l: Pick<PayoutLineDraft, "kind" | "lineKey" | "chargeId" | "careCreditId" | "outsidePaymentId">): string {
  if ((l.kind === "sale" || l.kind === "renewal") && l.chargeId) return `charge:${l.chargeId}`;
  if (l.kind === "outside" && l.careCreditId) return `carecredit:${l.careCreditId}`;
  if (l.kind === "outside" && l.outsidePaymentId) return `outside:${l.outsidePaymentId}`;
  if (l.kind === "refund") return `refund:${l.lineKey}`;
  return l.lineKey;
}

/** A value as stored, checked for its column's type; null clears it. */
export function cleanValue(col: Pick<SheetColumn, "type" | "options">, raw: string | null): string | null {
  if (raw === null) return null;
  const v = raw.trim();
  if (!v) return null;
  switch (col.type) {
    case "text":
      return v.slice(0, 500);
    case "number": {
      const n = Number(v.replace(/,/g, ""));
      if (!Number.isFinite(n) || Math.abs(n) > 1e12) throw new PayoutError("Enter a number.", 400);
      return String(n);
    }
    case "money": {
      const n = Number(v.replace(/[$,\s]/g, ""));
      if (!Number.isFinite(n) || Math.abs(n) > 1e9) throw new PayoutError("Enter an amount, like 125.50 or -40.", 400);
      return String(Math.round(n * 100));
    }
    case "date":
      if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(`${v}T12:00:00Z`))) throw new PayoutError("Enter a date (YYYY-MM-DD).", 400);
      return v;
    case "checkbox":
      return v === "true" ? "true" : v === "false" ? null : (() => { throw new PayoutError("Tick or untick it.", 400); })();
    case "select":
      if (!col.options.includes(v)) throw new PayoutError(`Pick one of: ${col.options.join(", ")}.`, 400);
      return v;
  }
}

/** What a money value does to the due: cents (+ owed to the clinic), or 0. */
export function dueEffect(effect: string, value: string): number {
  const cents = Number(value);
  if (!Number.isFinite(cents) || effect === "none") return 0;
  return effect === "subtract" ? -Math.abs(cents) : effect === "add" ? Math.abs(cents) : 0;
}

export const columnView = (c: { id: string; label: string; type: string; options: unknown; effect: string; inReports: boolean; position: number }): SheetColumn => ({
  id: c.id,
  label: c.label,
  type: isColumnType(c.type) ? c.type : "text",
  options: Array.isArray(c.options) ? c.options.filter((o): o is string => typeof o === "string") : [],
  effect: (EFFECTS as readonly string[]).includes(c.effect) ? (c.effect as Effect) : "none",
  inReports: c.inReports,
  position: c.position,
});

