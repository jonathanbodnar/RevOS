/**
 * When each flow step is due, and when it stops. Pure (no database), so the
 * timing rules are unit-tested on their own; the flow runners feed them rows.
 */
import { dayInTz, dow, zonedParts } from "../call-center/time";

export const DAY_MS = 86_400_000;

/** A renewal notice is due from `days` before the payment date until it. */
export function preChargeDue(input: { nextPaymentOn: Date; now: Date; days: number }): boolean {
  const due = input.nextPaymentOn.getTime();
  return due > input.now.getTime() && input.now.getTime() >= due - input.days * DAY_MS;
}

/**
 * A step-by-day schedule (card requests: days after the start). Given the
 * steps already done, what's due now: the step to send (at most one, so a
 * late run never sends a burst), the step count after it, and when the next
 * one is due (null when that was the last).
 */
export function dueStep(input: { startedAt: Date; days: number[]; step: number; now: Date }): { send: boolean; nextStep: number; nextAt: Date | null } {
  const { startedAt, days, now } = input;
  const at = (i: number) => new Date(startedAt.getTime() + days[i] * DAY_MS);
  let step = input.step;
  if (step >= days.length) return { send: false, nextStep: step, nextAt: null };
  if (at(step) > now) return { send: false, nextStep: step, nextAt: at(step) };
  // Skip past every step that's already overdue; send once for all of them.
  while (step < days.length && at(step) <= now) step++;
  return { send: true, nextStep: step, nextAt: step < days.length ? at(step) : null };
}

/**
 * A late cancel or a no-show, as a fee kind (or null: no fee). Only the
 * patient's own no-show or cancel; the clinic cancelling never counts.
 *   - "noshow" (they didn't come): a no-show, once the appointment time has
 *     come (a mark entered after the appointment only ever means this).
 *   - "cancel" (they cancelled): a late cancel only when the cancel is
 *     recorded before the appointment and less than `hours` ahead of it.
 */
export function feeKind(input: { action: "noshow" | "cancel"; apptAt: Date | null; at: Date; hours: number }): "no_show" | "late_cancel" | null {
  if (!input.apptAt) return null;
  const ahead = input.apptAt.getTime() - input.at.getTime();
  if (input.action === "noshow") return ahead <= 0 ? "no_show" : null;
  return ahead > 0 && ahead < input.hours * 3600_000 ? "late_cancel" : null;
}

/** The two win-back steps after a plan ended: back on the desk (+ offer), then a follow-up. */
export function winBackTimes(endedAt: Date, days: number, secondDays: number): [Date, Date] {
  const first = new Date(endedAt.getTime() + days * DAY_MS);
  return [first, new Date(first.getTime() + secondDays * DAY_MS)];
}

/**
 * One business day after `at`, in the clinic's zone: the same clock time on
 * the next weekday (a Friday text is due Monday; one sent on the weekend is
 * due Monday at that time).
 */
export function oneBusinessDayAfter(at: Date, tz: string): Date {
  let t = new Date(at.getTime() + DAY_MS);
  // Weekend days don't count: step over them (at most three steps: Fri → Mon).
  for (let i = 0; i < 3; i++) {
    const d = dow(dayInTz(t, tz));
    if (d !== 0 && d !== 6) break;
    t = new Date(t.getTime() + DAY_MS);
  }
  return t;
}

/** "Dec 16" for a calendar day ("YYYY-MM-DD"). */
export function shortDay(day: string): string {
  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const [, m, d] = day.split("-").map(Number);
  return `${MONTHS[(m || 1) - 1]} ${d}`;
}

/** "Dec 16" for an instant, in a zone. */
export function shortDate(at: Date, tz: string): string {
  const p = zonedParts(at, tz);
  return shortDay(`${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`);
}

/** "$260.14" (plain characters only, for texts). */
export function money(cents: number): string {
  const n = Math.round(cents) / 100;
  return `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
