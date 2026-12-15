/**
 * The schedule settings' defaults, labels and limits (pure, so the settings
 * card can use them in the browser). src/lib/schedule/settings.ts loads and
 * saves them.
 */
import { z } from "zod";

export const SCHEDULE_DEFAULTS = {
  crmBookingGraceHours: 24,
  saleNoPlanGraceDays: 3,
  outsidePaymentGraceDays: 7,
  checkLookbackDays: 60,
  feedDaysBack: 30,
  feedDaysAhead: 120,
} as const;

export type ScheduleSettingsValues = { [K in keyof typeof SCHEDULE_DEFAULTS]: number };

export const SETTING_LABELS: Record<keyof ScheduleSettingsValues, { label: string; help: string; min: number; max: number }> = {
  crmBookingGraceHours: { label: "Booking not in the CRM after (hours)", help: "A desk booking still not in the clinic's CRM after this long shows in the anomaly queue.", min: 1, max: 720 },
  saleNoPlanGraceDays: { label: "Sale with no plan after (days)", help: "A Sold consult with no plan in RevOS after this many days shows in the anomaly queue.", min: 0, max: 90 },
  outsidePaymentGraceDays: { label: "Outside payment not logged after (days)", help: "A sale paid outside RevOS (Care Credit, Cherry, cash…) not logged in RevOS after this many days.", min: 0, max: 90 },
  checkLookbackDays: { label: "Checks look back (days)", help: "How far back those checks look.", min: 7, max: 365 },
  feedDaysBack: { label: "Calendar links: days back", help: "Past days a calendar link includes.", min: 0, max: 365 },
  feedDaysAhead: { label: "Calendar links: days ahead", help: "Future days a calendar link includes.", min: 7, max: 730 },
};

export const ScheduleSettingsSchema = z.strictObject(
  Object.fromEntries(
    Object.entries(SETTING_LABELS).map(([k, v]) => [k, z.number().int().min(v.min).max(v.max)]),
  ) as Record<keyof ScheduleSettingsValues, z.ZodNumber>,
);
