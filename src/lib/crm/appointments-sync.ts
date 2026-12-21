/**
 * Two-way CRM: consults booked, moved or cancelled in the clinic's own CRM
 * come into RevOS, so the call desk and the implementor's flash sheet see the
 * clinic's real schedule. (RevOS → CRM is src/lib/schedule/bookings-server.ts.)
 *
 * Each run reads yesterday to 30 days ahead (adapter.fetchAppointments) and
 * keeps one CrmAppointment row per CRM appointment, written only when it
 * changed. RevOS's own decisions always win over what the CRM merely still
 * shows, so the rules are conservative:
 *  - Only upcoming appointments change a lead (a past one is recorded, never
 *    applied: the desk and the flash sheet already said what happened).
 *  - Only consults (the service the clinic books consults as, or any service
 *    named "consult"). Other visits are recorded, not applied.
 *  - Acted on once per change (appliedKey = status|time), so a change made in
 *    RevOS that the CRM doesn't have yet is never undone by the next run.
 *  - Per lead, cancels first, then bookings: a consult re-made at the same
 *    time ends booked.
 *  - Booked: a lead that isn't booked gets booked (bookedVia "clinic_crm"),
 *    unless RevOS cancelled that very consult (its ConsultBooking at that time
 *    is cancelled or moved). A lead booked at another time is moved only when
 *    the clinic made that booking too (bookedVia "clinic_crm"), or it's the
 *    appointment RevOS sent and the clinic moved it. Do-not-call leads stay.
 *  - Cancelled / no-show at the time the lead is booked for, once the
 *    appointment was seen booked (or RevOS sent it): back to rebooks, as the
 *    desk's marks; RevOS's booking row says so.
 *  - Arrived / completed at that time: showed.
 *  - A new lead only for an upcoming booked consult of someone who isn't
 *    already the clinic's patient; a phone match must have the same first name
 *    (when both are known) to move or cancel a lead that's booked.
 * Each change is one LeadActivity (kind "crm": crm_booked | crm_moved |
 * crm_cancelled | crm_noshow | crm_showed). RevOS sends no texts for them and
 * doesn't add its reminders to the clinic's own (texting/appointments.ts).
 *
 * One sync per integration at a time (appointmentsSyncingUntil). Runs every
 * 10 minutes (/api/cron/crm-appointments), and at once for a Mindbody site that
 * sends a webhook. Rows more than 2 days past are pruned (Mindbody's terms
 * limit keeping its data).
 */
import crypto from "crypto";
import { Prisma } from "@prisma/client";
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
/** How long one sync may hold an integration. */
const LEASE_MS = 5 * 60_000;
const PRUNE_AFTER_MS = 2 * 86_400_000;
const ACTION = "crm.appointments.sync";

export type ApptSyncCounts = {
  seen: number;
  notConsult: number;
  past: number;
  unchanged: number;
  booked: number;
  moved: number;
  cancelled: number;
  showed: number;
  newLeads: number;
  /** Left alone: RevOS has a different, newer say for that lead. */
  kept: number;
  noPhone: number;
};

const emptyCounts = (): ApptSyncCounts => ({ seen: 0, notConsult: 0, past: 0, unchanged: 0, booked: 0, moved: 0, cancelled: 0, showed: 0, newLeads: 0, kept: 0, noPhone: 0 });

/** A consult: the service the clinic books consults as, else a service named "consult". No service shown: counted. */
export function isConsult(rec: Pick<CrmAppointmentRecord, "serviceId" | "serviceName">, bookingConfig: Record<string, string>): boolean {
  const consultIds = [bookingConfig.serviceId, bookingConfig.sessionTypeId].filter(Boolean);
  if (rec.serviceId && consultIds.includes(rec.serviceId)) return true;
  if (rec.serviceName) return /consult/i.test(rec.serviceName);
  return !rec.serviceId;
}

type LeadRow = { id: string; stage: string; apptAt: Date | null; bookedVia: string | null; firstName: string | null };
const LEAD_SELECT = { id: true, stage: true, apptAt: true, bookedVia: true, firstName: true } as const;

const firstWord = (s: string | null | undefined) => (s ?? "").trim().split(/\s+/)[0]?.toLowerCase() ?? "";
/** The same person: first names agree, or one isn't known. */
const sameName = (a: string | null | undefined, b: string | null | undefined) => !firstWord(a) || !firstWord(b) || firstWord(a) === firstWord(b);

type Actor = { role: string; id?: string | null };

/**
 * Sync one connected integration's appointments. Returns null when another
 * sync holds it. Throws CrmError on a CRM problem.
 */
export async function syncIntegrationAppointments(integrationId: string, now = new Date(), actor: Actor = { role: "CRON" }): Promise<ApptSyncCounts | null> {
  const row = await prisma.clinicIntegration.findUnique({
    where: { id: integrationId },
    select: { id: true, clinicId: true, provider: true, status: true, credentials: true, bookingConfig: true, appointmentsSync: true, updatedAt: true },
  });
  if (!row || row.status !== "connected" || !row.appointmentsSync || !(CRM_PROVIDERS as readonly string[]).includes(row.provider)) return emptyCounts();
  const clinic = await prisma.clinic.findUnique({ where: { id: row.clinicId }, select: { isActive: true } });
  if (!clinic?.isActive) return emptyCounts();
  // The lease (also leaves updatedAt alone: "the clinic's CRM" is the most recently updated one).
  const lease = new Date(now.getTime() + LEASE_MS);
  const got = await prisma.clinicIntegration.updateMany({
    where: { id: row.id, OR: [{ appointmentsSyncingUntil: null }, { appointmentsSyncingUntil: { lt: now } }] },
    data: { appointmentsSyncingUntil: lease, updatedAt: row.updatedAt },
  });
  if (got.count !== 1) return null;
  try {
    return await syncHeld(row, now, actor);
  } finally {
    // Only our own lease (a sync that ran past it may have been followed by another).
    await prisma.clinicIntegration
      .updateMany({ where: { id: row.id, appointmentsSyncingUntil: lease }, data: { appointmentsSyncingUntil: null, updatedAt: row.updatedAt } })
      .catch(() => undefined);
  }
}

async function syncHeld(
  row: { id: string; clinicId: string; provider: string; credentials: string | null; bookingConfig: unknown; updatedAt: Date },
  now: Date,
  actor: Actor,
): Promise<ApptSyncCounts> {
  const provider = row.provider as CrmProvider;
  const adapter = adapterFor(provider);
  if (!adapter.fetchAppointments) throw new CrmError(`${adapter.label} can't send RevOS its appointments.`, "unavailable");
  const credentials = readCredentials(row.credentials);
  if (!credentials) throw new CrmError(`Connect ${adapter.label} again.`, "auth");
  const rules = await loadRules(row.clinicId);
  const tz = rules.timezone;
  const today = dayInTz(now, tz);
  const config = configOf(row.bookingConfig);
  const records = await adapter.fetchAppointments(credentials, {
    fromDay: addDays(today, -SYNC_DAYS_BACK),
    toDay: addDays(today, SYNC_DAYS_AHEAD + 1),
    config,
    nowLocal: localInputValue(now, tz),
  });
  const counts = emptyCounts();

  const ids = records.map((r) => r.externalId);
  const [saved, sentByRevos] = await Promise.all([
    prisma.crmAppointment.findMany({ where: { clinicId: row.clinicId, provider, externalId: { in: ids } } }),
    prisma.consultBooking.findMany({ where: { clinicId: row.clinicId, crmProvider: provider, crmExternalId: { in: ids } }, select: { crmExternalId: true, leadId: true } }),
  ]);
  const savedBy = new Map(saved.map((s) => [s.externalId, s]));
  const revosLead = new Map(sentByRevos.map((b) => [b.crmExternalId!, b.leadId]));

  type Work = { rec: CrmAppointmentRecord; startLocal: string; startsAt: Date; consult: boolean; key: string; prev: (typeof saved)[number] | undefined };
  const work: Work[] = [];
  for (const rec of records) {
    const startLocal = rec.startLocal ?? (rec.startUtc ? localInputValue(new Date(rec.startUtc), tz) : "");
    const startsAt = startLocal ? zonedTimeToUtc(startLocal, tz) : null;
    if (!startsAt) continue;
    counts.seen++;
    work.push({ rec, startLocal, startsAt, consult: isConsult(rec, config), key: `${rec.status}|${startLocal}`, prev: savedBy.get(rec.externalId) });
  }

  // Record what changed (rows that didn't change aren't written).
  for (const w of work) {
    const fromRevos = revosLead.has(w.rec.externalId);
    const fields = {
      personExternalId: w.rec.person.externalId,
      startsAt: w.startsAt,
      startLocal: w.startLocal,
      status: w.rec.status,
      serviceName: w.rec.serviceName,
      isConsult: w.consult,
      fromRevos: fromRevos || (w.prev?.fromRevos ?? false),
    };
    const changed = !w.prev || w.prev.status !== fields.status || w.prev.startLocal !== fields.startLocal || w.prev.isConsult !== fields.isConsult || w.prev.fromRevos !== fields.fromRevos;
    if (!changed) continue;
    const leadId = w.prev?.leadId ?? revosLead.get(w.rec.externalId) ?? null;
    // RevOS sent it: nothing to do until the clinic changes it.
    const initial = !w.prev && fromRevos ? { appliedKey: w.key, appliedAt: now } : {};
    w.prev = await prisma.crmAppointment.upsert({
      where: { clinicId_provider_externalId: { clinicId: row.clinicId, provider, externalId: w.rec.externalId } },
      create: { clinicId: row.clinicId, provider, externalId: w.rec.externalId, leadId, ...fields, ...initial },
      update: { ...fields, lastSeenAt: now, ...(leadId && !w.prev?.leadId ? { leadId } : {}) },
    });
  }

  // Per lead: cancels and no-shows first, then bookings, so a consult re-made at the same time ends booked.
  const order = (w: Work) => (w.rec.status === "cancelled" || w.rec.status === "no_show" ? 0 : w.rec.status === "booked" ? 2 : 1);
  const todo = work.filter((w) => {
    if (!w.consult) {
      counts.notConsult++;
      return false;
    }
    if (w.prev?.appliedKey === w.key) {
      counts.unchanged++;
      return false;
    }
    return true;
  });
  todo.sort((a, b) => order(a) - order(b));
  const applied: { id: string; key: string; leadId: string | null }[] = [];

  for (const w of todo) {
    // A booking only counts while it's upcoming; a cancel, no-show or show is
    // marked after the fact (each needs the lead booked at that very time).
    const pastBooking = w.rec.status === "booked" && w.startsAt <= now;
    const found = pastBooking ? null : await leadFor(row.clinicId, provider, w, w.rec.status === "booked", counts);
    const lead = found?.lead ?? null;
    if (pastBooking) counts.past++;
    else if (lead) {
      const outcome = await applyToLead(row.clinicId, lead, w, now, tz, work, counts, found!.byPhoneOnly);
      if (outcome) counts[outcome === "crm_booked" ? "booked" : outcome === "crm_moved" ? "moved" : outcome === "crm_showed" ? "showed" : "cancelled"]++;
    }
    if (w.prev) applied.push({ id: w.prev.id, key: w.key, leadId: lead?.id ?? null });
  }
  for (const a of applied) {
    await prisma.crmAppointment.update({ where: { id: a.id }, data: { appliedKey: a.key, appliedAt: now, ...(a.leadId ? { leadId: a.leadId } : {}) } });
  }

  // Past rows go: nothing is done with them, and the CRMs' terms limit keeping their data.
  await prisma.crmAppointment.deleteMany({ where: { clinicId: row.clinicId, provider, startsAt: { lt: new Date(now.getTime() - PRUNE_AFTER_MS) } } });
  await prisma.clinicIntegration.updateMany({ where: { id: row.id }, data: { lastAppointmentsAt: now, appointmentsError: null, updatedAt: row.updatedAt } });
  if (counts.booked + counts.moved + counts.cancelled + counts.showed + counts.newLeads > 0 || actor.role !== "CRON") {
    await logAudit({ actorId: actor.id ?? null, actorRole: actor.role, clinicId: row.clinicId, action: ACTION, targetType: "ClinicIntegration", targetId: row.id, metadata: { provider, ...counts } });
  }
  return counts;
}

/** The phones a CRM gives for someone, as 10 digits. */
function phonesOf(rec: CrmAppointmentRecord): string[] {
  const all = [rec.person.phone, ...(rec.person.phones ?? [])].map((p) => normalizePhone(p)?.slice(-10)).filter((p): p is string => !!p && p.length === 10);
  return Array.from(new Set(all));
}

type Found = { lead: LeadRow; byPhoneOnly: boolean };

async function leadFor(clinicId: string, provider: CrmProvider, w: { rec: CrmAppointmentRecord; prev?: { leadId: string | null } | null }, mayCreate: boolean, counts: ApptSyncCounts): Promise<Found | null> {
  if (w.prev?.leadId) {
    const l = await prisma.lead.findFirst({ where: { id: w.prev.leadId, clinicId }, select: LEAD_SELECT });
    if (l) return { lead: l, byPhoneOnly: false };
  }
  if (w.rec.person.externalId) {
    const l = await prisma.lead.findFirst({ where: { clinicId, source: provider, externalId: w.rec.person.externalId }, select: LEAD_SELECT });
    if (l) return { lead: l, byPhoneOnly: false };
  }
  const phones = phonesOf(w.rec);
  if (!phones.length) {
    counts.noPhone++;
    return null;
  }
  const byPhone = await prisma.lead.findFirst({ where: { clinicId, phone: { in: phones } }, select: LEAD_SELECT });
  if (byPhone) return { lead: byPhone, byPhoneOnly: true };
  if (!mayCreate) return null;
  // Someone already the clinic's patient isn't a lead for the call center.
  const patient = await prisma.customer.findFirst({ where: { clinicId, phone: { in: phones } }, select: { id: true } });
  if (patient) return null;
  try {
    const created = await prisma.lead.create({
      data: {
        clinicId,
        phone: phones[0],
        firstName: w.rec.person.firstName,
        lastName: w.rec.person.lastName,
        email: w.rec.person.email,
        source: provider,
        externalId: w.rec.person.externalId,
        sourceStatus: "Booked in the clinic's CRM",
      },
      select: LEAD_SELECT,
    });
    counts.newLeads++;
    return { lead: created, byPhoneOnly: false };
  } catch (e) {
    // Another run made it a moment ago.
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
      const l = await prisma.lead.findFirst({ where: { clinicId, phone: phones[0] }, select: LEAD_SELECT });
      return l ? { lead: l, byPhoneOnly: false } : null;
    }
    throw e;
  }
}

type Outcome = "crm_booked" | "crm_moved" | "crm_cancelled" | "crm_noshow" | "crm_showed";

/** Change the lead for what the CRM says (an upcoming consult); null when it stays as it is. */
async function applyToLead(
  clinicId: string,
  lead: LeadRow,
  w: { rec: CrmAppointmentRecord; startsAt: Date; prev?: { appliedKey: string | null; fromRevos: boolean; firstSeenAt?: Date } | null },
  now: Date,
  tz: string,
  batch: { rec: CrmAppointmentRecord; startsAt: Date }[],
  counts: ApptSyncCounts,
  byPhoneOnly: boolean,
): Promise<Outcome | null> {
  const day = dayInTz(now, tz);
  const status = w.rec.status;
  const atThisTime = lead.apptAt?.getTime() === w.startsAt.getTime();
  const seenBooked = !!w.prev?.appliedKey?.startsWith("booked|") || !!w.prev?.fromRevos;
  // RevOS's own row for this lead at this time (what the desk or a sheet booked).
  const booking = await prisma.consultBooking.findFirst({
    where: { clinicId, leadId: lead.id, apptAt: w.startsAt },
    orderBy: { createdAt: "desc" },
    select: { id: true, crmStatus: true, cancelledAt: true, changedAt: true },
  });
  let patch: Record<string, unknown> | null = null;
  let outcome: Outcome | null = null;

  if (status === "booked") {
    if (atThisTime && lead.stage === "booked") {
      // The clinic has it: its "to enter" row is done.
      if (booking?.crmStatus === "to_enter") await prisma.consultBooking.update({ where: { id: booking.id }, data: { crmStatus: "entered", enteredAt: now } });
      return null;
    }
    if (lead.stage === "dnc") return kept(counts);
    // RevOS cancelled or moved this very consult: the CRM just hasn't caught up.
    if (booking && (booking.cancelledAt || booking.changedAt)) return kept(counts);
    // Or RevOS cancelled or moved one of this lead's consults since the CRM's appointment was first seen
    // (a move then a cancel leaves no row at this time).
    const since = w.prev?.firstSeenAt ?? new Date(now.getTime() - 30 * 86_400_000);
    const revosChanged = await prisma.consultBooking.findFirst({
      where: { clinicId, leadId: lead.id, updatedAt: { gte: since }, OR: [{ cancelledAt: { not: null } }, { changedAt: { not: null } }] },
      select: { id: true },
    });
    if (revosChanged && lead.stage !== "booked") return kept(counts);
    // A shared phone: someone else's consult doesn't book this lead.
    if (byPhoneOnly && !sameName(lead.firstName, w.rec.person.firstName)) return kept(counts);
    if (lead.stage === "booked") {
      const movedByClinic = lead.bookedVia === "clinic_crm" || (!!w.prev?.fromRevos && seenBooked);
      if (!movedByClinic || (lead.apptAt && lead.apptAt > now && !sameName(lead.firstName, w.rec.person.firstName))) return kept(counts);
      outcome = "crm_moved";
      // A move keeps who booked it (a call-center booking stays the call center's).
      patch = { apptAt: w.startsAt, nextDueDay: null, callbackAt: null, needsTextDay: null, ...RESET_CONFIRMS };
    } else if (lead.stage === "showed") {
      return kept(counts);
    } else {
      outcome = "crm_booked";
      patch = { stage: "booked", apptAt: w.startsAt, bookedVia: "clinic_crm", nextDueDay: null, callbackAt: null, needsTextDay: null, ...RESET_CONFIRMS };
    }
  } else if (status === "arrived" || status === "completed") {
    if (!(lead.stage === "booked" && atThisTime)) return null;
    outcome = "crm_showed";
    patch = applyMark("showed", day).patch;
  } else if (status === "cancelled" || status === "no_show") {
    if (!(lead.stage === "booked" && atThisTime) || !seenBooked) return null;
    if (!sameName(lead.firstName, w.rec.person.firstName)) return kept(counts);
    // The same consult booked again at this time in this read: it stays booked.
    if (batch.some((b) => b.rec !== w.rec && b.rec.status === "booked" && b.startsAt.getTime() === w.startsAt.getTime() && samePerson(b.rec, w.rec))) return null;
    outcome = status === "cancelled" ? "crm_cancelled" : "crm_noshow";
    patch = applyMark(status === "cancelled" ? "cancelled" : "noshow", day).patch;
  }
  if (!patch || !outcome) return null;
  // Only if the lead is still as read (another change in between wins).
  const done = await prisma.$transaction(async (tx) => {
    const r = await tx.lead.updateMany({ where: { id: lead.id, clinicId, stage: lead.stage, apptAt: lead.apptAt }, data: patch! });
    if (r.count !== 1) return false;
    await tx.leadActivity.create({ data: { leadId: lead.id, clinicId, userId: null, day, at: now, kind: "crm", outcome: outcome!, scheduledAt: w.startsAt } });
    if (booking && (outcome === "crm_cancelled" || outcome === "crm_noshow") && !booking.cancelledAt) {
      // The clinic ended it in its CRM: nothing for them to cancel there.
      await tx.consultBooking.update({ where: { id: booking.id }, data: { cancelledAt: now, cancelNeedsCrm: false } });
    }
    if (outcome === "crm_moved" && lead.apptAt) {
      // The clinic moved it in its CRM: RevOS's row follows, and there's nothing left to enter or change there.
      const old = await tx.consultBooking.findFirst({ where: { clinicId, leadId: lead.id, apptAt: lead.apptAt, cancelledAt: null }, orderBy: { createdAt: "desc" }, select: { id: true, crmStatus: true } });
      if (old) await tx.consultBooking.update({ where: { id: old.id }, data: { apptAt: w.startsAt, ...(old.crmStatus === "to_enter" ? { crmStatus: "entered", enteredAt: now } : {}) } });
    }
    return true;
  });
  return done ? outcome : null;
}

function samePerson(a: CrmAppointmentRecord, b: CrmAppointmentRecord): boolean {
  if (a.person.externalId && b.person.externalId) return a.person.externalId === b.person.externalId;
  return phonesOf(a).some((p) => phonesOf(b).includes(p));
}

function kept(counts: ApptSyncCounts): null {
  counts.kept++;
  return null;
}

/**
 * Every integration with appointments on, one after another, until the time
 * budget runs out (the rest go next run). A CRM refusing RevOS's key turns
 * two-way off (with why, on the Bookings tab); other errors are kept and
 * tried again.
 */
export async function runAppointmentSyncs(now = new Date(), budgetMs = 70_000) {
  const started = Date.now();
  const rows = await prisma.clinicIntegration.findMany({
    where: { status: "connected", appointmentsSync: true, clinic: { isActive: true } },
    orderBy: [{ lastAppointmentsAt: { sort: "asc", nulls: "first" } }],
    select: { id: true, clinicId: true, provider: true, updatedAt: true },
  });
  const results: { id: string; provider: string; ok: boolean; counts?: ApptSyncCounts | null; error?: string }[] = [];
  for (const r of rows) {
    if (Date.now() - started > budgetMs) break;
    try {
      results.push({ id: r.id, provider: r.provider, ok: true, counts: await syncIntegrationAppointments(r.id, now) });
    } catch (e) {
      const error = e instanceof CrmError ? e.message : "The sync failed; it will try again.";
      if (!(e instanceof CrmError)) console.error("[crm-appointments] sync failed", r.id, e instanceof Error ? e.message : e);
      const off = e instanceof CrmError && (e.kind === "auth" || e.kind === "input");
      await prisma.clinicIntegration
        .updateMany({
          where: { id: r.id },
          data: { appointmentsError: off ? `Turned off: ${error}` : error, lastAppointmentsAt: now, updatedAt: r.updatedAt, ...(off ? { appointmentsSync: false } : {}) },
        })
        .catch(() => undefined);
      await logAudit({ actorRole: "CRON", clinicId: r.clinicId, action: `${ACTION}_failed`, targetType: "ClinicIntegration", targetId: r.id, metadata: { provider: r.provider, error, turnedOff: off } });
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
