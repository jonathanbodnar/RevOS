/**
 * Text-message consent from the public opt-in page (/text-reminders).
 *
 * Each submission is one AuditLog row, which is the consent record carriers
 * ask for: who, which number, yes or no to each kind of text, the exact
 * wording shown, when, and from what IP and browser. These rows are the
 * permanent record; texting keeps the current state per number in SmsConsent
 * (src/lib/texting/consent.ts), which the route updates after saving the row.
 * STOP replies and spoken yeses on calls add `sms_consent.*` rows the same way.
 */
import { z } from "zod";
import { usMobile } from "./phone";
import {
  ACCOUNT_DISCLOSURE,
  ACCOUNT_DISCLOSURE_VERSION,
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
  /** Account texts (ACCOUNT_DISCLOSURE): its own box, with its own version. */
  billing: z.boolean().optional(),
  accountDisclosureVersion: z.string().max(20).optional(),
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
  if (input.billing !== undefined && input.accountDisclosureVersion !== ACCOUNT_DISCLOSURE_VERSION) return { ok: false, reason: "stale_page" };
  const phone = usMobile(input.phone);
  if (!phone) return { ok: false, reason: "invalid_phone" };
  return { ok: true, phone, input };
}

/** The AuditLog row for an accepted submission. */
export function consentRecord(c: { phone: string; input: ConsentInput }, ip: string, userAgent: string | null) {
  // The account box only on pages that showed it (its own version).
  const account = c.input.billing !== undefined;
  return {
    actorRole: "PUBLIC",
    action: c.input.appointments || c.input.marketing || c.input.billing ? SMS_CONSENT_ACTIONS.optIn : SMS_CONSENT_ACTIONS.declined,
    targetType: "Phone",
    targetId: c.phone,
    metadata: JSON.stringify({
      firstName: c.input.firstName,
      lastName: c.input.lastName,
      appointments: c.input.appointments,
      marketing: c.input.marketing,
      ...(account ? { billing: c.input.billing, accountDisclosureVersion: ACCOUNT_DISCLOSURE_VERSION } : {}),
      source: `web:${OPT_IN_PATH}`,
      disclosureVersion: DISCLOSURE_VERSION,
      // Each box's wording, as shown; the booleans say which were checked.
      disclosures: {
        appointments: APPOINTMENT_DISCLOSURE,
        marketing: MARKETING_DISCLOSURE,
        ...(account ? { billing: ACCOUNT_DISCLOSURE } : {}),
      },
      privacyUrl: SITE_ORIGIN + PRIVACY_PATH,
      termsUrl: SITE_ORIGIN + TERMS_PATH,
      ip,
      userAgent: userAgent?.slice(0, 300) ?? null,
    }),
  };
}
