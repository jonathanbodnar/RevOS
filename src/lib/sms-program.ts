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

// The support phone and email that HELP replies and the policies point to
// (JB, 2026-12-14). The Telnyx campaign's HELP message quotes them, so change
// both places together.
export const SUPPORT_PHONE: string | null = "(214) 905-5080";
export const SUPPORT_EMAIL: string | null = "support@premierwellnesspartner.com";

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

/**
 * Account texts: Premier Wellness as the patient's billing partner (the
 * welcome at the sale, receipts, a reminder before each plan payment, and
 * card-update requests; src/lib/flows/). Informational, with their own box
 * and version on the pay page, the save-card page and the web form. The
 * Telnyx campaign has to list them before texting is switched on for them.
 */
export const ACCOUNT_DISCLOSURE_VERSION = "2026-12-16";
export const ACCOUNT_FREQUENCY = "usually 1 to 4 texts a month";
export const ACCOUNT_DISCLOSURE_BODY =
  `I agree to receive account texts from ${BRAND} about my plan, such as a welcome, receipts, payment reminders ` +
  "and card updates, at the number provided. Message frequency varies. Msg & data rates may apply. " +
  "Reply HELP for help or STOP to opt out at any time. Consent is not a condition of purchase.";
export const ACCOUNT_DISCLOSURE = `${ACCOUNT_DISCLOSURE_BODY} ${POLICIES}`;

/**
 * The spoken opt-in the scheduler reads on a booking call, word for word, as
 * approved in the Telnyx campaign. The desk shows it verbatim and the consent
 * record keeps the script and its version. A yes covers appointment texts
 * only, never marketing. Give any wording change a new version (and change
 * the campaign with it).
 */
export const VERBAL_SCRIPT_VERSION = "2026-12-16";
/** Telnyx's verbal opt-in template, filled in word for word (rejections 2026-12-02 and 2026-12-16). */
export const NO_SALE_STATEMENT = "Your mobile information will not be sold or shared with third parties for promotional or marketing purposes.";
export const VERBAL_OPT_IN_SCRIPT =
  `Would you like to receive text messages from ${BRAND} about your appointments? ` +
  `By providing your phone number, you agree to receive SMS appointment confirmations and reminders from ${BRAND}. ` +
  "Message frequency may vary, usually 2 to 5 messages per appointment. Standard Message and Data Rates may apply. " +
  "Reply STOP to opt out. Reply HELP for help. " +
  `${NO_SALE_STATEMENT} ` +
  "Consent is not a condition of purchase. Do you agree?";

// The keyword replies the campaign registration quotes. Use exactly. Carriers
// check them (Telnyx rejection 611, 2026-12-07): the opt-in confirmation needs
// the brand, HELP, opt-out, frequency and fees; the opt-out reply the brand and
// "no further messages"; the HELP reply the brand and a support contact.
export const OPT_IN_CONFIRMATION =
  `${BRAND}: You're now subscribed to our texts. Msg frequency varies. Msg & data rates may apply. Reply HELP for help. Reply STOP to opt out.`;
export const OPT_OUT_CONFIRMATION =
  `${BRAND}: You have been unsubscribed and will receive no further messages. Reply START to resubscribe.`;

/**
 * The HELP reply when the texting page hasn't set its own (`smsHelpText`):
 * the support phone and email once they're set, else the opt-in page.
 */
export function defaultHelpText(): string {
  const contact = [SUPPORT_PHONE && `call ${SUPPORT_PHONE}`, SUPPORT_EMAIL && `email ${SUPPORT_EMAIL}`].filter(Boolean).join(" or ");
  const how = contact || `visit ${SITE_ORIGIN}${OPT_IN_PATH}`;
  return `${BRAND}: For help, ${how}. Msg & data rates may apply. Reply STOP to opt out.`;
}
