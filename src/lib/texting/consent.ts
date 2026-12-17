/**
 * Text consent: the current state per phone (SmsConsent) and the permanent
 * record (AuditLog `sms_consent.*`, never purged).
 *
 *   - Web form (/text-reminders): exactly the boxes they checked.
 *   - Desk (spoken yes to the approved script): appointment texts, and a text
 *     asking them to reply YES for offers.
 *   - YES to that text (double opt-in, Telnyx's verbal marketing rule): offers.
 *   - STOP (and the other opt-out words): `optedOutAt` set, flags kept.
 *   - START / UNSTOP: `optedOutAt` cleared; a number we've never seen gets
 *     appointment texts.
 * Each opt-in that turns texts on sends the approved opt-in confirmation.
 */
import { prisma } from "../prisma";
import { logAudit } from "../audit";
import {
  MARKETING_OPT_IN_CONFIRMATION,
  OPT_IN_CONFIRMATION,
  OPT_IN_PATH,
  VERBAL_OPT_IN_CONFIRMATION,
  VERBAL_OPT_IN_SCRIPT,
  VERBAL_SCRIPT_VERSION,
} from "../sms-program";
import { loadRules } from "../call-center/access";
import { dayInTz } from "../call-center/time";
import { YES_ASK_KINDS } from "./messages";
import { loadTextingSettings, queueText, textingNow, type SendResult, type TextingSettings } from "./send";

export const WEB_SOURCE = `web:${OPT_IN_PATH}`;
export const DESK_SOURCE = "desk:verbal";
export const YES_SOURCE = "sms:YES";

/**
 * After the public form saved its AuditLog record: the current state is
 * exactly the boxes checked (a fresh yes also clears an old STOP), and any yes
 * gets the opt-in confirmation.
 */
export async function recordWebConsent(input: { phone: string; appointments: boolean; marketing: boolean; billing?: boolean }): Promise<SendResult | null> {
  const any = input.appointments || input.marketing || !!input.billing;
  // The account box only when the page showed it; otherwise that flag stays.
  const billing = input.billing !== undefined ? { billing: input.billing } : {};
  await prisma.smsConsent.upsert({
    where: { phone: input.phone },
    create: { phone: input.phone, appointments: input.appointments, marketing: input.marketing, ...billing, source: WEB_SOURCE },
    update: { appointments: input.appointments, marketing: input.marketing, ...billing, source: WEB_SOURCE, ...(any ? { optedOutAt: null } : {}) },
  });
  if (!any) return null;
  return queueText({ phone: input.phone, kind: "optin_confirm", body: OPT_IN_CONFIRMATION });
}

/**
 * The account-texts box on the pay page or the save-card page (checked).
 * The AuditLog record (the proof: wording, version, where, IP) is written
 * first and must save; then the state. Database only: the opt-in confirmation
 * is `accountOptInText`, sent after the response.
 *
 * A yes clears an old STOP for account texts only: the box is about account
 * texts, so a number that had replied STOP gets appointment texts and offers
 * switched off rather than back on.
 */
export async function recordAccountConsent(input: {
  phone: string;
  /** "web:/pay" or "web:/pay/save-card". */
  source: string;
  clinicId: string | null;
  customerId: string;
  disclosure: string;
  disclosureVersion: string;
  ip: string;
  userAgent: string | null;
}): Promise<{ changed: boolean }> {
  await prisma.auditLog.create({
    data: {
      actorRole: "PUBLIC",
      clinicId: input.clinicId,
      action: "sms_consent.opt_in",
      targetType: "Phone",
      targetId: input.phone,
      metadata: JSON.stringify({
        source: input.source,
        appointments: false,
        marketing: false,
        billing: true,
        customerId: input.customerId,
        accountDisclosureVersion: input.disclosureVersion,
        disclosures: { billing: input.disclosure },
        ip: input.ip,
        userAgent: input.userAgent?.slice(0, 300) ?? null,
      }),
    },
  });
  const existing = await prisma.smsConsent.findUnique({ where: { phone: input.phone } });
  const changed = !existing || !existing.billing || !!existing.optedOutAt;
  await prisma.smsConsent.upsert({
    where: { phone: input.phone },
    create: { phone: input.phone, appointments: false, marketing: false, billing: true, source: input.source },
    update: {
      billing: true,
      optedOutAt: null,
      source: input.source,
      // After a STOP, only account texts come back.
      ...(existing?.optedOutAt ? { appointments: false, marketing: false } : {}),
    },
  });
  return { changed };
}

/** The approved opt-in confirmation after the account-texts box turned them on (only once account texts are switched on). */
export async function accountOptInText(input: { phone: string; clinicId: string | null; customerId: string; settings?: TextingSettings }): Promise<SendResult | null> {
  const settings = input.settings ?? (await loadTextingSettings());
  if (!settings.smsEnabled || !settings.accountTextsEnabled) return null;
  return queueText({ phone: input.phone, kind: "optin_confirm", body: OPT_IN_CONFIRMATION, clinicId: input.clinicId, customerId: input.customerId }, { settings });
}

/**
 * A spoken yes to the approved script on a call. The AuditLog record is
 * written first and must save (it's the proof); then the state, a line in the
 * lead's history, and the confirmation that asks them to reply YES for offers.
 * Offers are never turned on here (only by that YES: recordMarketingYes), and
 * an old marketing or account-texts yes doesn't come back after a STOP.
 */
export async function recordVerbalConsent(input: {
  phone: string;
  clinicId: string;
  leadId: string;
  staffId: string;
  staffRole: string | null;
}): Promise<SendResult> {
  const now = textingNow();
  await prisma.auditLog.create({
    data: {
      actorId: input.staffId,
      actorRole: input.staffRole,
      clinicId: input.clinicId,
      action: "sms_consent.opt_in",
      targetType: "Phone",
      targetId: input.phone,
      metadata: JSON.stringify({
        source: DESK_SOURCE,
        appointments: true,
        marketing: false,
        staffId: input.staffId,
        clinicId: input.clinicId,
        leadId: input.leadId,
        script: VERBAL_OPT_IN_SCRIPT,
        scriptVersion: VERBAL_SCRIPT_VERSION,
        // Offers wait for a YES to this text (double opt-in).
        confirmation: VERBAL_OPT_IN_CONFIRMATION,
        at: now.toISOString(),
      }),
    },
  });
  const existing = await prisma.smsConsent.findUnique({ where: { phone: input.phone } });
  // Offers need the YES to the confirmation text: after a STOP, offers and
  // account texts stay off until they agree to those again.
  const keepMarketing = !!existing && !existing.optedOutAt && existing.marketing;
  const keepBilling = !!existing && !existing.optedOutAt && existing.billing;
  await prisma.smsConsent.upsert({
    where: { phone: input.phone },
    create: { phone: input.phone, appointments: true, marketing: false, source: DESK_SOURCE },
    update: { appointments: true, marketing: keepMarketing, billing: keepBilling, optedOutAt: null, source: DESK_SOURCE },
  });
  await prisma.leadActivity.create({
    data: {
      leadId: input.leadId,
      clinicId: input.clinicId,
      userId: input.staffId,
      day: dayInTz(now, (await loadRules(input.clinicId)).timezone),
      at: now,
      kind: "mark",
      outcome: "texts_ok",
    },
  });
  return queueText({
    phone: input.phone,
    kind: "optin_ask",
    body: VERBAL_OPT_IN_CONFIRMATION,
    clinicId: input.clinicId,
    leadId: input.leadId,
    sentById: input.staffId,
  });
}

/**
 * A YES to the confirmation after a spoken yes: the second step of Telnyx's
 * double opt-in for offers. Counts only when that confirmation is the newest
 * text asking for a YES in the last 7 days (a later appointment reminder means
 * the YES confirms the appointment instead), and never after a STOP. Recorded
 * like any opt-in (AuditLog first, then the state), then the approved answer.
 * Returns whether the YES was taken as offers consent.
 */
export async function recordMarketingYes(input: { phone: string; messageId: string; clinicId: string | null; leadId: string | null }): Promise<boolean> {
  const now = textingNow();
  const [ask] = await prisma.smsMessage.findMany({
    where: {
      phone: input.phone,
      direction: "out",
      kind: { in: [...YES_ASK_KINDS] },
      status: { in: ["sent", "delivered"] },
      createdAt: { gte: new Date(now.getTime() - 7 * 86400_000) },
    },
    orderBy: { createdAt: "desc" },
    take: 1,
    select: { id: true, kind: true, clinicId: true, leadId: true },
  });
  if (!ask || ask.kind !== "optin_ask") return false;
  const existing = await prisma.smsConsent.findUnique({ where: { phone: input.phone } });
  if (!existing || existing.optedOutAt) return false;
  if (existing.marketing) return true;
  const clinicId = ask.clinicId ?? input.clinicId;
  await prisma.auditLog.create({
    data: {
      actorRole: "PUBLIC",
      clinicId,
      action: "sms_consent.opt_in",
      targetType: "Phone",
      targetId: input.phone,
      metadata: JSON.stringify({
        source: YES_SOURCE,
        appointments: existing.appointments,
        marketing: true,
        doubleOptIn: true,
        askMessageId: ask.id,
        replyMessageId: input.messageId,
        confirmation: VERBAL_OPT_IN_CONFIRMATION,
        at: now.toISOString(),
      }),
    },
  });
  await prisma.smsConsent.upsert({
    where: { phone: input.phone },
    create: { phone: input.phone, appointments: existing.appointments, marketing: true, source: YES_SOURCE },
    update: { marketing: true, source: YES_SOURCE },
  });
  await queueText({ phone: input.phone, kind: "marketing_confirm", body: MARKETING_OPT_IN_CONFIRMATION, clinicId, leadId: ask.leadId ?? input.leadId });
  return true;
}

/** STOP and friends. Returns whether this changed anything (only then is the confirmation sent). */
export async function optOut(phone: string, keyword: string): Promise<{ changed: boolean }> {
  const now = textingNow();
  const existing = await prisma.smsConsent.findUnique({ where: { phone } });
  const wasOut = !!existing?.optedOutAt;
  await prisma.smsConsent.upsert({
    where: { phone },
    create: { phone, appointments: false, marketing: false, source: "sms:STOP", optedOutAt: now },
    update: wasOut ? {} : { optedOutAt: now },
  });
  await logAudit({
    actorRole: "PUBLIC",
    action: "sms_consent.opt_out",
    targetType: "Phone",
    targetId: phone,
    metadata: {
      source: "sms:STOP",
      keyword: keyword.slice(0, 20),
      appointments: existing?.appointments ?? false,
      marketing: existing?.marketing ?? false,
      alreadyOptedOut: wasOut,
    },
  });
  return { changed: !wasOut };
}

/**
 * START / UNSTOP: texts back on with the flags they had. A number we've never
 * seen, or one with no yes on file, gets appointment texts; offers only ever
 * come back if they had ticked the offers box on the web form, and a number
 * that only agreed to account texts gets only those back.
 */
export async function optIn(phone: string, keyword: string): Promise<void> {
  const existing = await prisma.smsConsent.findUnique({ where: { phone } });
  const appointments = existing ? existing.appointments || (!existing.marketing && !existing.billing) : true;
  const marketing = existing?.marketing ?? false;
  await prisma.smsConsent.upsert({
    where: { phone },
    create: { phone, appointments: true, marketing: false, source: "sms:START" },
    update: { optedOutAt: null, source: "sms:START", appointments },
  });
  await logAudit({
    actorRole: "PUBLIC",
    action: "sms_consent.opt_in",
    targetType: "Phone",
    targetId: phone,
    metadata: { source: "sms:START", keyword: keyword.slice(0, 20), appointments, marketing, ...(existing?.billing ? { billing: true } : {}) },
  });
}
