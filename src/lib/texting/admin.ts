/**
 * The super admin's texting pages: settings, connecting the number to Telnyx
 * messaging, a test text, and offers (marketing).
 *
 * Telnyx (API v2), as RevOS uses it. The shapes follow Telnyx's OpenAPI spec,
 * but these calls haven't been run against a live account yet:
 *   - GET  /phone_numbers?filter[phone_number]=+1…  → the number's id and its
 *     `messaging_profile_id` (null when it has none);
 *   - PATCH /messaging_profiles/{id} {webhook_url, webhook_api_version:"2"};
 *   - POST /messaging_profiles {name, webhook_url, webhook_api_version:"2",
 *     whitelisted_destinations:["US"]};
 *   - PATCH /phone_numbers/{id}/messaging {messaging_profile_id}.
 * The 10DLC campaign itself is assigned to the number in the Telnyx portal.
 */
import { prisma } from "../prisma";
import { decryptField, encryptField } from "../encryption";
import { webhookUrlFor } from "../call-center/phone-setup";
import { telnyx, TelnyxError, toE164 } from "../call-center/telnyx";
import { OPT_IN_CONFIRMATION } from "../sms-program";
import { offerProblems, TEST_TEXT } from "./messages";
import { MARKETING_MONTHLY_CAP, marketingMonthStart } from "./schedule";
import { loadTextingSettings, processQueue, queueText, textingNow } from "./send";

export type SettingsPatch = Partial<{
  smsEnabled: boolean;
  marketingEnabled: boolean;
  accountTextsEnabled: boolean;
  smsFromNumber: string | null;
  smsHelpText: string | null;
}>;

/** Save settings; refuses to turn texting on without a number. Returns what changed (names only). */
export async function updateTextingSettings(patch: SettingsPatch): Promise<{ ok: true; changed: string[] } | { ok: false; error: string }> {
  const cur = await loadTextingSettings();
  const next = { ...cur, ...patch };
  if (next.smsEnabled && !next.smsFromNumber) return { ok: false, error: "Pick the number texts go out from first." };
  if (patch.marketingEnabled && !next.smsEnabled) return { ok: false, error: "Turn texting on before offers." };
  if (patch.accountTextsEnabled && !next.smsEnabled) return { ok: false, error: "Turn texting on before account texts." };
  const data: Record<string, unknown> = {};
  for (const k of ["smsEnabled", "marketingEnabled", "accountTextsEnabled", "smsFromNumber", "smsHelpText"] as const) {
    if (patch[k] !== undefined && patch[k] !== cur[k]) data[k] = patch[k];
  }
  // Turning texting off turns offers and account texts off too.
  if (patch.smsEnabled === false && cur.marketingEnabled) data.marketingEnabled = false;
  if (patch.smsEnabled === false && cur.accountTextsEnabled) data.accountTextsEnabled = false;
  if (Object.keys(data).length) {
    await prisma.callCenterSettings.upsert({ where: { id: "default" }, create: { id: "default", ...data }, update: data });
  }
  return { ok: true, changed: Object.keys(data) };
}

/**
 * Point the from-number's texts and replies at RevOS: use the number's
 * messaging profile (re-pointing its webhook), or create one and assign it.
 */
export async function connectTexting(appUrl: string): Promise<{ profileId: string; created: boolean; webhookUrl: string }> {
  if (!/^https:\/\//.test(appUrl)) throw new TelnyxError("Telnyx needs an https app URL for its webhooks. Set NEXT_PUBLIC_APP_URL.", 400);
  const settings = await loadTextingSettings();
  if (!settings.smsFromNumber) throw new TelnyxError("Pick the number texts go out from first.", 400);
  const webhookUrl = webhookUrlFor(appUrl);
  const number = await telnyx.findNumber(toE164(settings.smsFromNumber));
  if (!number) throw new TelnyxError("That number isn't in the Telnyx account.", 404);
  let profileId = number.messaging_profile_id ?? null;
  let created = false;
  if (profileId) {
    await telnyx.updateMessagingProfile(profileId, { webhookUrl });
  } else {
    profileId = (await telnyx.createMessagingProfile({ name: "RevOS texting", webhookUrl })).id;
    await telnyx.assignMessagingProfile(number.id, profileId);
    created = true;
  }
  await prisma.callCenterSettings.upsert({
    where: { id: "default" },
    create: { id: "default", telnyxMessagingProfileId: profileId },
    update: { telnyxMessagingProfileId: profileId },
  });
  return { profileId, created, webhookUrl };
}

/** A test text to a staff member's phone (kind "test": consent not needed, STOP still honored). */
export async function sendTestText(phone: string, staffId: string) {
  return queueText({ phone, kind: "test", body: TEST_TEXT, sentById: staffId });
}

/**
 * Who an offer would go to: ticked the offers box on the web form (the only
 * way `marketing` is ever true), haven't replied STOP, and are under this
 * month's cap counting offers already queued.
 */
export async function offerRecipients(): Promise<string[]> {
  const now = textingNow();
  const [consents, used] = await Promise.all([
    prisma.smsConsent.findMany({ where: { marketing: true, optedOutAt: null }, select: { phone: true } }),
    prisma.smsMessage.groupBy({
      by: ["phone"],
      where: { direction: "out", purpose: "marketing", status: { in: ["queued", "sent", "delivered"] }, createdAt: { gte: marketingMonthStart(now) } },
      _count: { _all: true },
    }),
  ]);
  const count = new Map(used.map((u) => [u.phone, u._count._all]));
  return consents.map((c) => c.phone).filter((p) => (count.get(p) ?? 0) < MARKETING_MONTHLY_CAP);
}

/** Queue one offer per recipient; the queue sends them inside the offers window and caps. */
export async function queueOffers(body: string, staffId: string): Promise<{ ok: true; queued: number } | { ok: false; error: string }> {
  const settings = await loadTextingSettings();
  if (!settings.smsEnabled) return { ok: false, error: "Texting is off." };
  if (!settings.marketingEnabled) return { ok: false, error: "Offers are off. Turn them on on the Texting page." };
  const text = body.trim();
  const problems = offerProblems(text);
  if (problems.length) return { ok: false, error: `Fix the text first: ${problems.join("; ")}.` };
  const phones = await offerRecipients();
  if (!phones.length) return { ok: false, error: "Nobody can get an offer right now." };
  const enc = encryptField(text) ?? "";
  await prisma.smsMessage.createMany({
    data: phones.map((phone) => ({ phone, direction: "out", kind: "offer", purpose: "marketing", body: enc, status: "queued", sentById: staffId })),
  });
  return { ok: true, queued: phones.length };
}

/** Send what's due now, after queueing offers (the cron picks up the rest). */
export async function kickQueue() {
  try {
    await processQueue();
  } catch (e) {
    console.error("[texting] queue run failed", e instanceof Error ? e.message : e);
  }
}

/** Everything the Texting page shows. Inbound bodies are decrypted for super admins only. */
export async function textingPageData() {
  const [settings, numbers, outbound, inbound, consentCounts] = await Promise.all([
    loadTextingSettings(),
    prisma.clinicPhoneNumber.findMany({ select: { e164: true, clinic: { select: { name: true } } }, orderBy: { createdAt: "asc" } }),
    prisma.smsMessage.findMany({
      where: { direction: "out" },
      orderBy: { createdAt: "desc" },
      take: 50,
      select: { id: true, createdAt: true, sentAt: true, phone: true, kind: true, status: true, skipReason: true, error: true, sendAfter: true },
    }),
    prisma.smsMessage.findMany({
      where: { direction: "in" },
      orderBy: { createdAt: "desc" },
      take: 30,
      select: { id: true, createdAt: true, phone: true, body: true },
    }),
    Promise.all([
      prisma.smsConsent.count({ where: { appointments: true, optedOutAt: null } }),
      prisma.smsConsent.count({ where: { marketing: true, optedOutAt: null } }),
      prisma.smsConsent.count({ where: { optedOutAt: { not: null } } }),
      prisma.smsConsent.count({ where: { billing: true, optedOutAt: null } }),
    ]),
  ]);
  return {
    settings,
    numbers: numbers.map((n) => ({ e164: n.e164, clinic: n.clinic.name })),
    outbound: outbound.map((m) => ({ ...m, createdAt: m.createdAt.toISOString(), sentAt: m.sentAt?.toISOString() ?? null, sendAfter: m.sendAfter?.toISOString() ?? null })),
    inbound: inbound.map((m) => ({ id: m.id, createdAt: m.createdAt.toISOString(), phone: m.phone, text: (decryptField(m.body) ?? "").slice(0, 200) })),
    consent: { appointments: consentCounts[0], marketing: consentCounts[1], optedOut: consentCounts[2], account: consentCounts[3] },
    optInText: OPT_IN_CONFIRMATION,
  };
}
