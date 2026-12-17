/**
 * What each text says, what a reply means, and the checks every text must
 * pass. Isomorphic (no server imports): the desk, the texting pages and the
 * queue all use the same wording and checks.
 *
 * House rules for every text (carriers and the approved campaign):
 *   - starts with "Premier Wellness:";
 *   - automated texts end with "Reply STOP to opt out." (the approved opt-in
 *     and opt-out confirmations have their own wording);
 *   - 320 characters or fewer, plain characters only (one encoding, at most
 *     two segments);
 *   - no links (the HELP reply may point to the opt-in page, and the card
 *     texts carry their own save-card link on our site), no treatment or
 *     drug names, and never "reply CANCEL" (CANCEL is an opt-out word).
 */
import { BRAND, OPT_IN_CONFIRMATION, OPT_OUT_CONFIRMATION } from "../sms-program";
import { dayInTz, dow, zonedParts } from "../call-center/time";

export const OUT_KINDS = [
  "optin_confirm",
  // After a spoken yes: asks for YES before offers (double opt-in), then the answer to that YES.
  "optin_ask",
  "marketing_confirm",
  "appt_booked",
  "appt_d2",
  "appt_d1",
  "appt_d0",
  "appt_missed",
  "appt_moved",
  "appt_cancelled",
  "confirm_reply",
  "help",
  "stop",
  "start",
  "offer",
  "test",
  // Flows (src/lib/flows/): account texts about their plan, and win-back offers.
  "welcome",
  "receipt",
  "precharge",
  "failed_card",
  "card_request",
  "winback",
] as const;
export type OutKind = (typeof OUT_KINDS)[number];
export type TextKind = OutKind | "inbound";

/** billing = account texts about their plan (welcome, receipts, reminders, card updates). */
export const PURPOSES = ["appointments", "marketing", "reply", "optin", "test", "billing"] as const;
export type Purpose = (typeof PURPOSES)[number];

/** Why each kind is sent; the purpose decides which consent, hours and caps apply. */
export const KIND_PURPOSE: Record<OutKind, Purpose> = {
  optin_confirm: "optin",
  optin_ask: "optin",
  marketing_confirm: "reply",
  appt_booked: "appointments",
  appt_d2: "appointments",
  appt_d1: "appointments",
  appt_d0: "appointments",
  appt_missed: "appointments",
  appt_moved: "appointments",
  appt_cancelled: "appointments",
  // Answers to a text they just sent: any time, outside the caps.
  confirm_reply: "reply",
  help: "reply",
  stop: "reply",
  start: "reply",
  offer: "marketing",
  test: "test",
  welcome: "billing",
  receipt: "billing",
  precharge: "billing",
  failed_card: "billing",
  card_request: "billing",
  winback: "marketing",
};

export const TEXT_KIND_LABEL: Record<TextKind, string> = {
  optin_confirm: "Opt-in confirmation",
  optin_ask: "Opt-in confirmation (asks YES for offers)",
  marketing_confirm: "Offers confirmed by YES",
  appt_booked: "Booked",
  appt_d2: "Reminder, 2 days before",
  appt_d1: "Reminder, day before",
  appt_d0: "Reminder, same day",
  appt_missed: "Couldn't reach them",
  appt_moved: "Appointment moved",
  appt_cancelled: "Appointment cancelled",
  confirm_reply: "Confirmed by text",
  help: "HELP reply",
  stop: "STOP confirmation",
  start: "START confirmation",
  offer: "Offer",
  test: "Test",
  welcome: "Welcome",
  receipt: "Receipt",
  precharge: "Payment reminder",
  failed_card: "Card declined",
  card_request: "Card request",
  winback: "Win-back offer",
  inbound: "They texted",
};

/** Kinds that carry a save-card link to our own site (the one link a text may have). */
export const CARD_LINK_KINDS = new Set<string>(["failed_card", "card_request"]);
/** The save-card link those texts carry: our site's /pay/save-card/<token>. */
export const SAVE_CARD_LINK = /https:\/\/[a-z0-9.-]+(:\d+)?\/pay\/save-card\/[A-Za-z0-9]+/g;

/** Appointment texts that only make sense while the lead is still booked for `refAt`. */
export const BOOKED_KINDS = new Set<string>(["appt_booked", "appt_d2", "appt_d1", "appt_d0", "appt_moved", "appt_missed"]);
export const APPT_KINDS = new Set<string>([...BOOKED_KINDS, "appt_cancelled"]);
export const REMINDER_KINDS = ["appt_d2", "appt_d1", "appt_d0"] as const;
/** Texts that ask for a YES: a YES answers the newest of them (consent.ts recordMarketingYes, inbound.ts). */
export const YES_ASK_KINDS = new Set<string>(["optin_ask", "appt_d2", "appt_d1", "appt_d0", "appt_missed"]);
export type ReminderKind = (typeof REMINDER_KINDS)[number];

export const MAX_TEXT_LENGTH = 320;
export const STOP_LINE = "Reply STOP to opt out.";
export const BRAND_PREFIX = `${BRAND}:`;

// ─────────────────────────────────────────────────────────────── wording

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const LONG_DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** "Tuesday", "Dec 8", "2:30 PM" in the clinic's zone. Built by hand: Intl adds non-GSM spaces. */
export function apptParts(at: Date, tz: string) {
  const p = zonedParts(at, tz);
  const day = dayInTz(at, tz);
  const h12 = p.hour % 12 === 0 ? 12 : p.hour % 12;
  return {
    day: LONG_DAYS[dow(day)],
    date: `${MONTHS[p.month - 1]} ${p.day}`,
    time: `${h12}:${String(p.minute).padStart(2, "0")} ${p.hour < 12 ? "AM" : "PM"}`,
  };
}

/** The clinic details an appointment text quotes. */
export type ClinicTextInfo = {
  name: string;
  /** One line ("123 Main St, Dallas, TX 75201"), or null. */
  address: string | null;
  /** Formatted call-back number: the clinic's call-center number, else its own. */
  phone: string | null;
  tz: string;
};

export function addressLine(c: { address?: string | null; city?: string | null; state?: string | null; zip?: string | null }): string | null {
  const street = (c.address ?? "").trim().replace(/[.,]+$/, "");
  if (!street) return null;
  // Some clinics keep the whole address in one field: don't repeat the city.
  const city = c.city?.trim();
  if (city && street.toLowerCase().includes(city.toLowerCase())) return street;
  const cityState = [city, [c.state?.trim(), c.zip?.trim()].filter(Boolean).join(" ")].filter(Boolean).join(", ");
  return [street, cityState].filter(Boolean).join(", ");
}

/**
 * Straight quotes and dashes, no accents or odd spaces: anything outside
 * GSM-7 switches the whole text to UCS-2 (70 characters a segment).
 */
export function plainText(s: string): string {
  return s
    .replace(/[‘’‛′]/g, "'")
    .replace(/[“”‟″]/g, '"')
    .replace(/[–—−]/g, "-")
    .replace(/…/g, "...")
    .replace(/[  -​  　]/g, " ")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^\x20-\x7E\n]/g, "")
    .replace(/[ \t]+/g, " ")
    .trim();
}

function confirmLine(phone: string | null): string {
  return phone ? `Reply YES to confirm or call ${phone} to reschedule.` : "Reply YES to confirm.";
}

/** Build, then shorten (drop the address, then trim the clinic name) until it fits. */
function fit(build: (clinic: string, address: string | null) => string, info: ClinicTextInfo): string {
  const clinic = plainText(info.name) || "our clinic";
  const address = info.address ? plainText(info.address) : null;
  let text = build(clinic, address);
  if (text.length > MAX_TEXT_LENGTH && address) text = build(clinic, null);
  if (text.length > MAX_TEXT_LENGTH) {
    const over = text.length - MAX_TEXT_LENGTH;
    text = build(clinic.slice(0, Math.max(10, clinic.length - over - 1)).trim(), null);
  }
  return text;
}

export type ApptTextKind = "appt_booked" | "appt_d2" | "appt_d1" | "appt_d0" | "appt_missed" | "appt_moved" | "appt_cancelled" | "confirm_reply";

/** The approved appointment wording, filled in for one appointment. */
export function appointmentText(kind: ApptTextKind, info: ClinicTextInfo, apptAt: Date): string {
  const { day, date, time } = apptParts(apptAt, info.tz);
  const phone = info.phone ? plainText(info.phone) : null;
  const when = `${day}, ${date} at ${time}`;
  switch (kind) {
    case "appt_booked":
      return fit(
        (clinic, address) =>
          `${BRAND}: Your appointment at ${clinic} is booked for ${when}.${address ? ` Address: ${address}.` : ""}${
            phone ? ` Questions? Call ${phone}.` : ""
          } ${STOP_LINE}`,
        info,
      );
    case "appt_d2":
      return fit((clinic) => `${BRAND}: Reminder, you have an appointment at ${clinic} on ${when}. ${confirmLine(phone)} ${STOP_LINE}`, info);
    case "appt_d1":
      return fit(
        (clinic) => `${BRAND}: Reminder, you have an appointment at ${clinic} tomorrow, ${date} at ${time}. ${confirmLine(phone)} ${STOP_LINE}`,
        info,
      );
    case "appt_d0":
      return fit((clinic) => `${BRAND}: See you today at ${time} at ${clinic}. ${confirmLine(phone)} ${STOP_LINE}`, info);
    case "appt_missed":
      return fit(
        (clinic) => `${BRAND}: We tried to reach you about your appointment today at ${time} at ${clinic}. ${confirmLine(phone)} ${STOP_LINE}`,
        info,
      );
    case "appt_moved":
      return fit(
        (clinic) => `${BRAND}: Your appointment at ${clinic} has been moved to ${when}.${phone ? ` Questions? Call ${phone}.` : ""} ${STOP_LINE}`,
        info,
      );
    case "appt_cancelled":
      return fit(
        (clinic) =>
          `${BRAND}: Your appointment at ${clinic} on ${when} has been cancelled.${phone ? ` To book a new time, call ${phone}.` : ""} ${STOP_LINE}`,
        info,
      );
    case "confirm_reply":
      return fit(
        (clinic) => `${BRAND}: Thanks, you're confirmed for ${when} at ${clinic}.${phone ? ` To reschedule, call ${phone}.` : ""} ${STOP_LINE}`,
        info,
      );
  }
}

export const TEST_TEXT = `${BRAND}: This is a test text. If you got it, texting works. ${STOP_LINE}`;
export { OPT_IN_CONFIRMATION, OPT_OUT_CONFIRMATION };

// ─────────────────────────────────────────────────────────────── replies

export type ReplyKeyword = "stop" | "start" | "help" | "yes";

const OPT_OUT_WORDS = new Set(["STOP", "STOPALL", "UNSUBSCRIBE", "CANCEL", "END", "QUIT", "OPTOUT", "REVOKE"]);
// Words that mean "stop" even with a few other words around them. CANCEL,
// END and QUIT only count on their own ("Cancel my appointment" goes to the desk).
const PLAIN_OPT_OUT = new Set(["STOP", "STOPALL", "UNSUBSCRIBE", "OPTOUT", "REVOKE"]);
const OPT_IN_WORDS = new Set(["START", "UNSTOP"]);
const HELP_WORDS = new Set(["HELP", "INFO"]);
// YES confirms an appointment; it is not an opt-in keyword.
const YES_WORDS = new Set(["YES", "Y", "CONFIRM"]);

/** What an incoming text asks for, or null for anything else (it goes to the desk). */
export function classifyReply(text: string): ReplyKeyword | null {
  const words = String(text ?? "")
    .toUpperCase()
    .split(/\s+/)
    .map((w) => w.replace(/[^A-Z]/g, ""))
    .filter(Boolean);
  const whole = words.join("");
  if (!whole) return null;
  if (OPT_OUT_WORDS.has(whole)) return "stop";
  if (OPT_IN_WORDS.has(whole)) return "start";
  if (HELP_WORDS.has(whole)) return "help";
  if (YES_WORDS.has(whole)) return "yes";
  // "Stop texting me", "please opt out": short messages that clearly say stop.
  if (words.length <= 4 && (words.some((w) => PLAIN_OPT_OUT.has(w)) || whole.includes("OPTOUT"))) return "stop";
  return null;
}

// ─────────────────────────────────────────────────────────────── checks

const SHORTENERS = /\b(bit\.ly|tinyurl(\.com)?|t\.co|goo\.gl|ow\.ly)\b/i;
const LINK = /(https?:\/\/|www\.|\b[a-z0-9-]+\.(com|net|org|ly|co|io|us|gl|me|link|info|health)\b)/i;
const DRUGS = /\b(semaglutide|tirzepatide|ozempic|wegovy|mounjaro|zepbound|glp[\s-]?1)\b/i;
const WEIGHT_CLAIM = /\b(los(e|t|ing)|drop(ped)?)\s+(\w+\s+){0,3}\d+\s*\+?\s*(lbs?|pounds)\b/i;
const REPLY_CANCEL = /\breply\s+cancel\b/i;

export type TextCheck = { key: string; label: string; ok: boolean };

/** The offer composer's checklist, in the order it shows. */
export function offerChecks(body: string): TextCheck[] {
  const t = body.trim();
  const drug = t.match(DRUGS)?.[0] ?? t.match(WEIGHT_CLAIM)?.[0] ?? null;
  return [
    { key: "brand", label: `Starts with "${BRAND_PREFIX}"`, ok: t.startsWith(BRAND_PREFIX) },
    { key: "stop", label: `Ends with "${STOP_LINE}"`, ok: t.endsWith(STOP_LINE) },
    { key: "length", label: `${MAX_TEXT_LENGTH} characters or fewer (${t.length} now)`, ok: t.length > 0 && t.length <= MAX_TEXT_LENGTH },
    { key: "shortener", label: "No link shorteners (bit.ly, tinyurl, t.co, goo.gl, ow.ly)", ok: !SHORTENERS.test(t) },
    {
      key: "drugs",
      label: drug ? `No prescription drug names or weight-loss claims (found "${drug}")` : "No prescription drug names or weight-loss claims",
      ok: !drug,
    },
    { key: "cancel", label: `Doesn't say "reply CANCEL"`, ok: !REPLY_CANCEL.test(t) },
    { key: "plain", label: "Plain letters and punctuation only (no emoji or curly quotes)", ok: plainText(t) === t },
  ];
}

export function offerProblems(body: string): string[] {
  return offerChecks(body)
    .filter((c) => !c.ok)
    .map((c) => c.label);
}

/** Problems with a text RevOS writes (the template tests run every kind through this). */
export function textProblems(body: string, kind: OutKind): string[] {
  const out: string[] = [];
  if (!body.startsWith(BRAND_PREFIX)) out.push("doesn't start with the brand");
  const ownEnding = kind === "stop" || kind === "optin_confirm" || kind === "optin_ask" || kind === "marketing_confirm" || kind === "start";
  if (!ownEnding && !body.endsWith(STOP_LINE)) out.push("doesn't end with the STOP line");
  if (body.length > MAX_TEXT_LENGTH) out.push(`too long (${body.length})`);
  if (plainText(body) !== body) out.push("has characters outside plain text");
  // Card texts may carry their save-card link (only that one, once).
  const links = CARD_LINK_KINDS.has(kind) ? body.match(SAVE_CARD_LINK) ?? [] : [];
  if (CARD_LINK_KINDS.has(kind) && links.length !== 1) out.push("needs exactly one save-card link");
  const linkless = links.reduce((t, l) => t.replace(l, ""), body);
  if (kind !== "help" && LINK.test(linkless)) out.push("has a link");
  if (SHORTENERS.test(body)) out.push("has a link shortener");
  if (DRUGS.test(body) || WEIGHT_CLAIM.test(body)) out.push("names a drug or a weight-loss claim");
  if (REPLY_CANCEL.test(body)) out.push('says "reply CANCEL"');
  return out;
}

// ─────────────────────────────────────────────────────────────── consent label

export type TextsState = {
  /** on = appointment texts allowed; offers = marketing only; off = replied STOP. */
  state: "on" | "offers" | "off" | "none";
  source: string | null;
  since: string | null;
};

export function textsState(
  c: { appointments: boolean; marketing: boolean; source: string; optedOutAt: Date | null; updatedAt: Date } | null,
): TextsState {
  if (!c) return { state: "none", source: null, since: null };
  if (c.optedOutAt) return { state: "off", source: c.source, since: c.optedOutAt.toISOString() };
  const since = c.updatedAt.toISOString();
  if (c.appointments) return { state: "on", source: c.source, since };
  if (c.marketing) return { state: "offers", source: c.source, since };
  return { state: "none", source: c.source, since };
}

function howTheyAgreed(source: string | null, since: string | null, tz: string): string {
  if (source?.startsWith("web:")) {
    if (!since) return "web form";
    const [, m, d] = dayInTz(new Date(since), tz).split("-");
    return `web form ${Number(m)}/${Number(d)}`;
  }
  if (source === "desk:verbal") return "agreed by phone";
  if (source === "sms:START") return "replied START";
  return source ?? "on file";
}

/** The desk's "Texts" fact: "on (web form 12/2)", "off (replied STOP)", "no consent". */
export function textsLabel(t: TextsState, tz: string): string {
  if (t.state === "off") return "off (replied STOP)";
  if (t.state === "on") return `on (${howTheyAgreed(t.source, t.since, tz)})`;
  if (t.state === "offers") return `offers only (${howTheyAgreed(t.source, t.since, tz)})`;
  return "no consent";
}
