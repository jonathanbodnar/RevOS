/**
 * Anomaly checks for bookings and the Daily Flash reports (the anomaly queue
 * runs every check's `run(now)` and lists the items, each linked to fix it).
 *
 *  - booking_not_in_crm: a consult booked on the desk still isn't in the
 *    clinic's CRM after crmBookingGraceHours (the CRM refused it, it may be
 *    there without a clear answer, or the clinic hasn't entered it).
 *  - booking_stuck: a booking waiting to send, or mid-send, for over 15
 *    minutes (the send never finished): the clinic checks its CRM.
 *  - sold_no_plan: a consult marked Sold on a flash report has no plan in
 *    RevOS (no subscription or installment plan) after saleNoPlanGraceDays.
 *  - outside_payment_not_logged: a Sold consult paid outside RevOS (Care
 *    Credit, Cherry, cash, PatientNow…) with no outside payment logged for the
 *    patient after outsidePaymentGraceDays.
 *
 * The queue's rules (src/lib/anomalies/index.ts): no patient names in titles
 * or details, absolute dates only, and one item per patient (customerId) or
 * per booking / sale (its own href) when there's no patient.
 * Settings: ScheduleSettings (src/lib/schedule/settings.ts).
 */
import { prisma } from "../prisma";
import { addDays, dayInTz, formatDateTime, formatDay } from "../call-center/time";
import { methodLabel } from "../flash/report";
import { CRM_STATUS_LABEL, STALE_SENDING_MS, isCrmStatus } from "../schedule/bookings";
import { loadScheduleSettings } from "../schedule/settings";
import { SCHEDULE_TIMEZONE } from "../schedule/team";
import type { AnomalyCheck, AnomalyItem } from "./types";

const TZ = SCHEDULE_TIMEZONE;
/** Not in the CRM yet, and not still being sent (stuck sends are booking_stuck). */
const NOT_YET_IN_CRM = ["failed", "unknown", "to_enter"];
const OUTSIDE_METHODS = ["care_credit", "cherry", "cash", "patientnow", "other"];
/** Most items one check returns. */
const MAX_ITEMS = 500;

/** The patient's page, else the booking on the call center's Bookings tab (one item per booking). */
function bookingHref(clinicId: string, bookingId: string, customerId: string | null): string {
  return customerId ? `/clinic/customers/${customerId}` : `/call-center/${clinicId}/bookings?booking=${bookingId}`;
}

/** The patient's page, else the sale on its flash report (one item per sale). */
function saleHref(c: { id: string; customerId: string | null; report: { id: string } }): string {
  return c.customerId ? `/clinic/customers/${c.customerId}` : `/admin/flash-reports/${c.report.id}?consult=${c.id}`;
}

async function clinicNames(ids: string[]): Promise<Map<string, string>> {
  if (!ids.length) return new Map();
  const rows = await prisma.clinic.findMany({ where: { id: { in: Array.from(new Set(ids)) } }, select: { id: true, name: true } });
  return new Map(rows.map((c) => [c.id, c.name]));
}

export const bookingNotInCrm: AnomalyCheck = {
  kind: "booking_not_in_crm",
  label: "A booking made in RevOS never reached the clinic's CRM",
  async run(now) {
    const s = await loadScheduleSettings();
    const rows = await prisma.consultBooking.findMany({
      where: {
        source: "desk",
        cancelledAt: null,
        crmStatus: { in: NOT_YET_IN_CRM },
        createdAt: { lte: new Date(now.getTime() - s.crmBookingGraceHours * 3_600_000) },
        apptAt: { gte: new Date(now.getTime() - s.checkLookbackDays * 86_400_000) },
      },
      orderBy: { createdAt: "asc" },
      take: MAX_ITEMS,
    });
    const names = await clinicNames(rows.map((r) => r.clinicId));
    const leads = rows.length
      ? await prisma.lead.findMany({ where: { id: { in: rows.map((r) => r.leadId) } }, select: { id: true, customerId: true } })
      : [];
    const customerOf = new Map(leads.map((l) => [l.id, l.customerId]));
    return rows.map(
      (r): AnomalyItem => ({
        kind: "booking_not_in_crm",
        clinicId: r.clinicId,
        customerId: customerOf.get(r.leadId) ?? null,
        title: `Consult booking not in the CRM (${names.get(r.clinicId) ?? "clinic"})`,
        detail: [
          `Consult ${formatDateTime(r.apptAt, TZ)}`,
          `booked ${formatDay(dayInTz(r.bookedAt, TZ))}`,
          isCrmStatus(r.crmStatus) ? CRM_STATUS_LABEL[r.crmStatus] : r.crmStatus,
          r.crmError,
        ]
          .filter(Boolean)
          .join(" · "),
        since: r.createdAt,
        href: bookingHref(r.clinicId, r.id, customerOf.get(r.leadId) ?? null),
      }),
    );
  },
};

/** Sold consults on submitted flash reports in the window. */
async function soldConsults(now: Date, graceDays: number, lookbackDays: number, outsideOnly: boolean) {
  const today = dayInTz(now, TZ);
  const from = addDays(today, -lookbackDays);
  const to = addDays(today, -graceDays);
  if (to < from) return [];
  return prisma.flashConsult.findMany({
    where: {
      status: "sold",
      ...(outsideOnly ? { method: { in: OUTSIDE_METHODS } } : {}),
      report: { submittedAt: { not: null }, day: { gte: from, lte: to } },
      // Daily totals imported without names can't be checked one by one.
      NOT: { firstName: "Not named", customerId: null },
    },
    select: {
      id: true,
      customerId: true,
      method: true,
      methodOther: true,
      downPaymentDay: true,
      report: { select: { id: true, day: true, clinicId: true } },
    },
    orderBy: { report: { day: "asc" } },
    take: 5000,
  });
}

export const soldNoPlan: AnomalyCheck = {
  kind: "sold_no_plan",
  label: "A patient sold on the flash sheet has no plan in RevOS",
  async run(now) {
    const s = await loadScheduleSettings();
    const sold = await soldConsults(now, s.saleNoPlanGraceDays, s.checkLookbackDays, false);
    const ids = Array.from(new Set(sold.map((c) => c.customerId).filter((x): x is string => !!x)));
    const [subs, plans] = ids.length
      ? await Promise.all([
          prisma.subscription.findMany({ where: { customerId: { in: ids } }, select: { customerId: true, createdAt: true } }),
          prisma.paymentSchedule.findMany({ where: { customerId: { in: ids } }, select: { customerId: true, createdAt: true } }),
        ])
      : [[], []];
    const planDays = new Map<string, string[]>();
    for (const p of [...subs, ...plans]) {
      const list = planDays.get(p.customerId) ?? [];
      list.push(dayInTz(p.createdAt, TZ));
      planDays.set(p.customerId, list);
    }
    const names = await clinicNames(sold.map((c) => c.report.clinicId));
    const out: AnomalyItem[] = [];
    for (const c of sold) {
      const saleDay = c.downPaymentDay ?? c.report.day;
      // A plan made from a week before the sale on counts.
      const hasPlan = c.customerId ? (planDays.get(c.customerId) ?? []).some((d) => d >= addDays(saleDay, -7)) : false;
      if (hasPlan) continue;
      out.push({
        kind: "sold_no_plan",
        clinicId: c.report.clinicId,
        customerId: c.customerId,
        title: c.customerId ? "Sold, but no plan in RevOS" : "Sold, but no patient in RevOS",
        detail: `${names.get(c.report.clinicId) ?? "Clinic"} · flash report ${formatDay(c.report.day)}`,
        since: new Date(`${saleDay}T12:00:00Z`),
        href: saleHref(c),
      });
      if (out.length >= MAX_ITEMS) break;
    }
    return out;
  },
};

export const outsidePaymentNotLogged: AnomalyCheck = {
  kind: "outside_payment_not_logged",
  label: "A sale paid outside RevOS is on the flash sheet but was never logged",
  async run(now) {
    const s = await loadScheduleSettings();
    const sold = await soldConsults(now, s.outsidePaymentGraceDays, s.checkLookbackDays, true);
    const ids = Array.from(new Set(sold.map((c) => c.customerId).filter((x): x is string => !!x)));
    const logged = ids.length
      ? await prisma.careCredit.findMany({ where: { customerId: { in: ids } }, select: { customerId: true, collectedOn: true } })
      : [];
    const names = await clinicNames(sold.map((c) => c.report.clinicId));
    const out: AnomalyItem[] = [];
    for (const c of sold) {
      const saleDay = c.downPaymentDay ?? c.report.day;
      const isLogged =
        !!c.customerId &&
        logged.some((l) => {
          if (l.customerId !== c.customerId) return false;
          const d = dayInTz(l.collectedOn, TZ);
          return d >= addDays(saleDay, -14) && d <= addDays(saleDay, 14);
        });
      if (isLogged) continue;
      out.push({
        kind: "outside_payment_not_logged",
        clinicId: c.report.clinicId,
        customerId: c.customerId,
        title: `Paid outside RevOS (${methodLabel(c.method, c.methodOther)}), not logged`,
        detail: `${names.get(c.report.clinicId) ?? "Clinic"} · sold ${formatDay(saleDay)}`,
        since: new Date(`${saleDay}T12:00:00Z`),
        href: saleHref(c),
      });
      if (out.length >= MAX_ITEMS) break;
    }
    return out;
  },
};

export const bookingStuck: AnomalyCheck = {
  kind: "booking_stuck",
  label: "A booking has been waiting to send to the clinic's CRM for over 15 minutes",
  async run(now) {
    const rows = await prisma.consultBooking.findMany({
      where: { crmStatus: { in: ["pending", "sending"] }, updatedAt: { lt: new Date(now.getTime() - STALE_SENDING_MS) } },
      orderBy: { updatedAt: "asc" },
      take: MAX_ITEMS,
    });
    const names = await clinicNames(rows.map((r) => r.clinicId));
    const leads = rows.length
      ? await prisma.lead.findMany({ where: { id: { in: rows.map((r) => r.leadId) } }, select: { id: true, customerId: true } })
      : [];
    const customerOf = new Map(leads.map((l) => [l.id, l.customerId]));
    return rows.map(
      (r): AnomalyItem => ({
        kind: "booking_stuck",
        clinicId: r.clinicId,
        customerId: customerOf.get(r.leadId) ?? null,
        title: `Consult booking stuck sending to the CRM (${names.get(r.clinicId) ?? "clinic"})`,
        detail: [
          `Consult ${formatDateTime(r.apptAt, TZ)}`,
          `booked ${formatDay(dayInTz(r.bookedAt, TZ))}`,
          r.cancelledAt ? "cancelled since" : null,
          "the clinic checks its CRM",
        ]
          .filter(Boolean)
          .join(" · "),
        since: r.updatedAt,
        href: bookingHref(r.clinicId, r.id, customerOf.get(r.leadId) ?? null),
      }),
    );
  },
};

export const scheduleChecks: AnomalyCheck[] = [bookingNotInCrm, bookingStuck, soldNoPlan, outsidePaymentNotLogged];
