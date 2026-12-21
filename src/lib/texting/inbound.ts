/**
 * Telnyx messaging webhooks (they arrive on /api/webhooks/telnyx with the call
 * events, signature already checked):
 *
 *   - message.sent / message.finalized: the delivery status of a text we sent
 *     (payload.to[0].status: delivered, or delivery_failed / sending_failed).
 *   - message.received: a text to our number. It's stored (body encrypted),
 *     then answered by keyword:
 *       STOP, STOPALL, UNSUBSCRIBE, CANCEL, END, QUIT, OPTOUT, REVOKE → opt out
 *         + the opt-out confirmation (once);
 *       START, UNSTOP → opt back in + the opt-in confirmation;
 *       HELP, INFO → the HELP reply;
 *       YES, Y, CONFIRM → confirms the appointment the latest appointment text
 *         (last 7 days) was about, if it's still ahead: `confirmedAt` (the
 *         confirmation calls stop), a desk history line, and a reply;
 *       anything else → a "They texted" line in the desk history.
 *
 * Idempotent: an incoming text is keyed on its Telnyx message id (unique), and
 * status updates only move a text forward.
 */
import { Prisma } from "@prisma/client";
import { prisma } from "../prisma";
import { logAudit } from "../audit";
import { encryptField } from "../encryption";
import { normalizePhone } from "../phone";
import { OPT_IN_CONFIRMATION, OPT_OUT_CONFIRMATION } from "../sms-program";
import { BOOKED_KINDS, classifyReply } from "./messages";
import { appointmentText } from "./desk-texts";
import { clinicTextInfo } from "./appointments";
import { optIn, optOut, recordMarketingYes } from "./consent";
import { leadTextActivity, loadTextingSettings, queueText, textingNow } from "./send";

type MessagePayload = {
  id?: string;
  direction?: string;
  text?: string;
  from?: { phone_number?: string } | string;
  to?: { phone_number?: string; status?: string }[];
  errors?: { code?: string | number; title?: string; detail?: string }[];
};

export type MessagingEvent = { id?: string; event_type?: string; payload?: MessagePayload };

export function isMessagingEvent(type: string | undefined): boolean {
  return !!type && type.startsWith("message.");
}

export async function handleMessagingEvent(event: MessagingEvent): Promise<void> {
  const p = event.payload ?? {};
  switch (event.event_type) {
    case "message.sent":
      if (p.id) await prisma.smsMessage.updateMany({ where: { telnyxMessageId: p.id, direction: "out", status: "queued" }, data: { status: "sent" } });
      return;
    case "message.finalized":
      return onFinalized(p);
    case "message.received":
      return onReceived(p);
    default:
      return;
  }
}

function errorText(p: MessagePayload): string {
  const e = p.errors?.[0];
  if (!e) return "Not delivered";
  return [e.title, e.detail].filter(Boolean).join(": ").slice(0, 250) + (e.code ? ` (${e.code})` : "");
}

async function onFinalized(p: MessagePayload) {
  if (!p.id) return;
  const status = p.to?.[0]?.status;
  if (status === "delivered") {
    await prisma.smsMessage.updateMany({
      where: { telnyxMessageId: p.id, direction: "out", status: { in: ["queued", "sent"] } },
      data: { status: "delivered" },
    });
  } else if (status === "delivery_failed" || status === "sending_failed") {
    const error = errorText(p);
    const r = await prisma.smsMessage.updateMany({
      where: { telnyxMessageId: p.id, direction: "out", status: { in: ["queued", "sent"] } },
      data: { status: "failed", error },
    });
    if (r.count) {
      const row = await prisma.smsMessage.findUnique({ where: { telnyxMessageId: p.id }, select: { id: true, phone: true, kind: true, clinicId: true } });
      await logAudit({
        actorRole: "SYSTEM",
        clinicId: row?.clinicId ?? null,
        action: "sms.delivery_failed",
        targetType: "Phone",
        targetId: row?.phone ?? null,
        metadata: { smsId: row?.id ?? null, kind: row?.kind ?? null, messageId: p.id, status, code: p.errors?.[0]?.code ?? null },
      });
    }
  }
  // delivery_unconfirmed: the carrier never said; it stays "sent".
}

/** The lead(s) an incoming text is about: the one we last texted (30 days), else their latest leads. */
async function leadsForPhone(phone: string, now: Date): Promise<{ id: string; clinicId: string }[]> {
  const last = await prisma.smsMessage.findFirst({
    where: { phone, direction: "out", leadId: { not: null }, createdAt: { gte: new Date(now.getTime() - 30 * 86400_000) } },
    orderBy: { createdAt: "desc" },
    select: { leadId: true },
  });
  if (last?.leadId) {
    const lead = await prisma.lead.findUnique({ where: { id: last.leadId }, select: { id: true, clinicId: true } });
    if (lead) return [lead];
  }
  return prisma.lead.findMany({ where: { phone }, orderBy: { updatedAt: "desc" }, take: 3, select: { id: true, clinicId: true } });
}

/** The patient an incoming text is about: the one a flow text last went to (30 days), if any. */
async function customerForPhone(phone: string, now: Date): Promise<{ customerId: string; clinicId: string | null } | null> {
  const last = await prisma.smsMessage.findFirst({
    where: { phone, direction: "out", customerId: { not: null }, createdAt: { gte: new Date(now.getTime() - 30 * 86400_000) } },
    orderBy: { createdAt: "desc" },
    select: { customerId: true, clinicId: true },
  });
  return last?.customerId ? { customerId: last.customerId, clinicId: last.clinicId ?? null } : null;
}

async function onReceived(p: MessagePayload) {
  if (!p.id) return;
  if (p.direction && p.direction !== "inbound") return;
  const fromRaw = typeof p.from === "string" ? p.from : p.from?.phone_number;
  const phone = normalizePhone(fromRaw);
  if (!phone || phone.length !== 10) return;
  if (await prisma.smsMessage.findUnique({ where: { telnyxMessageId: p.id }, select: { id: true } })) return;

  const now = textingNow();
  const text = String(p.text ?? "").slice(0, 2000);
  const keyword = classifyReply(text);
  const leads = await leadsForPhone(phone, now);
  const patient = await customerForPhone(phone, now);
  try {
    await prisma.smsMessage.create({
      data: {
        phone,
        direction: "in",
        kind: "inbound",
        purpose: "reply",
        body: encryptField(text) ?? "",
        status: "received",
        telnyxMessageId: p.id,
        fromNumber: fromRaw ?? null,
        clinicId: leads[0]?.clinicId ?? patient?.clinicId ?? null,
        leadId: leads[0]?.id ?? null,
        ...(patient ? { customerId: patient.customerId } : {}),
        sentAt: now,
      },
    });
  } catch (e) {
    // A retried webhook racing the first delivery: already stored, already answered.
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") return;
    throw e;
  }
  await logAudit({
    actorRole: "PUBLIC",
    clinicId: leads[0]?.clinicId ?? null,
    action: "sms.received",
    targetType: "Phone",
    targetId: phone,
    metadata: { keyword: keyword ?? "message", messageId: p.id, leads: leads.length },
  });

  const reply = {
    phone,
    clinicId: leads[0]?.clinicId ?? patient?.clinicId ?? null,
    leadId: leads[0]?.id ?? null,
    ...(patient ? { customerId: patient.customerId } : {}),
  };
  if (keyword === "stop") {
    const { changed } = await optOut(phone, text.trim());
    for (const l of leads) await leadTextActivity({ leadId: l.id, outcome: "sms_stop", now });
    if (changed) await queueText({ ...reply, kind: "stop", body: OPT_OUT_CONFIRMATION });
    return;
  }
  if (keyword === "start") {
    await optIn(phone, text.trim());
    for (const l of leads) await leadTextActivity({ leadId: l.id, outcome: "sms_start", now });
    await queueText({ ...reply, kind: "start", body: OPT_IN_CONFIRMATION });
    return;
  }
  if (keyword === "help") {
    const settings = await loadTextingSettings();
    await queueText({ ...reply, kind: "help", body: settings.helpText });
    return;
  }
  // YES answers the newest text that asked for one: the offers question after
  // a spoken yes, or an appointment reminder.
  if (keyword === "yes" && ((await recordMarketingYes({ phone, messageId: p.id, clinicId: reply.clinicId, leadId: reply.leadId })) || (await confirmByText(phone, now)))) return;
  for (const l of leads) await leadTextActivity({ leadId: l.id, outcome: "sms_in", note: text || "(empty text)", now });
}

/**
 * YES: the latest appointment text to this number in the last 7 days whose
 * lead is still booked for a time ahead. Returns false when there's nothing
 * to confirm (the YES then goes to the desk like any other text).
 */
async function confirmByText(phone: string, now: Date): Promise<boolean> {
  const texts = await prisma.smsMessage.findMany({
    where: {
      phone,
      direction: "out",
      kind: { in: [...BOOKED_KINDS] },
      status: { in: ["sent", "delivered"] },
      leadId: { not: null },
      createdAt: { gte: new Date(now.getTime() - 7 * 86400_000) },
    },
    orderBy: { createdAt: "desc" },
    take: 10,
    select: { leadId: true },
  });
  const seen = new Set<string>();
  for (const t of texts) {
    if (!t.leadId || seen.has(t.leadId)) continue;
    seen.add(t.leadId);
    const lead = await prisma.lead.findUnique({
      where: { id: t.leadId },
      select: { id: true, clinicId: true, phone: true, firstName: true, stage: true, apptAt: true, confirmedAt: true },
    });
    if (!lead || lead.stage !== "booked" || !lead.apptAt || lead.apptAt <= now) continue;
    await prisma.lead.updateMany({ where: { id: lead.id, stage: "booked", confirmedAt: null }, data: { confirmedAt: now } });
    await leadTextActivity({ leadId: lead.id, outcome: "conf", scheduledAt: lead.apptAt, now });
    const info = await clinicTextInfo(lead.clinicId);
    if (info) {
      await queueText({
        phone,
        kind: "confirm_reply",
        body: appointmentText("confirm_reply", info, lead.apptAt, { templates: (await loadTextingSettings()).desk.templates, firstName: lead.firstName }),
        clinicId: lead.clinicId,
        leadId: lead.id,
        refAt: lead.apptAt,
      });
    }
    return true;
  }
  return false;
}
