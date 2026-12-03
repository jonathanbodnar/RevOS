/**
 * Text-message consent from the public opt-in page (/text-reminders).
 *
 * Each submission is one AuditLog row, which is the consent record carriers
 * ask for: who, which number, yes or no to each kind of text, the exact
 * wording shown, when, and from what IP and browser. The newest
 * `sms_consent.*` row for a number is that number's current choice. Texting
 * must check it before sending: `metadata.appointments` for appointment texts,
 * `metadata.marketing` for marketing texts. A STOP reply will add an
 * `sms_consent.opt_out` row the same way.
 */
import { z } from "zod";
import { usMobile } from "./phone";
import {
  APPOINTMENT_DISCLOSURE,
  DISCLOSURE_VERSION,
  MARKETING_DISCLOSURE,
  OPT_IN_PATH,
  PRIVACY_PATH,
  SITE_ORIGIN,
  TERMS_PATH,
} from "./sms-program";

export const SMS_CONSENT_ACTIONS = {
  optIn: "sms_consent.opt_in",
  declined: "sms_consent.declined",
} as const;

const Name = z.string().trim().min(1).max(60);

export const ConsentBody = z.object({
  firstName: Name,
  lastName: Name,
  phone: z.string().max(40),
  appointments: z.boolean(),
  marketing: z.boolean(),
  disclosureVersion: z.string().max(20),
  // Hidden field; people never see it, so anything in it came from a bot.
  website: z.string().max(200).optional(),
});

export type ConsentInput = z.infer<typeof ConsentBody>;

export type ConsentCheck =
  | { ok: true; phone: string; input: ConsentInput }
  | { ok: false; reason: "invalid" | "invalid_phone" | "stale_page" | "bot" };

export function checkConsent(raw: unknown): ConsentCheck {
  const parsed = ConsentBody.safeParse(raw);
  if (!parsed.success) return { ok: false, reason: "invalid" };
  const input = parsed.data;
  if (input.website) return { ok: false, reason: "bot" };
  if (input.disclosureVersion !== DISCLOSURE_VERSION) return { ok: false, reason: "stale_page" };
  const phone = usMobile(input.phone);
  if (!phone) return { ok: false, reason: "invalid_phone" };
  return { ok: true, phone, input };
}

/** The AuditLog row for an accepted submission. */
export function consentRecord(c: { phone: string; input: ConsentInput }, ip: string, userAgent: string | null) {
  return {
    actorRole: "PUBLIC",
    action: c.input.appointments || c.input.marketing ? SMS_CONSENT_ACTIONS.optIn : SMS_CONSENT_ACTIONS.declined,
    targetType: "Phone",
    targetId: c.phone,
    metadata: JSON.stringify({
      firstName: c.input.firstName,
      lastName: c.input.lastName,
      appointments: c.input.appointments,
      marketing: c.input.marketing,
      source: `web:${OPT_IN_PATH}`,
      disclosureVersion: DISCLOSURE_VERSION,
      // Both boxes' wording, as shown; the two booleans say which were checked.
      disclosures: { appointments: APPOINTMENT_DISCLOSURE, marketing: MARKETING_DISCLOSURE },
      privacyUrl: SITE_ORIGIN + PRIVACY_PATH,
      termsUrl: SITE_ORIGIN + TERMS_PATH,
      ip,
      userAgent: userAgent?.slice(0, 300) ?? null,
    }),
  };
}
