/**
 * Server side of the daily flash report: load a day (pre-filled from the call
 * center and RevOS charges), autosave, submit (call center updates + Slack).
 *
 * Pre-fill, read-only against the rest of RevOS:
 *  - Rows: the clinic's leads with stage booked/showed whose appointment falls
 *    on the report's clinic-local day (first name + last initial, time).
 *  - Patient: the lead's customerId, else the one patient in the clinic with
 *    the same phone (same normalization as InBody pairing).
 *  - Payment: that patient's successful charges that day (paid/pending, not a
 *    "Subscription renewal") fill in the down payment, method RevOS. The
 *    amount is the base price (reverseFee): the card fee is RevOS's, not part
 *    of the down payment the implementor sold.
 */
import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "../prisma";
import { logAudit } from "../audit";
import { DECRYPT_FAILED, decryptField, encryptField } from "../encryption";
import { reverseFee } from "../reporting";
import { addDays, dayInTz, zonedParts, zonedTimeToUtc, type Day } from "../call-center/time";
import { appUrl } from "../call-center/team-server";
import { flashLeadUpdate } from "./lead-sync";
import {
  DAY_RE,
  cleanFirstName,
  cleanInitial,
  flashSlackText,
  flashTotals,
  isFlashMethod,
  isFlashStatus,
  submitProblems,
  type FlashMethod,
  type FlashStatus,
  type FlashTotals,
} from "./report";

export const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
/** Autosave is logged at most this often per report (submits always are). */
export const SAVE_LOG_EVERY_MS = 10 * 60_000;
export const SAVE_ACTION = "flash_report.save";
export const SUBMIT_ACTION = "flash_report.submit";
export const SLACK_ACTION = "flash_report.slack";

export type FlashRowInput = {
  /** Made in the browser (a UUID) for new rows, so autosave needs no id round trip. */
  id: string;
  leadId: string | null;
  customerId: string | null;
  firstName: string;
  lastInitial: string;
  time: string | null;
  status: FlashStatus | null;
  downPaymentCents: number | null;
  downPaymentDay: string | null;
  method: FlashMethod | null;
  methodOther: string | null;
  rpaFiled: boolean;
};

/** Money RevOS itself took from the matched patient on the report's day. */
export type RevosPayment = { chargedCents: number; downPaymentCents: number; charges: number };

export type FlashRowView = FlashRowInput & {
  /** Booked by the call center (pre-filled). */
  fromCallCenter: boolean;
  revos: RevosPayment | null;
  /** The down payment was filled in from that RevOS charge. */
  prefilledPayment: boolean;
};

/** The instants a clinic-local day starts and ends. */
export function dayBounds(day: Day, tz: string): { start: Date; end: Date } {
  return { start: zonedTimeToUtc(`${day}T00:00`, tz)!, end: zonedTimeToUtc(`${addDays(day, 1)}T00:00`, tz)! };
}

/** "14:30" in the clinic's zone. */
export function hhmm(date: Date, tz: string): string {
  const p = zonedParts(date, tz);
  return `${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`;
}

/** A submitted report can be corrected until the end of the (clinic) day it was submitted. */
export function isLocked(submittedAt: Date | null, now: Date, tz: string): boolean {
  return !!submittedAt && dayInTz(submittedAt, tz) < dayInTz(now, tz);
}

/** "6:42 PM" in the clinic's zone (formatted on the server so the page never mismatches). */
export function timeOfDayLabel(date: Date, tz: string): string {
  return date.toLocaleTimeString("en-US", { timeZone: tz, hour: "numeric", minute: "2-digit" });
}

const RENEWAL = /subscription renewal/i;

/** Successful non-recurring charges per patient: what they paid, and the base after the card fee. */
export function revosPaymentsByCustomer(
  charges: { customerId: string; amountCents: number; refundedCents: number; status: string; description: string | null }[],
): Map<string, RevosPayment> {
  const out = new Map<string, RevosPayment>();
  for (const c of charges) {
    if (c.status !== "paid" && c.status !== "pending") continue;
    if (RENEWAL.test(c.description ?? "")) continue;
    const net = c.amountCents - (c.refundedCents || 0);
    if (net <= 0) continue;
    const cur = out.get(c.customerId) ?? { chargedCents: 0, downPaymentCents: 0, charges: 0 };
    cur.chargedCents += net;
    cur.downPaymentCents += reverseFee(net).baseCents;
    cur.charges += 1;
    out.set(c.customerId, cur);
  }
  return out;
}

type BaseRow = Omit<FlashRowView, "revos" | "prefilledPayment">;

/** Attach the patient's RevOS payment, and fill in an empty down payment from it. */
export function withRevosPayment(row: BaseRow, pay: Map<string, RevosPayment>, day: Day): FlashRowView {
  const revos = row.customerId ? (pay.get(row.customerId) ?? null) : null;
  if (revos && row.downPaymentCents === null && (row.status === null || row.status === "sold")) {
    return {
      ...row,
      revos,
      downPaymentCents: revos.downPaymentCents,
      downPaymentDay: row.downPaymentDay ?? day,
      method: "revos",
      methodOther: null,
      prefilledPayment: true,
    };
  }
  return { ...row, revos, prefilledPayment: false };
}

/** Patients of the clinic by phone, only where exactly one patient has that number. */
async function patientsByPhone(clinicId: string, phones: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!phones.length) return out;
  const rows = await prisma.$queryRaw<{ id: string; phone: string }[]>(Prisma.sql`
    SELECT id, right(regexp_replace(coalesce(phone, ''), '\\D', '', 'g'), 10) AS phone
    FROM "Customer"
    WHERE "clinicId" = ${clinicId}
      AND right(regexp_replace(coalesce(phone, ''), '\\D', '', 'g'), 10) IN (${Prisma.join(phones)})
  `);
  const count = new Map<string, number>();
  for (const r of rows) count.set(r.phone, (count.get(r.phone) ?? 0) + 1);
  for (const r of rows) if (count.get(r.phone) === 1) out.set(r.phone, r.id);
  return out;
}

export type FlashDay = {
  report: { id: string; submittedAt: Date | null; notes: string | null } | null;
  rows: FlashRowView[];
  /** Booked for this day but not on the saved report (booked later, or removed). */
  suggestions: FlashRowView[];
};

/** A clinic's day for one person: their saved report, or the call center's bookings. */
export async function loadFlashDay(input: { clinicId: string; userId: string; day: Day; tz: string }): Promise<FlashDay> {
  const { clinicId, userId, day, tz } = input;
  const { start, end } = dayBounds(day, tz);
  const [report, leads] = await Promise.all([
    prisma.flashReport.findUnique({
      where: { clinicId_day_userId: { clinicId, day, userId } },
      include: { consults: { orderBy: { position: "asc" } } },
    }),
    prisma.lead.findMany({
      where: { clinicId, stage: { in: ["booked", "showed"] }, apptAt: { gte: start, lt: end } },
      select: { id: true, firstName: true, lastName: true, phone: true, apptAt: true, customerId: true },
      orderBy: { apptAt: "asc" },
      take: 200,
    }),
  ]);

  const byPhone = await patientsByPhone(
    clinicId,
    leads.filter((l) => !l.customerId).map((l) => l.phone),
  );
  const leadPatient = new Map(leads.map((l) => [l.id, l.customerId ?? byPhone.get(l.phone) ?? null]));

  const saved = report?.consults ?? [];
  const onReport = new Set(saved.map((c) => c.leadId).filter((x): x is string => !!x));
  const fromLeads: BaseRow[] = leads
    .filter((l) => !onReport.has(l.id))
    .map((l) => ({
      id: randomUUID(),
      leadId: l.id,
      customerId: leadPatient.get(l.id) ?? null,
      firstName: cleanFirstName(l.firstName),
      lastInitial: cleanInitial(l.lastName),
      time: l.apptAt ? hhmm(l.apptAt, tz) : null,
      status: null,
      downPaymentCents: null,
      downPaymentDay: null,
      method: null,
      methodOther: null,
      rpaFiled: false,
      fromCallCenter: true,
    }));
  const savedRows: BaseRow[] = saved.map((c) => ({
    id: c.id,
    leadId: c.leadId,
    customerId: c.customerId ?? (c.leadId ? (leadPatient.get(c.leadId) ?? null) : null),
    firstName: c.firstName,
    lastInitial: c.lastInitial,
    time: c.time,
    status: isFlashStatus(c.status) ? c.status : null,
    downPaymentCents: c.downPaymentCents,
    downPaymentDay: c.downPaymentDay,
    method: isFlashMethod(c.method) ? c.method : null,
    methodOther: c.methodOther,
    rpaFiled: c.rpaFiled,
    fromCallCenter: !!c.leadId,
  }));
  // A new report starts from the call center's bookings; a saved one keeps
  // its rows and offers any other bookings as suggestions.
  const baseRows = report ? savedRows : fromLeads;
  const baseSuggestions = report ? fromLeads : [];

  const customerIds = Array.from(
    new Set([...baseRows, ...baseSuggestions].map((r) => r.customerId).filter((x): x is string => !!x)),
  );
  const charges = customerIds.length
    ? await prisma.charge.findMany({
        where: { customerId: { in: customerIds }, status: { in: ["paid", "pending"] }, createdAt: { gte: start, lt: end } },
        select: { customerId: true, amountCents: true, refundedCents: true, status: true, description: true },
      })
    : [];
  const pay = revosPaymentsByCustomer(charges);

  return {
    report: report ? { id: report.id, submittedAt: report.submittedAt, notes: decryptField(report.notes) } : null,
    rows: baseRows.map((r) => withRevosPayment(r, pay, day)),
    suggestions: baseSuggestions.map((r) => withRevosPayment(r, pay, day)),
  };
}

/** Clean one row for storage: payment fields only on Sold rows. */
export function normalizeRow(r: FlashRowInput, day: Day): FlashRowInput {
  const status = isFlashStatus(r.status) ? r.status : null;
  const sold = status === "sold";
  const method = sold && isFlashMethod(r.method) ? r.method : null;
  const cents = r.downPaymentCents;
  return {
    id: r.id,
    leadId: r.leadId || null,
    customerId: r.customerId || null,
    firstName: cleanFirstName(r.firstName),
    lastInitial: cleanInitial(r.lastInitial),
    time: r.time && TIME_RE.test(r.time) ? r.time : null,
    status,
    downPaymentCents: sold && typeof cents === "number" && Number.isInteger(cents) && cents >= 0 ? cents : null,
    downPaymentDay: sold ? (r.downPaymentDay && DAY_RE.test(r.downPaymentDay) ? r.downPaymentDay : day) : null,
    method,
    methodOther: method === "other" ? r.methodOther?.trim().slice(0, 60) || null : null,
    rpaFiled: sold ? !!r.rpaFiled : false,
  };
}

export type SaveInput = {
  clinicId: string;
  userId: string;
  implementorId: string | null;
  day: Day;
  tz: string;
  rows: FlashRowInput[];
  /** null = leave the notes as they are (e.g. they couldn't be decrypted). */
  notes: string | null;
  now: Date;
};

export type SaveResult =
  | { ok: true; reportId: string; created: boolean; submittedAt: Date | null; rows: FlashRowInput[] }
  | { ok: false; status: number; error: string };

/** Autosave: write the whole report (rows replace what was there). */
export async function saveFlashReport(input: SaveInput): Promise<SaveResult> {
  const { clinicId, userId, day, tz, now } = input;
  if (day > dayInTz(now, tz)) return { ok: false, status: 400, error: "That day hasn't happened yet." };
  const key = { clinicId_day_userId: { clinicId, day, userId } };
  const existing = await prisma.flashReport.findUnique({
    where: key,
    select: { id: true, submittedAt: true, consults: { select: { id: true } } },
  });
  if (existing && isLocked(existing.submittedAt, now, tz)) {
    return { ok: false, status: 409, error: "This report was submitted on an earlier day and can't be changed now." };
  }

  const rows = input.rows.map((r) => normalizeRow(r, day));
  if (new Set(rows.map((r) => r.id)).size !== rows.length) return { ok: false, status: 400, error: "Two consults have the same id." };

  // Leads and patients must be this clinic's; anything else is dropped.
  const leadIds = Array.from(new Set(rows.map((r) => r.leadId).filter((x): x is string => !!x)));
  const customerIds = Array.from(new Set(rows.map((r) => r.customerId).filter((x): x is string => !!x)));
  const [okLeads, okCustomers] = await Promise.all([
    leadIds.length ? prisma.lead.findMany({ where: { id: { in: leadIds }, clinicId }, select: { id: true } }) : [],
    customerIds.length ? prisma.customer.findMany({ where: { id: { in: customerIds }, clinicId }, select: { id: true } }) : [],
  ]);
  const leadOk = new Set(okLeads.map((l) => l.id));
  const customerOk = new Set(okCustomers.map((c) => c.id));
  for (const r of rows) {
    if (r.leadId && !leadOk.has(r.leadId)) r.leadId = null;
    if (r.customerId && !customerOk.has(r.customerId)) r.customerId = null;
  }

  const notesData =
    input.notes === null || input.notes === DECRYPT_FAILED ? {} : { notes: input.notes.trim() ? encryptField(input.notes.trim().slice(0, 5000)) : null };
  const report = await prisma.flashReport.upsert({
    where: key,
    create: { clinicId, day, userId, implementorId: input.implementorId, ...notesData },
    update: { implementorId: input.implementorId, ...notesData },
    select: { id: true, submittedAt: true },
  });

  const existingIds = new Set(existing?.consults.map((c) => c.id) ?? []);
  const fields = (r: FlashRowInput, position: number) => ({
    leadId: r.leadId,
    customerId: r.customerId,
    firstName: r.firstName,
    lastInitial: r.lastInitial,
    time: r.time,
    status: r.status,
    downPaymentCents: r.downPaymentCents,
    downPaymentDay: r.downPaymentDay,
    method: r.method,
    methodOther: r.methodOther,
    rpaFiled: r.rpaFiled,
    position,
  });
  try {
    await prisma.$transaction([
      prisma.flashConsult.deleteMany({ where: { reportId: report.id, id: { notIn: rows.map((r) => r.id) } } }),
      ...rows.map((r, i) =>
        existingIds.has(r.id)
          ? prisma.flashConsult.update({ where: { id: r.id }, data: fields(r, i) })
          : prisma.flashConsult.create({ data: { id: r.id, reportId: report.id, ...fields(r, i) } }),
      ),
    ]);
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && (e.code === "P2002" || e.code === "P2025")) {
      return { ok: false, status: 409, error: "This report changed somewhere else. Reload the page." };
    }
    throw e;
  }
  return { ok: true, reportId: report.id, created: !existing, submittedAt: report.submittedAt, rows };
}

function statusCounts(rows: { status: string | null }[]) {
  const t = flashTotals(rows.map((r) => ({ status: r.status, downPaymentCents: null, method: null })));
  return { rows: rows.length, consults: t.consults, sold: t.sold, notSold: t.notSold, nq: t.nq, push: t.push, open: t.open };
}

/** Log an autosave, at most once per report per SAVE_LOG_EVERY_MS. No names or notes. */
export async function logSaveThrottled(input: {
  actorId: string;
  actorRole: string;
  clinicId: string;
  reportId: string;
  day: Day;
  created: boolean;
  rows: { status: string | null }[];
  now: Date;
}): Promise<boolean> {
  const recent = await prisma.auditLog.findFirst({
    where: { action: SAVE_ACTION, targetId: input.reportId, createdAt: { gte: new Date(input.now.getTime() - SAVE_LOG_EVERY_MS) } },
    select: { id: true },
  });
  if (recent) return false;
  await logAudit({
    actorId: input.actorId,
    actorRole: input.actorRole,
    clinicId: input.clinicId,
    action: SAVE_ACTION,
    targetType: "FlashReport",
    targetId: input.reportId,
    metadata: { day: input.day, created: input.created, ...statusCounts(input.rows) },
  });
  return true;
}

export type LeadSyncResult = { updated: number; unchanged: number; skipped: number; failed: number };

/**
 * Tell the call center what happened at each consult booked through it.
 * Only rows whose result changed since the last submit are sent, so a
 * resubmit doesn't log the same thing twice. Each lead is its own
 * transaction; a failure is counted, never thrown.
 */
export async function syncLeadsFromReport(input: {
  clinicId: string;
  reportId: string;
  userId: string;
  day: Day;
  tz: string;
  workDays: number[];
  now: Date;
}): Promise<LeadSyncResult> {
  const { clinicId, now } = input;
  const out: LeadSyncResult = { updated: 0, unchanged: 0, skipped: 0, failed: 0 };
  const consults = await prisma.flashConsult.findMany({
    where: { reportId: input.reportId, leadId: { not: null }, status: { not: null } },
    select: { id: true, leadId: true, customerId: true, status: true, leadSyncedStatus: true },
  });
  const todo = consults.filter((c) => isFlashStatus(c.status) && c.status !== c.leadSyncedStatus);
  out.unchanged = consults.length - todo.length;
  if (!todo.length) return out;

  const leads = await prisma.lead.findMany({
    where: { id: { in: todo.map((c) => c.leadId!) }, clinicId },
    select: { id: true, stage: true, apptAt: true, customerId: true },
  });
  const byId = new Map(leads.map((l) => [l.id, l]));
  const { end } = dayBounds(input.day, input.tz);
  const activityDay = dayInTz(now, input.tz);

  for (const c of todo) {
    const lead = byId.get(c.leadId!);
    if (!lead) {
      out.skipped++;
      continue;
    }
    const u = flashLeadUpdate({
      status: c.status as FlashStatus,
      lead,
      customerId: c.customerId,
      day: input.day,
      dayEnd: end,
      workDays: input.workDays,
    });
    const data: Prisma.LeadUncheckedUpdateManyInput | null = u.patch ? { ...u.patch } : null;
    try {
      await prisma.$transaction([
        ...(data ? [prisma.lead.updateMany({ where: { id: lead.id, clinicId }, data })] : []),
        prisma.leadActivity.create({
          data: { leadId: lead.id, clinicId, userId: input.userId, day: activityDay, at: now, kind: "flash", outcome: u.outcome },
        }),
        prisma.flashConsult.update({ where: { id: c.id }, data: { leadSyncedStatus: c.status } }),
      ]);
      if (data) out.updated++;
      else out.skipped++;
    } catch (e) {
      out.failed++;
      console.error("[flash] call center update failed", lead.id, e instanceof Error ? e.message : e);
    }
  }
  return out;
}

export type SlackResult = { sent: boolean; status: "sent" | "no_channel" | "rejected" | "failed"; httpStatus?: number };

/** Post the report's numbers to Slack (no patient names) and record how it went. */
export async function postFlashToSlack(input: {
  actorId: string;
  actorRole: string;
  clinicId: string;
  reportId: string;
  day: Day;
  text: string;
}): Promise<SlackResult> {
  const url = process.env.FLASH_REPORT_SLACK_WEBHOOK_URL;
  let result: SlackResult;
  if (!url) {
    result = { sent: false, status: "no_channel" };
  } else {
    let httpStatus = 0;
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: input.text }),
        signal: AbortSignal.timeout(10_000),
      });
      httpStatus = res.status;
    } catch (e) {
      console.error("[flash] Slack post failed", e instanceof Error ? e.message : e);
    }
    const accepted = httpStatus >= 200 && httpStatus < 300;
    result = { sent: accepted, status: accepted ? "sent" : httpStatus ? "rejected" : "failed", httpStatus };
  }
  await logAudit({
    actorId: input.actorId,
    actorRole: input.actorRole,
    clinicId: input.clinicId,
    action: SLACK_ACTION,
    targetType: "FlashReport",
    targetId: input.reportId,
    metadata: { day: input.day, channel: url ? "slack" : null, sent: result.sent, status: result.status, httpStatus: result.httpStatus ?? null },
  });
  return result;
}

export type SubmitResult =
  | {
      ok: true;
      reportId: string;
      submittedAt: Date;
      resubmit: boolean;
      totals: FlashTotals;
      leadSync: LeadSyncResult | null;
      slack: SlackResult | null;
    }
  | { ok: false; status: number; error: string; problems?: string[] };

/**
 * Save, stamp submittedAt, then (never failing the submit) update the call
 * center and post to Slack. Every submit is logged.
 */
export async function submitFlashReport(
  input: SaveInput & { actorRole: string; clinicName: string; implementorName: string; workDays: number[] },
): Promise<SubmitResult> {
  const problems = submitProblems(input.rows.map((r) => normalizeRow(r, input.day)));
  if (problems.length) return { ok: false, status: 400, error: problems[0], problems };

  const saved = await saveFlashReport(input);
  if (!saved.ok) return saved;
  const resubmit = !!saved.submittedAt;
  const submittedAt = input.now;
  await prisma.flashReport.update({ where: { id: saved.reportId }, data: { submittedAt } });
  const totals = flashTotals(saved.rows);

  let leadSync: LeadSyncResult | null = null;
  try {
    leadSync = await syncLeadsFromReport({
      clinicId: input.clinicId,
      reportId: saved.reportId,
      userId: input.userId,
      day: input.day,
      tz: input.tz,
      workDays: input.workDays,
      now: input.now,
    });
  } catch (e) {
    console.error("[flash] call center update failed", e instanceof Error ? e.message : e);
  }

  let slack: SlackResult | null = null;
  try {
    slack = await postFlashToSlack({
      actorId: input.userId,
      actorRole: input.actorRole,
      clinicId: input.clinicId,
      reportId: saved.reportId,
      day: input.day,
      text: flashSlackText({
        clinicName: input.clinicName,
        implementorName: input.implementorName,
        day: input.day,
        totals,
        url: `${appUrl()}/admin/flash-reports/${saved.reportId}`,
        corrected: resubmit,
      }),
    });
  } catch (e) {
    console.error("[flash] Slack step failed", e instanceof Error ? e.message : e);
  }

  await logAudit({
    actorId: input.userId,
    actorRole: input.actorRole,
    clinicId: input.clinicId,
    action: SUBMIT_ACTION,
    targetType: "FlashReport",
    targetId: saved.reportId,
    metadata: {
      day: input.day,
      resubmit,
      ...statusCounts(saved.rows),
      closeRatio: totals.closeRatio === null ? null : Math.round(totals.closeRatio * 1000) / 1000,
      downPaymentCents: totals.downPaymentCents,
      rpaMissing: totals.rpaMissing,
      fromCallCenter: saved.rows.filter((r) => r.leadId).length,
      leadSync: leadSync ?? "error",
      slack: slack?.status ?? "error",
    },
  });
  return { ok: true, reportId: saved.reportId, submittedAt, resubmit, totals, leadSync, slack };
}
