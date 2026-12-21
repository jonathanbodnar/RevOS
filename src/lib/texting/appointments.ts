/**
 * Appointment texts: what the desk's results send, and the reminders cron.
 *
 * Desk hooks run after the desk has saved (outcome and update routes) and never
 * fail the desk request: every error is caught and logged here. Each status's
 * text goes only while it's switched on (Texting page → Status texts), in the
 * wording saved there (desk-texts.ts):
 *   - Booked → appt_booked. Rescheduled, or the time edited → appt_moved.
 *   - Cancelled, or the clinic says cancelled → appt_cancelled.
 *   - Call back → status_callback (when we'll call).
 *   - No answer or voicemail → status_noanswer, at most once a week a person.
 *   - Not interested → status_notinterested, at most once a month a person.
 *   - Morning-of confirmation call not reached (cna on d0, which puts them on
 *     the front-desk text list): with consent, appt_missed is sent and they
 *     come off that list; without it they stay on it.
 *   - "Read the script; they agreed" → the spoken consent record (consent.ts).
 *
 * Reminders (runReminders, every 15 minutes): booked leads with appointment
 * consent get appt_d2 / appt_d1 / appt_d0 when schedule.ts reminderDue says
 * so, once per (lead, kind, appointment time), so a moved appointment gets
 * its own reminders.
 */
import { prisma } from "../prisma";
import { logAudit } from "../audit";
import { formatPhone, normalizePhone } from "../phone";
import { loadRules } from "../call-center/access";
import { addressLine, REMINDER_KINDS, type ClinicTextInfo } from "./messages";
import { deskTextToSend, deskTextValues, noFollowUpText, statusForOutcome, type ApptTextKind, type DeskTextKey } from "./desk-texts";
import { consentBlock, reminderDue } from "./schedule";
import { loadTextingSettings, processQueue, queueText, textingNow, type SendResult, type TextingSettings } from "./send";
import { recordVerbalConsent } from "./consent";
import { flowSettingsCache, reminderTiming } from "../flows/config";

/** Name, one-line address, call-back number and time zone for a clinic's texts. */
export async function clinicTextInfo(clinicId: string): Promise<ClinicTextInfo | null> {
  const [clinic, number, rules] = await Promise.all([
    prisma.clinic.findUnique({ where: { id: clinicId }, select: { name: true, address: true, city: true, state: true, zip: true, phone: true } }),
    prisma.clinicPhoneNumber.findFirst({ where: { clinicId }, orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }], select: { e164: true } }),
    loadRules(clinicId),
  ]);
  if (!clinic) return null;
  const phone = number?.e164 ?? clinic.phone ?? null;
  return { name: clinic.name, address: addressLine(clinic), phone: phone ? formatPhone(phone) : null, tz: rules.timezone };
}

/** Queue one appointment text for a lead, in the saved wording. */
export async function queueApptText(
  kind: ApptTextKind,
  lead: { id: string; clinicId: string; phone: string; firstName?: string | null },
  apptAt: Date,
  opts: { sentById?: string | null; info?: ClinicTextInfo | null; settings?: TextingSettings } = {},
): Promise<SendResult | null> {
  const info = opts.info ?? (await clinicTextInfo(lead.clinicId));
  if (!info) return null;
  const settings = opts.settings ?? (await loadTextingSettings());
  const out = deskTextToSend(kind, settings.desk.templates, deskTextValues(info, apptAt, lead.firstName));
  if (out.fellBack) await fellBack(kind, lead);
  const body = out.text;
  return queueText(
    { phone: lead.phone, kind, body, clinicId: lead.clinicId, leadId: lead.id, refAt: apptAt, sentById: opts.sentById ?? null },
    { settings },
  );
}

/** A saved wording broke a rule once filled in, so the default went instead. */
async function fellBack(kind: string, lead: { id: string; clinicId: string }) {
  await logAudit({ actorRole: "SYSTEM", clinicId: lead.clinicId, action: "desk_texts.fallback", targetType: "Lead", targetId: lead.id, metadata: { kind } });
}

/** How long before the same status text can go to the same person again. */
const STATUS_TEXT_GAP_MS: Partial<Record<DeskTextKey, number>> = {
  status_noanswer: 7 * 86400_000,
  status_notinterested: 30 * 86400_000,
};

/**
 * A status text (call back, no answer, not interested) for a lead, unless the
 * same one went (or is waiting) within its gap. `at` is the call-back time.
 */
export async function queueStatusText(
  kind: "status_callback" | "status_noanswer" | "status_notinterested",
  lead: { id: string; clinicId: string; phone: string; firstName?: string | null },
  at: Date | null,
  opts: { sentById?: string | null; settings: TextingSettings; now?: Date },
): Promise<SendResult | null> {
  const gap = STATUS_TEXT_GAP_MS[kind];
  if (gap) {
    // Per person (their number), whichever lead the text was for.
    const since = new Date((opts.now ?? textingNow()).getTime() - gap);
    const phone = (normalizePhone(lead.phone) ?? lead.phone).slice(-10);
    const recent = await prisma.smsMessage.count({
      where: { phone, direction: "out", kind, status: { notIn: ["skipped", "failed"] }, createdAt: { gte: since } },
    });
    if (recent > 0) {
      await logAudit({ actorRole: "SYSTEM", clinicId: lead.clinicId, action: "sms.status_text_held", targetType: "Lead", targetId: lead.id, metadata: { kind, why: "sent_recently" } });
      return null;
    }
  }
  const info = await clinicTextInfo(lead.clinicId);
  if (!info) return null;
  const out = deskTextToSend(kind, opts.settings.desk.templates, deskTextValues(info, at, lead.firstName));
  if (out.fellBack) await fellBack(kind, lead);
  // A call back's text is about that time: it's dropped if the time changes before it goes.
  return queueText(
    { phone: lead.phone, kind, body: out.text, clinicId: lead.clinicId, leadId: lead.id, refAt: kind === "status_callback" ? at : null, sentById: opts.sentById ?? null },
    { settings: opts.settings },
  );
}

async function safely<T>(label: string, fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch (e) {
    console.error(`[texting] ${label} failed`, e instanceof Error ? e.message : e);
    return null;
  }
}

async function leadFor(clinicId: string, leadId: string) {
  return prisma.lead.findFirst({
    where: { id: leadId, clinicId },
    select: { id: true, clinicId: true, phone: true, firstName: true, stage: true, apptAt: true, callbackAt: true, needsTextDay: true },
  });
}

/** The desk's spoken-consent step, wrapped: the desk always gets an answer. */
export async function deskConsent(input: { clinicId: string; leadId: string; staffId: string; staffRole: string | null }) {
  return safely("desk consent", async () => {
    const lead = await leadFor(input.clinicId, input.leadId);
    if (!lead) return null;
    return recordVerbalConsent({ phone: lead.phone, clinicId: lead.clinicId, leadId: lead.id, staffId: input.staffId, staffRole: input.staffRole });
  });
}

/** Where a lead is after a no answer that still wants them back (not booked, lost or do-not-call). */
export const NO_ANSWER_STAGES = new Set(["cycle", "nurture", "resched"]);

/** Results that can send a text (the rest skip the lookups). */
const TEXTING_OUTCOMES = new Set(["book", "resch", "cancel", "cna", "cb", "na", "vm", "ni"]);

/**
 * After a call result is saved. Returns words to add to (or put in place of)
 * the desk's message, if any.
 */
export async function textsAfterOutcome(input: {
  clinicId: string;
  leadId: string;
  userId: string;
  userRole: string | null;
  outcome: string;
  touch?: string | null;
  textsOk?: boolean;
  apptBefore: Date | null;
  apptAfter: Date | null;
  /** The reason picked (Not interested, Cancelled, Not qualified), or null. */
  reason?: string | null;
  /** A double-dial's first voicemail: the agent dials again, so no text yet. */
  redialNext?: boolean;
}): Promise<{ append?: string; replace?: string }> {
  const out: { append?: string; replace?: string } = {};
  if (input.textsOk) {
    const r = await deskConsent({ clinicId: input.clinicId, leadId: input.leadId, staffId: input.userId, staffRole: input.userRole });
    out.append = r ? "Texts on." : "Couldn't save the text consent. Try again from Update without a call.";
  }
  if (!TEXTING_OUTCOMES.has(input.outcome)) return out;
  await safely(`after ${input.outcome}`, async () => {
    const lead = await leadFor(input.clinicId, input.leadId);
    if (!lead) return;
    const settings = await loadTextingSettings();
    const status = statusForOutcome(input.outcome);
    if (status && !settings.desk.statusOn[status]) return;
    const opts = { sentById: input.userId, settings };
    if (input.outcome === "book" && input.apptAfter) await queueApptText("appt_booked", lead, input.apptAfter, opts);
    else if (input.outcome === "resch" && input.apptAfter) await queueApptText("appt_moved", lead, input.apptAfter, opts);
    else if (input.outcome === "cancel" && input.apptBefore) await queueApptText("appt_cancelled", lead, input.apptBefore, opts);
    else if (input.outcome === "cb" && lead.stage === "nurture" && lead.callbackAt) await queueStatusText("status_callback", lead, lead.callbackAt, opts);
    // A double-dial's first voicemail keeps the lead open: text after the result that moves on.
    // A double-dial's first voicemail keeps the lead open for the second dial: no text yet.
    else if ((input.outcome === "na" || input.outcome === "vm") && !input.redialNext && NO_ANSWER_STAGES.has(lead.stage))
      await queueStatusText("status_noanswer", lead, null, opts);
    else if (input.outcome === "ni" && lead.stage === "lost") {
      // "Didn't ask to be contacted" and the like: never a follow-up offer.
      if (noFollowUpText(input.reason)) {
        await logAudit({ actorRole: "SYSTEM", clinicId: lead.clinicId, action: "sms.status_text_held", targetType: "Lead", targetId: lead.id, metadata: { kind: "status_notinterested", why: "reason_no_follow_up" } });
      } else await queueStatusText("status_notinterested", lead, null, opts);
    }
    else if (input.outcome === "cna" && input.touch === "d0" && lead.needsTextDay && lead.apptAt) {
      if (await textMissed(lead, input.userId)) {
        out.replace = "Not reached on the day. They agreed to texts, so we texted them instead of the front desk.";
      }
    }
  });
  return out;
}

/**
 * Morning-of call not reached: text them if we may, and take them off the
 * front-desk list only once the text is actually sent.
 */
async function textMissed(lead: { id: string; clinicId: string; phone: string; apptAt: Date | null }, userId: string): Promise<boolean> {
  const settings = await loadTextingSettings();
  if (!settings.smsEnabled || !settings.smsFromNumber) return false;
  const consent = await prisma.smsConsent.findUnique({ where: { phone: lead.phone } });
  if (consentBlock("appointments", "appt_missed", consent, settings.marketingEnabled)) return false;
  const r = await queueApptText("appt_missed", lead, lead.apptAt!, { sentById: userId, settings });
  if (r?.status !== "sent") return false;
  await prisma.lead.updateMany({ where: { id: lead.id, needsTextDay: { not: null } }, data: { needsTextDay: null } });
  return true;
}

/** After an "Update without a call": the clinic says cancelled, or the time was edited. */
export async function textsAfterMark(input: {
  clinicId: string;
  leadId: string;
  userId: string;
  action: string;
  mark?: string | null;
  apptBefore: Date | null;
  apptAfter: Date | null;
}): Promise<void> {
  if (!(input.action === "appt" || (input.action === "mark" && input.mark === "cancelled"))) return;
  await safely(`after ${input.action}`, async () => {
    const lead = await leadFor(input.clinicId, input.leadId);
    if (!lead) return;
    const settings = await loadTextingSettings();
    if (input.action === "mark" && input.mark === "cancelled" && input.apptBefore) {
      if (settings.desk.statusOn.cancel) await queueApptText("appt_cancelled", lead, input.apptBefore, { sentById: input.userId, settings });
    } else if (input.action === "appt" && input.apptAfter && input.apptAfter.getTime() !== input.apptBefore?.getTime()) {
      if (settings.desk.statusOn.resch) await queueApptText("appt_moved", lead, input.apptAfter, { sentById: input.userId, settings });
    }
  });
}

/** Outcomes that set the current appointment time (the "booked at" for reminders). */
const BOOKING_OUTCOMES = ["book", "resch", "appt", "crm_booked", "crm_moved"];
// A clinic's first reminder can be up to 7 days ahead (src/lib/flows/settings.ts).
const LOOK_AHEAD_MS = 7.5 * 86400_000;

/** The reminders cron: queue what's due, then retry everything queued. */
export async function runReminders() {
  const now = textingNow();
  const settings = await loadTextingSettings();
  if (!settings.smsEnabled) return { texting: "off" as const, checked: 0, queued: 0, queue: await processQueue() };
  const { checked, queued } = await queueDueReminders(now, settings);
  const queue = await processQueue();
  if (queued || queue.due) {
    await logAudit({ actorRole: "CRON", action: "sms.reminders.run", metadata: { checked, queued, ...queue } });
  }
  return { texting: "on" as const, checked, queued, queue };
}

async function queueDueReminders(now: Date, settings: TextingSettings): Promise<{ checked: number; queued: number }> {
  const clinics = await prisma.clinic.findMany({ where: { isActive: true }, select: { id: true } });
  if (!clinics.length) return { checked: 0, queued: 0 };
  const leads = await prisma.lead.findMany({
    // Consults the clinic booked in its own CRM get the clinic's reminders, not RevOS's on top.
    where: {
      clinicId: { in: clinics.map((c) => c.id) },
      stage: "booked",
      apptAt: { gt: now, lte: new Date(now.getTime() + LOOK_AHEAD_MS) },
      OR: [{ bookedVia: null }, { bookedVia: { not: "clinic_crm" } }],
    },
    select: { id: true, clinicId: true, phone: true, firstName: true, apptAt: true },
  });
  if (!leads.length) return { checked: 0, queued: 0 };
  const ids = leads.map((l) => l.id);
  const [consents, bookings, sent] = await Promise.all([
    prisma.smsConsent.findMany({
      where: { phone: { in: Array.from(new Set(leads.map((l) => l.phone))) }, appointments: true, optedOutAt: null },
      select: { phone: true },
    }),
    prisma.leadActivity.findMany({ where: { leadId: { in: ids }, outcome: { in: BOOKING_OUTCOMES } }, select: { leadId: true, at: true } }),
    prisma.smsMessage.findMany({
      where: { leadId: { in: ids }, direction: "out", kind: { in: [...REMINDER_KINDS] } },
      select: { leadId: true, kind: true, refAt: true },
    }),
  ]);
  const ok = new Set(consents.map((c) => c.phone));
  const bookedAt = new Map<string, Date>();
  for (const b of bookings) {
    const cur = bookedAt.get(b.leadId);
    if (!cur || b.at > cur) bookedAt.set(b.leadId, b.at);
  }
  // Once per (lead, kind, appointment time): a moved appointment gets its own.
  const done = new Set(sent.map((x) => `${x.leadId}|${x.kind}|${x.refAt?.toISOString()}`));
  const infos = new Map<string, ClinicTextInfo | null>();
  const flowSettings = flowSettingsCache();

  let queued = 0;
  for (const lead of leads) {
    if (!ok.has(lead.phone) || !lead.apptAt) continue;
    if (!infos.has(lead.clinicId)) infos.set(lead.clinicId, await clinicTextInfo(lead.clinicId));
    const info = infos.get(lead.clinicId);
    if (!info) continue;
    const timing = reminderTiming(await flowSettings(lead.clinicId));
    const kind = reminderDue({ now, apptAt: lead.apptAt, tz: info.tz, bookedAt: bookedAt.get(lead.id) ?? null, timing });
    if (!kind || done.has(`${lead.id}|${kind}|${lead.apptAt.toISOString()}`)) continue;
    const r = await safely("reminder", () => queueApptText(kind, lead, lead.apptAt!, { info, settings }));
    if (r) queued++;
  }
  return { checked: leads.length, queued };
}
