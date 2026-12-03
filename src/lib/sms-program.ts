/**
 * The text program (appointment texts and marketing texts) as carriers see it. Patients know RevOS as
 * Premier Wellness, so every page and text uses that name. The A2P 10DLC
 * campaign registered with Telnyx quotes this wording, so change it here and
 * in the campaign together.
 */
export const BRAND = "Premier Wellness";

/** Public pages that the campaign registration links to. */
export const SITE_ORIGIN = "https://revosportal.com";
export const OPT_IN_PATH = "/text-reminders";
export const PRIVACY_PATH = "/privacy";
export const TERMS_PATH = "/terms";

// The support phone and email that HELP replies and the policies point to.
// Until they're set, the pages tell people to reply HELP instead. Set both
// before the Telnyx campaign is submitted: its HELP message quotes them.
export const SUPPORT_PHONE: string | null = null;
export const SUPPORT_EMAIL: string | null = null;

export const APPOINTMENT_FREQUENCY = "usually 2 to 5 texts per appointment";
export const MARKETING_FREQUENCY = "up to 4 texts a month";

/** The date the policies and the opt-in wording took effect. */
export const EFFECTIVE_DATE = "December 1, 2026";

/**
 * The two opt-in checkboxes, versioned so each consent record says exactly
 * what the person agreed to. Give any wording change a new version.
 *
 * They're separate on purpose: appointment texts are informational, while
 * marketing texts need their own prior express written consent (TCPA), which
 * only this form collects. A spoken yes on a booking call covers appointment
 * texts only.
 */
export const DISCLOSURE_VERSION = "2026-12-01";
const POLICIES = "See our Privacy Policy and Terms.";
/** Each checkbox label before its policy links, which the page adds. */
export const APPOINTMENT_DISCLOSURE_BODY =
  `I agree to receive appointment confirmations and reminders by text from ${BRAND} ` +
  "at the number provided. Message frequency varies. Msg & data rates may apply. " +
  "Reply HELP for help or STOP to opt out at any time. Consent is not a condition of purchase.";
export const MARKETING_DISCLOSURE_BODY =
  `I agree to receive recurring automated marketing texts, such as offers and promotions, from ${BRAND} ` +
  `at the number provided. Up to 4 msgs/month. Msg & data rates may apply. ` +
  "Reply HELP for help or STOP to opt out at any time. Consent is not a condition of purchase.";
export const APPOINTMENT_DISCLOSURE = `${APPOINTMENT_DISCLOSURE_BODY} ${POLICIES}`;
export const MARKETING_DISCLOSURE = `${MARKETING_DISCLOSURE_BODY} ${POLICIES}`;
