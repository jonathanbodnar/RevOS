/**
 * The text queue. Every outgoing text is a SmsMessage row first (body
 * encrypted), then an attempt to send it. Before each attempt, in order:
 *
 *   1. texting is switched on (else skipped `texting_off`; the row still records it);
 *   2. a from-number is set;
 *   3. appointment texts: the appointment hasn't passed or changed;
 *   4. consent for this kind of text (schedule.ts consentBlock);
 *   5. quiet hours (held: `sendAfter` = when the window opens);
 *   6. offers: at most 4 a month per person (else skipped);
 *   7. Florida/Oklahoma area codes: at most 3 automated texts in 24 hours (held).
 *
 * Held rows stay `queued`; the cron (processQueue) retries them when due.
 * Each attempt that reaches a decision writes one AuditLog row (`sms.sent`,
 * `sms.failed`, `sms.skipped`: who it went to, the kind, whether Telnyx took
 * it; never the body), and texts tied to a lead (other than keyword answers)
 * add a "Text sent" line to its desk history.
 */
import type { SmsMessage } from "@prisma/client";
import { resolveDeskTexts, type DeskTextSettings } from "./desk-texts";
import { prisma } from "../prisma";
import { logAudit } from "../audit";
import { decryptField, encryptField, isDecryptFailure } from "../encryption";
import { normalizePhone, usMobile } from "../phone";
import { defaultHelpText } from "../sms-program";
import { loadRules } from "../call-center/access";
import { DEFAULT_RULES } from "../call-center/rules";
import { telnyx, TelnyxError, toE164 } from "../call-center/telnyx";
import { dayInTz } from "../call-center/time";
import { APPT_KINDS, BOOKED_KINDS, KIND_PURPOSE, REMINDER_KINDS, TEXT_KIND_LABEL, plainText, type OutKind, type Purpose } from "./messages";
import {
  CAP_COUNTED_PURPOSES,
  MARKETING_MONTHLY_CAP,
  capHoldUntil,
  consentBlock,
  inCappedState,
  marketingMonthStart,
  quietHoursUntil,
  type SkipReason,
} from "./schedule";

type SendFn = (input: { from: string; to: string; text: string; messagingProfileId?: string | null }) => Promise<{ id: string }>;
type Deps = { send: SendFn; now: () => Date };
const deps: Deps = { send: (i) => telnyx.sendMessage(i), now: () => new Date() };

/** Tests swap the Telnyx send and the clock. */
export function setTextingDeps(d: Partial<Deps>): () => void {
  const prev = { ...deps };
  Object.assign(deps, d);
  return () => Object.assign(deps, prev);
}
export function textingNow(): Date {
  return deps.now();
}

/** A row being sent is taken for this long, so the cron and an immediate send never both send it. */
const LEASE_MS = 2 * 60_000;
const SENT = ["sent", "delivered"];

export type TextingSettings = {
  smsEnabled: boolean;
  marketingEnabled: boolean;
  /** Account texts (the flows' welcome, receipts, reminders and card texts): their own switch. */
  accountTextsEnabled: boolean;
  smsFromNumber: string | null;
  telnyxMessagingProfileId: string | null;
  /** The HELP reply in use (the saved one, else the default). */
  helpText: string;
  /** The saved HELP reply (null = default). */
  smsHelpText: string | null;
  /** The desk's texts: wording, which statuses send one, and the reasons (desk-texts.ts). */
  desk: DeskTextSettings;
};

export async function loadTextingSettings(): Promise<TextingSettings> {
  const s = await prisma.callCenterSettings.findUnique({ where: { id: "default" } });
  return {
    smsEnabled: !!s?.smsEnabled,
    marketingEnabled: !!s?.marketingEnabled,
    accountTextsEnabled: !!s?.accountTextsEnabled,
    smsFromNumber: s?.smsFromNumber ?? null,
    telnyxMessagingProfileId: s?.telnyxMessagingProfileId ?? null,
    helpText: s?.smsHelpText?.trim() || defaultHelpText(),
    smsHelpText: s?.smsHelpText ?? null,
    desk: resolveDeskTexts(s ?? null),
  };
}

export type QueueInput = {
  phone: string;
  kind: OutKind;
  body: string;
  /** Defaults to the kind's purpose (KIND_PURPOSE). */
  purpose?: Purpose;
  clinicId?: string | null;
  leadId?: string | null;
  /** The patient the text is about (flow texts), so it shows on their profile. */
  customerId?: string | null;
  /** The appointment the text is about. */
  refAt?: Date | null;
  sentById?: string | null;
};

export type SendResult = {
  id: string;
  status: string;
  skipReason?: string | null;
  sendAfter?: Date | null;
  error?: string | null;
};

type Ctx = { settings?: TextingSettings; tz?: Map<string, string> };

/** Record a text and try to send it now. Never throws for a text that can't go; the row says why. */
export async function queueText(input: QueueInput, ctx: Ctx = {}): Promise<SendResult> {
  const phone = usMobile(input.phone);
  const row = await prisma.smsMessage.create({
    data: {
      phone: phone ?? (normalizePhone(input.phone) ?? "").slice(-10),
      direction: "out",
      kind: input.kind,
      purpose: input.purpose ?? KIND_PURPOSE[input.kind],
      body: encryptField(plainText(input.body)) ?? "",
      clinicId: input.clinicId ?? null,
      leadId: input.leadId ?? null,
      customerId: input.customerId ?? null,
      refAt: input.refAt ?? null,
      sentById: input.sentById ?? null,
      status: phone ? "queued" : "skipped",
      skipReason: phone ? null : "invalid_phone",
    },
  });
  if (!phone) {
    await audit(row, "sms.skipped", { skipReason: "invalid_phone" });
    return { id: row.id, status: "skipped", skipReason: "invalid_phone" };
  }
  return attemptSend(row.id, ctx);
}

/** Retry every queued text that's due (the cron). */
export async function processQueue(limit = 200) {
  const now = deps.now();
  const due = await prisma.smsMessage.findMany({
    where: { direction: "out", status: "queued", OR: [{ sendAfter: null }, { sendAfter: { lte: now } }] },
    orderBy: { createdAt: "asc" },
    take: limit,
    select: { id: true },
  });
  const ctx: Ctx = { settings: await loadTextingSettings(), tz: new Map() };
  const counts = { due: due.length, sent: 0, failed: 0, skipped: 0, held: 0 };
  for (const r of due) {
    const res = await attemptSend(r.id, ctx);
    if (res.status === "sent") counts.sent++;
    else if (res.status === "failed") counts.failed++;
    else if (res.status === "skipped") counts.skipped++;
    else counts.held++;
  }
  return counts;
}

type Decision = { send: true } | { skip: SkipReason } | { hold: Date };

async function clinicTz(clinicId: string | null, ctx: Ctx): Promise<string> {
  if (!clinicId) return DEFAULT_RULES.timezone;
  const hit = ctx.tz?.get(clinicId);
  if (hit) return hit;
  const tz = (await loadRules(clinicId)).timezone;
  ctx.tz?.set(clinicId, tz);
  return tz;
}

async function decide(row: SmsMessage, settings: TextingSettings, now: Date, ctx: Ctx): Promise<Decision> {
  if (!settings.smsEnabled) return { skip: "texting_off" };
  if (!settings.smsFromNumber) return { skip: "no_from_number" };
  const kind = row.kind as OutKind;
  const purpose = row.purpose as Purpose;
  // Account texts have their own switch, checked at every try: a text held by
  // quiet hours or a cap doesn't go once it's been turned off.
  if (purpose === "billing" && !settings.accountTextsEnabled) return { skip: "account_texts_off" };

  if (APPT_KINDS.has(kind) && row.refAt && row.refAt <= now) return { skip: "appointment_passed" };
  // Status texts held a while (quiet hours) go only while the lead is still where the text assumes.
  if (row.kind.startsWith("status_") && row.leadId) {
    const lead = await prisma.lead.findUnique({ where: { id: row.leadId }, select: { stage: true, callbackAt: true } });
    const still =
      !!lead &&
      (row.kind === "status_callback"
        ? lead.stage === "nurture" && !!row.refAt && lead.callbackAt?.getTime() === row.refAt.getTime() && row.refAt > now
        : row.kind === "status_noanswer"
          ? ["cycle", "nurture", "resched"].includes(lead.stage)
          : lead.stage === "lost");
    if (!still) return { skip: "status_changed" };
  }
  if (BOOKED_KINDS.has(kind) && row.leadId) {
    const lead = await prisma.lead.findUnique({ where: { id: row.leadId }, select: { stage: true, apptAt: true } });
    if (!lead || lead.stage !== "booked" || lead.apptAt?.getTime() !== row.refAt?.getTime()) return { skip: "appointment_changed" };
  }

  const consent = await prisma.smsConsent.findUnique({ where: { phone: row.phone } });
  const blocked = consentBlock(purpose, kind, consent, settings.marketingEnabled);
  if (blocked) return { skip: blocked };

  const tz = await clinicTz(row.clinicId, ctx);
  // "Tomorrow" in a held reminder would be wrong the next day.
  if ((REMINDER_KINDS as readonly string[]).includes(kind) && dayInTz(now, tz) !== dayInTz(row.createdAt, tz)) return { skip: "too_late" };
  const quiet = quietHoursUntil(now, purpose, tz, row.phone);
  if (quiet) return { hold: quiet };

  if (purpose === "marketing") {
    const thisMonth = await prisma.smsMessage.count({
      where: { phone: row.phone, direction: "out", purpose: "marketing", status: { in: SENT }, sentAt: { gte: marketingMonthStart(now) } },
    });
    if (thisMonth >= MARKETING_MONTHLY_CAP) return { skip: "monthly_cap" };
  }
  if (inCappedState(row.phone)) {
    const recent = await prisma.smsMessage.findMany({
      where: {
        phone: row.phone,
        direction: "out",
        purpose: { in: CAP_COUNTED_PURPOSES },
        status: { in: SENT },
        sentAt: { gt: new Date(now.getTime() - 86400_000) },
      },
      select: { sentAt: true },
    });
    const until = capHoldUntil(now, row.phone, purpose, recent.map((r) => r.sentAt!).filter(Boolean));
    if (until) return { hold: until };
  }
  return { send: true };
}

/** One attempt at one queued row. */
export async function attemptSend(id: string, ctx: Ctx = {}): Promise<SendResult> {
  const now = deps.now();
  const lease = await prisma.smsMessage.updateMany({
    where: { id, status: "queued", OR: [{ sendAfter: null }, { sendAfter: { lte: now } }] },
    data: { sendAfter: new Date(now.getTime() + LEASE_MS) },
  });
  const row = await prisma.smsMessage.findUnique({ where: { id } });
  if (!row) return { id, status: "missing" };
  if (!lease.count) return { id, status: row.status, skipReason: row.skipReason, sendAfter: row.sendAfter };

  const settings = ctx.settings ?? (await loadTextingSettings());
  const d = await decide(row, settings, now, ctx);
  if ("skip" in d) {
    await prisma.smsMessage.update({ where: { id }, data: { status: "skipped", skipReason: d.skip, sendAfter: null } });
    await audit(row, "sms.skipped", { skipReason: d.skip });
    return { id, status: "skipped", skipReason: d.skip };
  }
  if ("hold" in d) {
    await prisma.smsMessage.update({ where: { id }, data: { sendAfter: d.hold } });
    return { id, status: "queued", sendAfter: d.hold };
  }

  const from = settings.smsFromNumber!;
  const text = decryptField(row.body);
  if (!text || isDecryptFailure(text)) {
    const error = "The text couldn't be read (check FIELD_ENCRYPTION_KEY).";
    await prisma.smsMessage.update({ where: { id }, data: { status: "failed", error, sendAfter: null } });
    await audit(row, "sms.failed", { error: "unreadable" });
    return { id, status: "failed", error };
  }
  try {
    const r = await deps.send({ from, to: toE164(row.phone), text, messagingProfileId: settings.telnyxMessagingProfileId });
    await prisma.smsMessage.update({
      where: { id },
      data: { status: "sent", telnyxMessageId: r.id, sentAt: now, fromNumber: from, sendAfter: null, error: null },
    });
    await audit(row, "sms.sent", { messageId: r.id, accepted: true });
    // Keyword answers aren't worth a history line (the STOP/START/YES line is there).
    if (row.leadId && row.purpose !== "reply") {
      await leadTextActivity({ leadId: row.leadId, outcome: "sms_out", note: TEXT_KIND_LABEL[row.kind as OutKind] ?? row.kind, now });
    }
    return { id, status: "sent" };
  } catch (e) {
    const code = e instanceof TelnyxError ? e.code ?? String(e.status) : "error";
    const error = (e instanceof TelnyxError ? `${e.message}${e.code ? ` (${e.code})` : ""}` : "The text couldn't be sent.").slice(0, 300);
    await prisma.smsMessage.update({ where: { id }, data: { status: "failed", error, sendAfter: null } });
    await audit(row, "sms.failed", { accepted: false, code });
    return { id, status: "failed", error };
  }
}

function audit(row: SmsMessage, action: string, extra: Record<string, unknown>) {
  return logAudit({
    actorId: row.sentById,
    actorRole: "SYSTEM",
    clinicId: row.clinicId,
    action,
    targetType: "Phone",
    targetId: row.phone,
    metadata: { smsId: row.id, kind: row.kind, purpose: row.purpose, leadId: row.leadId, ...(row.customerId ? { customerId: row.customerId } : {}), ...extra },
  });
}

/**
 * A line in the lead's desk history (kind "sms"). The note is encrypted:
 * for texts they sent, it is their words.
 */
export async function leadTextActivity(input: {
  leadId: string;
  outcome: string;
  note?: string | null;
  scheduledAt?: Date | null;
  now: Date;
}) {
  const lead = await prisma.lead.findUnique({ where: { id: input.leadId }, select: { clinicId: true } });
  if (!lead) return;
  const tz = (await loadRules(lead.clinicId)).timezone;
  await prisma.leadActivity.create({
    data: {
      leadId: input.leadId,
      clinicId: lead.clinicId,
      userId: null,
      day: dayInTz(input.now, tz),
      at: input.now,
      kind: "sms",
      outcome: input.outcome,
      scheduledAt: input.scheduledAt ?? null,
      note: input.note ? encryptField(input.note) : null,
    },
  });
}
