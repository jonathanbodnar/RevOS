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
 * The spoken opt-in the scheduler reads on a booking call, word for word: Telnyx's
 * verbal template for a campaign with marketing (support article 10562019,
 * "Verbal Consent for Marketing Use Case"), which needs a double opt-in. The
 * spoken yes turns on appointment texts; offers start only after the person
 * replies YES to VERBAL_OPT_IN_CONFIRMATION. The desk shows the script verbatim
 * and the consent record keeps it and its version. Telnyx rejections:
 * 2026-12-02, 12-16 (complete words spoken) and 12-17 (double opt-in). Give
 * any wording change a new version (and change the campaign with it).
 */
export const VERBAL_SCRIPT_VERSION = "2026-12-17";
/** The no-sale statement as the web pages show it. */
export const NO_SALE_STATEMENT = "Your mobile information will not be sold or shared with third parties for promotional or marketing purposes.";
export const VERBAL_OPT_IN_SCRIPT =
  `Would you like to sign up for SMS notifications from ${BRAND} so we can send you appointment confirmations, reminders and offers? ` +
  `By providing your phone number, you agree to receive SMS appointment confirmations, reminders and marketing messages from ${BRAND}. ` +
  "Message frequency may vary. Standard Message and Data Rates may apply. Reply STOP to opt out. Reply HELP for help. " +
  "We will not share mobile information with third parties for promotional or marketing purposes. " +
  "Consent is not a condition of purchase. Do you agree?";
/** The text after a spoken yes (Telnyx's wording): asks for YES before any offers. */
export const VERBAL_OPT_IN_CONFIRMATION =
  `${BRAND}: You have agreed to receive SMS updates from ${BRAND}. Msg freq may vary. Std msg & data rates apply. ` +
  "Reply STOP to opt out, HELP for help. To confirm you also want to receive marketing messages please reply YES";
/** The answer to that YES (Telnyx's wording): offers are on. */
export const MARKETING_OPT_IN_CONFIRMATION =
  `${BRAND}: Thanks, you've now been subscribed to SMS notifications, including promotions from ${BRAND}. ` +
  "Msg frequency varies. Msg&data rates may apply. Reply STOP to unsubscribe or HELP for help.";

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
