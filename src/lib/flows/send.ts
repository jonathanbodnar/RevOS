/**
 * Sending one flow text, once. Every flow text goes through here:
 *
 *   1. texting is on, and for account texts their own switch too (else
 *      nothing is recorded: the flow sends nothing);
 *   2. a FlowEvent row with the step's key is created first, so a second run
 *      (or two at once) finds the key taken and sends nothing;
 *   3. a phone we can text, consent for this kind of text (account texts
 *      need account-text consent; offers need offer consent and offers on),
 *      and wording that passes the texting checks: otherwise the event says
 *      why it was skipped and no text is queued;
 *   4. the texting queue (src/lib/texting/send.ts) does the rest: quiet
 *      hours, the Florida/Oklahoma cap, the offers cap, the Telnyx send and
 *      its `sms.sent` / `sms.failed` record (who, which kind, accepted or not).
 *
 * The sender is always Premier Wellness (the one A2P brand). The text is
 * stored with the patient (SmsMessage.customerId), so it shows on their profile.
 */
import { randomBytes } from "node:crypto";
import { after } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "../prisma";
import { logAudit } from "../audit";
import { usMobile } from "../phone";
import { KIND_PURPOSE, textProblems, type OutKind } from "../texting/messages";
import { consentBlock } from "../texting/schedule";
import { queueText, type TextingSettings } from "../texting/send";
import type { FlowKey } from "./settings";

export type FlowTextInput = {
  flow: FlowKey;
  /** The never-twice key ("welcome:<customer>", "receipt:<charge>", …). */
  key: string;
  clinicId: string | null;
  customerId: string | null;
  leadId?: string | null;
  phone: string | null | undefined;
  kind: OutKind;
  body: string;
  texting: TextingSettings;
};

export type FlowTextResult = {
  /** sent | queued (held by quiet hours or a cap) | skipped | failed | duplicate | off */
  status: string;
  reason?: string | null;
  smsId?: string;
};

export async function sendFlowText(input: FlowTextInput): Promise<FlowTextResult> {
  if (!input.texting.smsEnabled) return { status: "off", reason: "texting_off" };
  // Welcome, receipts, reminders and card texts wait for their own switch
  // (on only once the Telnyx campaign lists them). Nothing is recorded, so
  // they start cleanly when it's turned on.
  if (KIND_PURPOSE[input.kind] === "billing" && !input.texting.accountTextsEnabled) return { status: "off", reason: "account_texts_off" };
  // Looked up first so a step that's already done doesn't log a database
  // error every run; the unique key still settles two runs at once.
  if (await prisma.flowEvent.findUnique({ where: { key: input.key }, select: { id: true } })) return { status: "duplicate" };
  let eventId: string;
  try {
    const ev = await prisma.flowEvent.create({
      data: {
        flow: input.flow,
        key: input.key,
        clinicId: input.clinicId,
        customerId: input.customerId,
        leadId: input.leadId ?? null,
        status: "pending",
      },
    });
    eventId = ev.id;
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") return { status: "duplicate" };
    throw e;
  }

  const finish = async (result: FlowTextResult) => {
    await prisma.flowEvent.update({
      where: { id: eventId },
      data: { status: result.status, smsId: result.smsId ?? null, detail: result.reason?.slice(0, 120) ?? null },
    });
    await logAudit({
      actorRole: "SYSTEM",
      clinicId: input.clinicId,
      action: `flow.${input.flow}.${result.status}`,
      targetType: input.customerId ? "Customer" : input.leadId ? "Lead" : null,
      targetId: input.customerId ?? input.leadId ?? null,
      metadata: { key: input.key, kind: input.kind, smsId: result.smsId ?? null, reason: result.reason ?? null },
    });
    return result;
  };

  const phone = input.phone ? usMobile(input.phone) : null;
  if (!phone) return finish({ status: "skipped", reason: "no_phone" });
  const consent = await prisma.smsConsent.findUnique({ where: { phone } });
  const blocked = consentBlock(KIND_PURPOSE[input.kind], input.kind, consent, input.texting.marketingEnabled);
  if (blocked) return finish({ status: "skipped", reason: blocked });
  const problems = textProblems(input.body, input.kind);
  if (problems.length) {
    console.error(`[flows] ${input.flow} text not sent: ${problems.join("; ")}`);
    return finish({ status: "failed", reason: `bad_text: ${problems[0]}` });
  }
  const res = await queueText(
    {
      phone,
      kind: input.kind,
      body: input.body,
      clinicId: input.clinicId,
      leadId: input.leadId ?? null,
      customerId: input.customerId,
    },
    { settings: input.texting },
  );
  return finish({ status: res.status, reason: res.skipReason ?? res.error ?? null, smsId: res.id });
}

/** The https origin card links use (NEXT_PUBLIC_APP_URL), or null when it isn't https. */
export function linkOrigin(): string | null {
  const url = (process.env.NEXT_PUBLIC_APP_URL ?? "").trim().replace(/\/+$/, "");
  return /^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(url) ? url : null;
}

/**
 * The patient's save-card link for a flow text: their open one, else a new
 * one (the same kind of link the clinic's "update card" button makes). Null
 * when the app's URL isn't https (a text must never carry a local link).
 */
export async function saveCardLinkFor(input: {
  customerId: string;
  clinicId: string | null;
  flow: "failed_card" | "card_request";
  subscriptionId?: string | null;
  paymentScheduleId?: string | null;
}): Promise<string | null> {
  const origin = linkOrigin();
  if (!origin) return null;
  const open = await prisma.checkoutSession.findFirst({
    where: { customerId: input.customerId, mode: "save_card", status: "open", url: { startsWith: `${origin}/pay/save-card/` } },
    orderBy: { createdAt: "desc" },
    select: { id: true, url: true, metadataJson: true },
  });
  if (open) {
    // The link they already have now also stands for this plan, so a card
    // saved through it goes on the plan (afterCardSaved).
    if (input.paymentScheduleId) {
      let meta: Record<string, unknown> = {};
      try {
        meta = JSON.parse(open.metadataJson ?? "{}") as Record<string, unknown>;
      } catch {
        meta = {};
      }
      const ids = new Set(linkPlanIds(meta));
      if (!ids.has(input.paymentScheduleId)) {
        ids.add(input.paymentScheduleId);
        await prisma.checkoutSession.update({ where: { id: open.id }, data: { metadataJson: JSON.stringify({ ...meta, paymentScheduleIds: [...ids] }) } });
      }
    }
    return open.url;
  }
  const token = randomBytes(24).toString("hex");
  const url = `${origin}/pay/save-card/${token}`;
  const sess = await prisma.checkoutSession.create({
    data: {
      clinicId: input.clinicId,
      customerId: input.customerId,
      token,
      url,
      amountCents: 0,
      description: "save-card",
      mode: "save_card",
      status: "open",
      metadataJson: JSON.stringify({
        clinicId: input.clinicId,
        customerId: input.customerId,
        flow: input.flow,
        ...(input.subscriptionId ? { subscriptionId: input.subscriptionId } : {}),
        ...(input.paymentScheduleId ? { paymentScheduleIds: [input.paymentScheduleId] } : {}),
      }),
    },
  });
  await logAudit({
    actorRole: "SYSTEM",
    clinicId: input.clinicId,
    action: "save_card_link.create",
    targetType: "CheckoutSession",
    targetId: sess.id,
    metadata: { flow: input.flow, customerId: input.customerId },
  });
  return url;
}

/** The payment plans a save-card link was sent for (declined installments). */
export function linkPlanIds(meta: { paymentScheduleIds?: unknown; paymentScheduleId?: unknown }): string[] {
  const out = Array.isArray(meta.paymentScheduleIds) ? meta.paymentScheduleIds.filter((x): x is string => typeof x === "string") : [];
  if (typeof meta.paymentScheduleId === "string") out.push(meta.paymentScheduleId);
  return Array.from(new Set(out));
}

/** Never let a flow break the request or run that triggered it. */
export async function safely<T>(label: string, fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch (e) {
    console.error(`[flows] ${label} failed`, e instanceof Error ? e.message : e);
    return null;
  }
}

/**
 * Run flow work after the response has gone (Next's `after()`), so a payment,
 * a fee or a billing run never waits on texting. Returns "deferred" then.
 * Outside a request (tests, scripts) `after()` throws, and the work runs now
 * instead and its result comes back. Never throws.
 */
export async function afterResponse<T>(label: string, fn: () => Promise<T>): Promise<T | "deferred" | null> {
  try {
    after(async () => {
      await safely(label, fn);
    });
    return "deferred";
  } catch {
    return safely(label, fn);
  }
}

/** Account texts (purpose "billing") go only while their own switch is on, on top of texting. */
export function accountTextsOn(texting: Pick<TextingSettings, "smsEnabled" | "accountTextsEnabled">): boolean {
  return texting.smsEnabled && texting.accountTextsEnabled;
}
