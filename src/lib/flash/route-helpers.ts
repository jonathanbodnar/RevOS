/**
 * Shared prologue for /api/flash/[clinicId]/… route handlers: validate the
 * path param (before any Prisma query), then the flash guard; plus the body
 * schema both the autosave and the submit take.
 */
import { NextResponse } from "next/server";
import { z } from "zod";
import { requireStringParams } from "../route-params";
import { loadRules } from "../call-center/access";
import { addDays, dayInTz, type Day } from "../call-center/time";
import { requireFlashApi } from "./access";
import { DAY_RE, FLASH_METHODS, FLASH_STATUSES } from "./report";

/** How far back an implementor can open a day (super admins: any past day). */
export const FLASH_PAST_DAYS = 31;

export function earliestDay(today: Day, role: string): Day | null {
  return role === "SUPER_ADMIN" ? null : addDays(today, -FLASH_PAST_DAYS);
}

/** A clinic reached only by being assigned there (not given) opens this many days back. */
export const ASSIGNED_PAST_DAYS = 7;

/** A day this person may fill in: not in the future, not too far back (a week for an assigned-only clinic). */
export function dayAllowed(day: Day, today: Day, role: string, via: "all" | "access" | "assigned" = "access"): boolean {
  if (!DAY_RE.test(day) || day > today) return false;
  const min = via === "assigned" ? addDays(today, -ASSIGNED_PAST_DAYS) : earliestDay(today, role);
  return !min || day >= min;
}

export async function flashRoute(params: Promise<Partial<Record<"clinicId", unknown>>>) {
  const p = await requireStringParams(params, ["clinicId"] as const);
  if (!p.ok) return { error: p.response } as const;
  const guard = await requireFlashApi(p.value.clinicId);
  if ("error" in guard) return { error: guard.error } as const;
  return guard;
}

/** The clinic's time zone and work days, and its "today". */
export async function clinicCalendar(clinicId: string, now: Date) {
  const rules = await loadRules(clinicId);
  return { tz: rules.timezone, workDays: rules.workDays, today: dayInTz(now, rules.timezone) };
}

export const FlashRowSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
  leadId: z.string().min(1).max(40).nullable(),
  customerId: z.string().min(1).max(40).nullable(),
  firstName: z.string().max(80),
  lastInitial: z.string().max(8),
  time: z.string().max(5).nullable(),
  status: z.enum(FLASH_STATUSES).nullable(),
  downPaymentCents: z.number().int().min(0).max(10_000_000).nullable(),
  downPaymentDay: z.string().regex(DAY_RE).nullable(),
  method: z.enum(FLASH_METHODS).nullable(),
  methodOther: z.string().max(80).nullable(),
  rpaFiled: z.boolean(),
});

export const FlashReportBody = z.object({
  day: z.string().regex(DAY_RE),
  rows: z.array(FlashRowSchema).max(100),
  /** null = leave the notes alone. */
  notes: z.string().max(5000).nullable(),
});

export function bad(message: string, status = 400, extra: Record<string, unknown> = {}) {
  return NextResponse.json({ error: message, ...extra }, { status });
}

export async function readJson(req: Request): Promise<unknown> {
  return req.json().catch(() => ({}));
}
