/**
 * Two-way CRM: consults booked, moved, cancelled or seen in the clinic's own
 * CRM come into RevOS, so the call desk, the reminders and the implementor's
 * flash sheet see the clinic's real schedule. (The other way, RevOS → CRM, is
 * src/lib/schedule/bookings-server.ts.)
 *
 * Each run reads the clinic's appointments from yesterday to 30 days ahead
 * (adapter.fetchAppointments), keeps one CrmAppointment row per CRM
 * appointment, and acts only when an appointment is new or its status or time
 * changed since RevOS last acted on it (appliedKey). So a RevOS change the CRM
 * doesn't know yet is never undone by the next run.
 *
 * Which lead: the row's lead, else the lead from that CRM with the person's
 * CRM id, else the clinic's lead with that phone, else a new lead (source =
 * the CRM). What it does, for consults only (the service the clinic books
 * consults as, or any service named "consult"; other visits are kept, not
 * applied):
 *  - booked: the lead is booked for that time (bookedVia "clinic_crm"); a
 *    different time is a move. Do-not-call leads keep their status.
 *  - cancelled / no_show at the time the lead is booked for: back to rebooks,
 *    as the desk's own marks do.
 *  - arrived / completed at that time: showed.
 * Each change is one LeadActivity row (kind "crm", outcome crm_booked |
 * crm_moved | crm_cancelled | crm_noshow | crm_showed), no texts. An
 * appointment RevOS itself sent (a ConsultBooking with that CRM id) is only
 * acted on when the clinic changes it.
 *
 * Runs every 10 minutes (/api/cron/crm-appointments), and at once for a
 * Mindbody site that sends a webhook.
 */
import crypto from "crypto";
import { prisma } from "../prisma";
import { logAudit } from "../audit";
import { normalizePhone } from "../phone";
import { loadRules } from "../call-center/access";
import { addDays, dayInTz, localInputValue, zonedTimeToUtc } from "../call-center/time";
import { applyMark, RESET_CONFIRMS } from "../call-center/outcomes";
import { adapterFor } from "./index";
import { configOf, readCredentials } from "./integrations";
import { CRM_PROVIDERS, CrmError, type CrmAppointmentRecord, type CrmProvider } from "./types";

export const SYNC_DAYS_BACK = 1;
export const SYNC_DAYS_AHEAD = 30;
const ACTION = "crm.appointments.sync";

export type ApptSyncCounts = {
  seen: number;
  notConsult: number;
  unchanged: number;
  booked: number;
  moved: number;
  cancelled: number;
  showed: number;
  newLeads: number;
  noPhone: number;
};

const emptyCounts = (): ApptSyncCounts => ({ seen: 0, notConsult: 0, unchanged: 0, booked: 0, moved: 0, cancelled: 0, showed: 0, newLeads: 0, noPhone: 0 });

/** A consult: the service the clinic books consults as, else a service named "consult". No service shown: counted. */
export function isConsult(rec: Pick<CrmAppointmentRecord, "serviceId" | "serviceName">, bookingConfig: Record<string, string>): boolean {
  const consultIds = [bookingConfig.serviceId, bookingConfig.sessionTypeId].filter(Boolean);
  if (rec.serviceId && consultIds.includes(rec.serviceId)) return true;
  if (rec.serviceName) return /consult/i.test(rec.serviceName);
  return !rec.serviceId;
}

const ACTIVE = new Set(["booked"]);
const SHOWED = new Set(["arrived", "completed"]);

type LeadRow = { id: string; stage: string; apptAt: Date | null };

/** Sync one connected integration's appointments. Throws CrmError on a CRM problem. */
export async function syncIntegrationAppointments(integrationId: string, now = new Date()): Promise<ApptSyncCounts> {
  const row = await prisma.clinicIntegration.findUnique({
    where: { id: integrationId },
    select: { id: true, clinicId: true, provider: true, status: true, credentials: true, bookingConfig: true, appointmentsSync: true },
  });
  if (!row || row.status !== "connected" || !row.appointmentsSync || !(CRM_PROVIDERS as readonly string[]).includes(row.provider)) return emptyCounts();
  const provider = row.provider as CrmProvider;
  const adapter = adapterFor(provider);
  if (!adapter.fetchAppointments) throw new CrmError(`${adapter.label} can't send RevOS its appointments.`, "unavailable");
  const credentials = readCredentials(row.credentials);
  if (!credentials) throw new CrmError(`Connect ${adapter.label} again.`, "auth");
  const rules = await loadRules(row.clinicId);
  const today = dayInTz(now, rules.timezone);
  const records = await adapter.fetchAppointments(credentials, { fromDay: addDays(today, -SYNC_DAYS_BACK), toDay: addDays(today, SYNC_DAYS_AHEAD + 1) });
  const config = configOf(row.bookingConfig);
  const counts = emptyCounts();
  const sentByRevos = new Set(
    (
      await prisma.consultBooking.findMany({
        where: { clinicId: row.clinicId, crmProvider: provider, crmExternalId: { in: records.map((r) => r.externalId) } },
        select: { crmExternalId: true },
      })
    ).map((b) => b.crmExternalId),
  );

  for (const rec of records) {
    const startLocal = rec.startLocal ?? (rec.startUtc ? localInputValue(new Date(rec.startUtc), rules.timezone) : "");
    const startsAt = startLocal ? zonedTimeToUtc(startLocal, rules.timezone) : null;
    if (!startsAt) continue;
    counts.seen++;
    const consult = isConsult(rec, config);
    const fromRevos = sentByRevos.has(rec.externalId);
    const saved = await prisma.crmAppointment.upsert({
      where: { clinicId_provider_externalId: { clinicId: row.clinicId, provider, externalId: rec.externalId } },
      create: {
        clinicId: row.clinicId,
        provider,
        externalId: rec.externalId,
        personExternalId: rec.person.externalId,
        startsAt,
        startLocal,
        status: rec.status,
        serviceName: rec.serviceName,
        isConsult: consult,
        fromRevos,
        // RevOS booked it: nothing to do until the clinic changes it.
        ...(fromRevos ? { appliedKey: `${rec.status}|${startLocal}`, appliedAt: now } : {}),
      },
      update: { personExternalId: rec.person.externalId, startsAt, startLocal, status: rec.status, serviceName: rec.serviceName, isConsult: consult, lastSeenAt: now },
    });
    if (!consult) {
      counts.notConsult++;
      continue;
    }
    const key = `${rec.status}|${startLocal}`;
    if (saved.appliedKey === key) {
      counts.unchanged++;
      continue;
    }

    const lead = await leadFor(row.clinicId, provider, saved.leadId, rec, counts);
    if (!lead) {
      await prisma.crmAppointment.update({ where: { id: saved.id }, data: { appliedKey: key, appliedAt: now } });
      continue;
    }
    const outcome = await applyToLead(row.clinicId, lead, rec.status, startsAt, rules.timezone, now);
    if (outcome) counts[outcome === "crm_booked" ? "booked" : outcome === "crm_moved" ? "moved" : outcome === "crm_showed" ? "showed" : "cancelled"]++;
    else counts.unchanged++;
    await prisma.crmAppointment.update({ where: { id: saved.id }, data: { appliedKey: key, appliedAt: now, leadId: lead.id } });
  }

  await prisma.clinicIntegration.update({ where: { id: row.id }, data: { lastAppointmentsAt: now, appointmentsError: null } });
  if (counts.booked + counts.moved + counts.cancelled + counts.showed + counts.newLeads > 0) {
    await logAudit({ actorRole: "CRON", clinicId: row.clinicId, action: ACTION, targetType: "ClinicIntegration", targetId: row.id, metadata: { provider, ...counts } });
  }
  return counts;
}

async function leadFor(clinicId: string, provider: CrmProvider, leadId: string | null, rec: CrmAppointmentRecord, counts: ApptSyncCounts): Promise<LeadRow | null> {
  const select = { id: true, stage: true, apptAt: true } as const;
  if (leadId) {
    const l = await prisma.lead.findFirst({ where: { id: leadId, clinicId }, select });
    if (l) return l;
  }
  if (rec.person.externalId) {
    const l = await prisma.lead.findFirst({ where: { clinicId, source: provider, externalId: rec.person.externalId }, select });
    if (l) return l;
  }
  const phone = normalizePhone(rec.person.phone)?.slice(-10);
  if (!phone || phone.length !== 10) {
    counts.noPhone++;
    return null;
  }
  const byPhone = await prisma.lead.findUnique({ where: { clinicId_phone: { clinicId, phone } }, select });
  if (byPhone) return byPhone;
  counts.newLeads++;
  return prisma.lead.create({
    data: {
      clinicId,
      phone,
      firstName: rec.person.firstName,
      lastName: rec.person.lastName,
      email: rec.person.email,
      source: provider,
      externalId: rec.person.externalId,
      sourceStatus: "Booked in the clinic's CRM",
    },
    select,
  });
}

type Outcome = "crm_booked" | "crm_moved" | "crm_cancelled" | "crm_noshow" | "crm_showed";

/** Change the lead for what the CRM says; null when it already matches. */
async function applyToLead(clinicId: string, lead: LeadRow, status: string, startsAt: Date, tz: string, now: Date): Promise<Outcome | null> {
  const day = dayInTz(now, tz);
  const atThisTime = lead.apptAt?.getTime() === startsAt.getTime();
  let patch: Record<string, unknown> | null = null;
  let outcome: Outcome | null = null;
  if (ACTIVE.has(status)) {
    if (lead.stage === "dnc" || (lead.stage === "booked" && atThisTime)) return null;
    outcome = lead.stage === "booked" ? "crm_moved" : "crm_booked";
    patch = { stage: "booked", apptAt: startsAt, bookedVia: "clinic_crm", nextDueDay: null, callbackAt: null, needsTextDay: null, ...RESET_CONFIRMS };
  } else if (SHOWED.has(status)) {
    if (!(lead.stage === "booked" && atThisTime)) return null;
    outcome = "crm_showed";
    patch = applyMark("showed", day).patch;
  } else if (status === "cancelled" || status === "no_show") {
    if (!(lead.stage === "booked" && atThisTime)) return null;
    outcome = status === "cancelled" ? "crm_cancelled" : "crm_noshow";
    patch = applyMark(status === "cancelled" ? "cancelled" : "noshow", day).patch;
  }
  if (!patch || !outcome) return null;
  await prisma.$transaction([
    prisma.lead.updateMany({ where: { id: lead.id, clinicId }, data: patch }),
    prisma.leadActivity.create({ data: { leadId: lead.id, clinicId, userId: null, day, at: now, kind: "crm", outcome, scheduledAt: startsAt } }),
  ]);
  return outcome;
}

/**
 * Every integration with appointments on, one after another, until the time
 * budget runs out (the rest go next run). Errors are kept on the
 * integration (appointmentsError) and never stop the others.
 */
export async function runAppointmentSyncs(now = new Date(), budgetMs = 70_000) {
  const started = Date.now();
  const rows = await prisma.clinicIntegration.findMany({
    where: { status: "connected", appointmentsSync: true },
    orderBy: [{ lastAppointmentsAt: { sort: "asc", nulls: "first" } }],
    select: { id: true, clinicId: true, provider: true },
  });
  const results: { id: string; provider: string; ok: boolean; counts?: ApptSyncCounts; error?: string }[] = [];
  for (const r of rows) {
    if (Date.now() - started > budgetMs) break;
    try {
      results.push({ id: r.id, provider: r.provider, ok: true, counts: await syncIntegrationAppointments(r.id, now) });
    } catch (e) {
      const error = e instanceof CrmError ? e.message : "The sync failed; it will try again.";
      if (!(e instanceof CrmError)) console.error("[crm-appointments] sync failed", r.id, e instanceof Error ? e.message : e);
      await prisma.clinicIntegration.update({ where: { id: r.id }, data: { appointmentsError: error, lastAppointmentsAt: now } }).catch(() => undefined);
      await logAudit({ actorRole: "CRON", clinicId: r.clinicId, action: `${ACTION}_failed`, targetType: "ClinicIntegration", targetId: r.id, metadata: { provider: r.provider, error } });
      results.push({ id: r.id, provider: r.provider, ok: false, error });
    }
  }
  return { integrations: rows.length, ran: results.length, results };
}

/** Mindbody's webhook signature: "sha256=" + base64(HMAC-SHA256(raw body, messageSignatureKey)). */
export function mindbodySignatureOk(raw: string, header: string | null, key: string): boolean {
  if (!header || !key) return false;
  const expected = `sha256=${crypto.createHmac("sha256", key).update(raw, "utf8").digest("base64")}`;
  const a = Buffer.from(header);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

