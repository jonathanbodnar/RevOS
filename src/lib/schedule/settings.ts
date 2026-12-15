/**
 * Settings for the schedule, bookings and their anomaly checks (one
 * ScheduleSettings row, id "default"). Missing row → the defaults in
 * settings-shared.ts. Super admins change them on the Team schedule page.
 */
import { prisma } from "../prisma";
import { SCHEDULE_DEFAULTS, type ScheduleSettingsValues } from "./settings-shared";

export { SCHEDULE_DEFAULTS, SETTING_LABELS, ScheduleSettingsSchema, type ScheduleSettingsValues } from "./settings-shared";

export async function loadScheduleSettings(): Promise<ScheduleSettingsValues> {
  const row = await prisma.scheduleSettings.findUnique({ where: { id: "default" } }).catch(() => null);
  if (!row) return { ...SCHEDULE_DEFAULTS };
  return {
    crmBookingGraceHours: row.crmBookingGraceHours,
    saleNoPlanGraceDays: row.saleNoPlanGraceDays,
    outsidePaymentGraceDays: row.outsidePaymentGraceDays,
    checkLookbackDays: row.checkLookbackDays,
    feedDaysBack: row.feedDaysBack,
    feedDaysAhead: row.feedDaysAhead,
  };
}

export async function saveScheduleSettings(values: ScheduleSettingsValues, userId: string): Promise<ScheduleSettingsValues> {
  await prisma.scheduleSettings.upsert({
    where: { id: "default" },
    create: { id: "default", ...values, updatedById: userId },
    update: { ...values, updatedById: userId },
  });
  return values;
}
