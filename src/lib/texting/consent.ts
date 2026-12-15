/**
 * Text consent: the current state per phone (SmsConsent) and the permanent
 * record (AuditLog `sms_consent.*`, never purged).
 *
 *   - Web form (/text-reminders): exactly the boxes they checked. The only
 *     source of marketing consent (prior express written consent).
 *   - Desk (spoken yes to the approved script): appointment texts only.
 *   - STOP (and the other opt-out words): `optedOutAt` set, flags kept.
 *   - START / UNSTOP: `optedOutAt` cleared; a number we've never seen gets
 *     appointment texts.
 * Each opt-in that turns texts on sends the approved opt-in confirmation.
 */
import { prisma } from "../prisma";
import { logAudit } from "../audit";
import { OPT_IN_CONFIRMATION, OPT_IN_PATH, VERBAL_OPT_IN_SCRIPT, VERBAL_SCRIPT_VERSION } from "../sms-program";
import { loadRules } from "../call-center/access";
import { dayInTz } from "../call-center/time";
import { loadTextingSettings, queueText, textingNow, type SendResult, type TextingSettings } from "./send";

export const WEB_SOURCE = `web:${OPT_IN_PATH}`;
export const DESK_SOURCE = "desk:verbal";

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
 * lead's history, and the opt-in confirmation. Marketing is never turned on
 * here, and an old marketing or account-texts yes doesn't come back after a STOP.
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
        at: now.toISOString(),
      }),
    },
  });
  const existing = await prisma.smsConsent.findUnique({ where: { phone: input.phone } });
  // The script covers appointment texts only: after a STOP, offers and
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
    kind: "optin_confirm",
    body: OPT_IN_CONFIRMATION,
    clinicId: input.clinicId,
    leadId: input.leadId,
    sentById: input.staffId,
  });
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
