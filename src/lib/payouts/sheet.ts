/**
 * The payouts sheet (Admin → Payouts → Sheet): every payment of a clinic and
 * month as a row with RevOS's numbers (read-only: they come from the payments),
 * plus columns Lisa adds and rows she adds. It works with payouts, not beside them:
 *  - a row she adds is a PayoutAdjustment: money owed to the clinic (+) or by
 *    it (−) that day, paid by the next run as its own line (adjustment:<id>);
 *  - a money column can change the due (effect add / subtract): each value is
 *    its own line too (cell:<column>:<row>), paid by the next run;
 *  - any column can show its totals in Reports and on the Payouts page.
 * Only payments and added rows take values (isEditableRow). Once a run that
 * holds one of those lines is settled, its value can't change (add another row
 * instead); settling checks the values under the same lock as saving them. Other columns (notes, a check number, a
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

/**
 * Rows that take values: payments and rows added on the sheet, whose keys
 * never change. Refund, commission and fee lines are recomputed (a run can
 * merge or split them), so a value on one could be lost or paid twice.
 */
export function isEditableRow(rowKey: string): boolean {
  return /^(charge|carecredit|outside|adjustment):[A-Za-z0-9_-]{1,60}$/.test(rowKey);
}

/** A value as stored, checked for its column's type; null clears it. */
export function cleanValue(col: Pick<SheetColumn, "type" | "options"> & { effect?: Effect }, raw: string | null): string | null {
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
      if (!Number.isFinite(n) || Math.abs(n) > 1e9) throw new PayoutError("Enter an amount, like 125.50.", 400);
      // A column that adds to or takes from the due already says which way: a minus would flip it.
      if (n < 0 && col.effect && col.effect !== "none") {
        throw new PayoutError(`This column ${col.effect === "add" ? "adds to" : "takes from"} the clinic's due. Enter the amount without a minus (add a row for the other way).`, 400);
      }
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

/** What a money value does to the due: cents (+ owed to the clinic), or 0. Values are never negative in these columns (cleanValue). */
export function dueEffect(effect: string, value: string): number {
  const cents = Number(value);
  if (!Number.isFinite(cents) || cents <= 0) return 0;
  return effect === "subtract" ? -cents : effect === "add" ? cents : 0;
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

