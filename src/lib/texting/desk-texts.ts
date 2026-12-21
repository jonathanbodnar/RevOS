/**
 * The call desk's texts, one wording for every clinic: the appointment texts
 * (booked, reminders, couldn't reach, moved, cancelled, confirmed) and the
 * status texts (call back, no answer, not interested). Each is a template
 * with {{variables}} filled in per text, editable by a super admin on the
 * Texting page (saved on CallCenterSettings). Also which desk statuses send a
 * text, and the reasons the desk offers after a status. Isomorphic: the
 * Texting page previews with the same code the queue sends with.
 *
 * House rules (src/lib/texting/messages.ts): starts with "Premier Wellness:",
 * ends with the STOP line, 320 plain characters or fewer, no links, no drug
 * names. A reminder must keep "Reply YES" (a YES reply confirms it).
 */
import { BRAND, SUPPORT_PHONE } from "../sms-program";
import { NQ_REASONS } from "../call-center/stages";
import { apptParts, BRAND_PREFIX, MAX_TEXT_LENGTH, plainText, STOP_LINE, textProblems, type ClinicTextInfo, type OutKind } from "./messages";

export const DESK_TEXT_KEYS = [
  "appt_booked",
  "appt_d2",
  "appt_d1",
  "appt_d0",
  "appt_missed",
  "appt_moved",
  "appt_cancelled",
  "confirm_reply",
  "status_callback",
  "status_noanswer",
  "status_notinterested",
] as const satisfies readonly OutKind[];
export type DeskTextKey = (typeof DESK_TEXT_KEYS)[number];
export type ApptTextKind = Exclude<DeskTextKey, "status_callback" | "status_noanswer" | "status_notinterested">;

export function isDeskTextKey(v: unknown): v is DeskTextKey {
  return typeof v === "string" && (DESK_TEXT_KEYS as readonly string[]).includes(v);
}

export const DESK_TEXT_LABEL: Record<DeskTextKey, string> = {
  appt_booked: "Booked",
  appt_d2: "Reminder, days before",
  appt_d1: "Reminder, day before",
  appt_d0: "Reminder, same day",
  appt_missed: "Couldn't reach them on the day",
  appt_moved: "Appointment moved",
  appt_cancelled: "Appointment cancelled",
  confirm_reply: "Confirmed by text (answers their YES)",
  status_callback: "Call back booked",
  status_noanswer: "No answer",
  status_notinterested: "Not interested",
};

export const DESK_VARIABLES = {
  firstName: 'Their first name ("there" when we don\'t have it, or it isn\'t a plain name)',
  clinic: "The clinic's name",
  day: "The day, like Tuesday",
  date: "The date, like Dec 8",
  time: "The time, like 2:30 PM",
  address: "The clinic's address (its sentence is left out when there's none, or the text runs long)",
  clinicPhone: "The clinic's call-back number (an appointment text leaves it out when the clinic has none; a status text uses Premier Wellness's)",
} as const;
export type DeskVariable = keyof typeof DESK_VARIABLES;
const ALL_VARIABLES = Object.keys(DESK_VARIABLES) as DeskVariable[];
const NO_TIME: DeskVariable[] = ["firstName", "clinic", "address", "clinicPhone"];

export const DESK_TEXT_VARIABLES: Record<DeskTextKey, DeskVariable[]> = {
  appt_booked: ALL_VARIABLES,
  appt_d2: ALL_VARIABLES,
  appt_d1: ALL_VARIABLES,
  appt_d0: ALL_VARIABLES,
  appt_missed: ALL_VARIABLES,
  appt_moved: ALL_VARIABLES,
  appt_cancelled: ALL_VARIABLES,
  confirm_reply: ALL_VARIABLES,
  status_callback: ALL_VARIABLES,
  status_noanswer: NO_TIME,
  status_notinterested: NO_TIME,
};

/** Variables a text can't do without. */
export const DESK_REQUIRED: Record<DeskTextKey, DeskVariable[]> = {
  appt_booked: ["date", "time"],
  appt_d2: ["date", "time"],
  appt_d1: ["time"],
  appt_d0: ["time"],
  appt_missed: ["time"],
  appt_moved: ["date", "time"],
  appt_cancelled: ["date", "time"],
  confirm_reply: ["date", "time"],
  status_callback: ["date", "time"],
  status_noanswer: [],
  status_notinterested: [],
};

/** Texts a YES reply answers: they must keep asking for it. */
const ASKS_YES = new Set<DeskTextKey>(["appt_d2", "appt_d1", "appt_d0", "appt_missed"]);

const STOP = STOP_LINE;
const CONFIRM = "Reply YES to confirm or call {{clinicPhone}} to reschedule.";
export const DEFAULT_DESK_TEXTS: Record<DeskTextKey, string> = {
  appt_booked: `${BRAND}: Your appointment at {{clinic}} is booked for {{day}}, {{date}} at {{time}}. Address: {{address}}. Questions? Call {{clinicPhone}}. ${STOP}`,
  appt_d2: `${BRAND}: Reminder, you have an appointment at {{clinic}} on {{day}}, {{date}} at {{time}}. ${CONFIRM} ${STOP}`,
  appt_d1: `${BRAND}: Reminder, you have an appointment at {{clinic}} tomorrow, {{date}} at {{time}}. ${CONFIRM} ${STOP}`,
  appt_d0: `${BRAND}: See you today at {{time}} at {{clinic}}. ${CONFIRM} ${STOP}`,
  appt_missed: `${BRAND}: We tried to reach you about your appointment today at {{time}} at {{clinic}}. ${CONFIRM} ${STOP}`,
  appt_moved: `${BRAND}: Your appointment at {{clinic}} has been moved to {{day}}, {{date}} at {{time}}. Questions? Call {{clinicPhone}}. ${STOP}`,
  appt_cancelled: `${BRAND}: Your appointment at {{clinic}} on {{day}}, {{date}} at {{time}} has been cancelled. To book a new time, call {{clinicPhone}}. ${STOP}`,
  confirm_reply: `${BRAND}: Thanks, you're confirmed for {{day}}, {{date}} at {{time}} at {{clinic}}. To reschedule, call {{clinicPhone}}. ${STOP}`,
  status_callback: `${BRAND}: Hi {{firstName}}, thanks for talking with us. We'll call you back on {{day}}, {{date}} at {{time}} about your visit to {{clinic}}. ${STOP}`,
  status_noanswer: `${BRAND}: Hi {{firstName}}, we tried to reach you about your consultation at {{clinic}}. Call {{clinicPhone}} or reply here to book a time that works for you. ${STOP}`,
  status_notinterested: `${BRAND}: Hi {{firstName}}, thanks for your time today. If you change your mind, call {{clinicPhone}} or reply here and we'll help you book at {{clinic}}. ${STOP}`,
};

// ─────────────────────────────────────────────────────────────── statuses

/** Desk statuses that can send a text ("na" is No answer and Voicemail). */
export const STATUS_TEXT_OUTCOMES = ["book", "resch", "cancel", "cb", "na", "ni"] as const;
export type StatusTextOutcome = (typeof STATUS_TEXT_OUTCOMES)[number];

export const STATUS_TEXT_KEY: Record<StatusTextOutcome, DeskTextKey> = {
  book: "appt_booked",
  resch: "appt_moved",
  cancel: "appt_cancelled",
  cb: "status_callback",
  na: "status_noanswer",
  ni: "status_notinterested",
};
export const STATUS_TEXT_LABEL: Record<StatusTextOutcome, string> = {
  book: "Booked",
  resch: "Rebooked (moved)",
  cancel: "Cancelled",
  cb: "Call back",
  na: "No answer or voicemail",
  ni: "Not interested",
};
export const STATUS_TEXT_HELP: Record<StatusTextOutcome, string> = {
  book: "The appointment, after the caller picks the date and time. Needs appointment-text consent.",
  resch: "The new time. Needs appointment-text consent.",
  cancel: "Says it's cancelled and how to book again. Needs appointment-text consent.",
  cb: "When we'll call back. Needs appointment-text consent.",
  na: "At most once a week per person. An offer: needs offers consent and offers switched on.",
  ni: "At most once a month per person. An offer: needs offers consent and offers switched on.",
};
/** Booked, rebooked and cancelled texts were always sent; the rest start off. */
export const STATUS_TEXT_DEFAULT_ON: Record<StatusTextOutcome, boolean> = { book: true, resch: true, cancel: true, cb: false, na: false, ni: false };

/** The status a desk outcome sends a text for, if any. */
export function statusForOutcome(outcome: string): StatusTextOutcome | null {
  if (outcome === "vm") return "na";
  return (STATUS_TEXT_OUTCOMES as readonly string[]).includes(outcome) ? (outcome as StatusTextOutcome) : null;
}

// ─────────────────────────────────────────────────────────────── reasons

/** Statuses the desk asks a reason for (always with Skip). Not qualified keeps the clinics' sheet words. */
export const REASON_OUTCOMES = ["dnq", "ni", "cancel"] as const;
export type ReasonOutcome = (typeof REASON_OUTCOMES)[number];
export const EDITABLE_REASON_OUTCOMES = ["ni", "cancel"] as const;
export type EditableReasonOutcome = (typeof EDITABLE_REASON_OUTCOMES)[number];
export const REASON_PROMPT: Record<ReasonOutcome, string> = {
  dnq: "Why don't they qualify?",
  ni: "Why aren't they interested?",
  cancel: "Why did they cancel?",
};
export const DEFAULT_REASONS: Record<EditableReasonOutcome, string[]> = {
  ni: ["Price", "Not ready yet", "Went with someone else", "Just looking", "Didn't ask to be contacted", "Other"],
  cancel: ["Schedule conflict", "Price", "Changed their mind", "Sick or an emergency", "Other"],
};
export const MAX_REASONS = 12;

/** Not-interested reasons that mean they never wanted to hear from us: no follow-up offer text. */
export function noFollowUpText(reason: string | null | undefined): boolean {
  return !!reason && /\b(didn'?t|did not|never)\s+(ask|sign|request|want)|\b(do not|don'?t|not to|no)\s+(contact|text|call)|wrong (person|number)|\bstop\b|remove|unsubscribe|opt(ed)? out/i.test(reason);
}
export const MAX_REASON_LENGTH = 40;

export function reasonsFor(outcome: ReasonOutcome, saved: Record<EditableReasonOutcome, string[]>): string[] {
  return outcome === "dnq" ? [...NQ_REASONS] : saved[outcome];
}

/** Problems with a reason list, or [] when it's fine. */
export function reasonListProblems(list: string[]): string[] {
  const out: string[] = [];
  const clean = list.map((r) => r.trim()).filter(Boolean);
  if (!clean.length) out.push("Add at least one reason.");
  if (clean.length > MAX_REASONS) out.push(`At most ${MAX_REASONS} reasons.`);
  if (clean.some((r) => r.length > MAX_REASON_LENGTH)) out.push(`Each reason ${MAX_REASON_LENGTH} characters or fewer.`);
  if (new Set(clean.map((r) => r.toLowerCase())).size !== clean.length) out.push("A reason is listed twice.");
  if (clean.some((r) => plainText(r) !== r)) out.push("Plain letters and punctuation only.");
  return out;
}

// ─────────────────────────────────────────────────────────────── settings

export type DeskTextSettings = {
  /** The wording in use for each text (saved, else default). */
  templates: Record<DeskTextKey, string>;
  /** Only the saved ones. */
  custom: Partial<Record<DeskTextKey, string>>;
  statusOn: Record<StatusTextOutcome, boolean>;
  reasons: Record<EditableReasonOutcome, string[]>;
};

function parseObject(json: string | null | undefined): Record<string, unknown> {
  try {
    const v = JSON.parse(json ?? "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function resolveDeskTexts(
  row: { deskTemplatesJson?: string | null; statusTextsJson?: string | null; statusReasonsJson?: string | null } | null,
): DeskTextSettings {
  const saved = parseObject(row?.deskTemplatesJson);
  const custom: Partial<Record<DeskTextKey, string>> = {};
  for (const k of DESK_TEXT_KEYS) if (typeof saved[k] === "string" && (saved[k] as string).trim()) custom[k] = (saved[k] as string).trim();
  const templates = Object.fromEntries(DESK_TEXT_KEYS.map((k) => [k, custom[k] ?? DEFAULT_DESK_TEXTS[k]])) as Record<DeskTextKey, string>;
  const on = parseObject(row?.statusTextsJson);
  const statusOn = Object.fromEntries(
    STATUS_TEXT_OUTCOMES.map((o) => [o, typeof on[o] === "boolean" ? (on[o] as boolean) : STATUS_TEXT_DEFAULT_ON[o]]),
  ) as Record<StatusTextOutcome, boolean>;
  const rs = parseObject(row?.statusReasonsJson);
  const reasons = Object.fromEntries(
    EDITABLE_REASON_OUTCOMES.map((o) => {
      const list = Array.isArray(rs[o]) ? (rs[o] as unknown[]).filter((x): x is string => typeof x === "string") : null;
      return [o, list && !reasonListProblems(list).length ? list.map((r) => r.trim()).filter(Boolean) : DEFAULT_REASONS[o]];
    }),
  ) as Record<EditableReasonOutcome, string[]>;
  return { templates, custom, statusOn, reasons };
}

// ─────────────────────────────────────────────────────────────── rendering

export type DeskTextValues = Partial<Record<DeskVariable, string | null>>;
const VAR = /\{\{\s*([a-zA-Z]+)\s*\}\}/g;

export function deskTextVariables(body: string): string[] {
  const out: string[] = [];
  for (const m of body.matchAll(VAR)) if (!out.includes(m[1])) out.push(m[1]);
  return out;
}

/** Sentences, each with the space before the next. */
// "Questions? Call X." stays one piece: a question mark doesn't end one.
const sentences = (body: string) => body.split(/(?<=[.!])\s+(?=\S)/);

/**
 * A first name safe to put in a text: letters (with ' and -), up to 15. Lead
 * names come from web forms and sheets, so anything else (a link, a drug
 * name, a long string) reads "there".
 */
export function safeFirstName(name: string | null | undefined): string {
  const first = plainText(name ?? "").split(" ")[0] ?? "";
  return /^[A-Za-z][A-Za-z'-]{0,14}$/.test(first) && !DRUG_WORD.test(first) ? first : "there";
}
const DRUG_WORD = /^(semaglutide|tirzepatide|ozempic|wegovy|mounjaro|zepbound)$/i;

/** Appointment texts (the approved wording drops the clinic's number when it has none). */
const APPT_KEYS = new Set<string>(["appt_booked", "appt_d2", "appt_d1", "appt_d0", "appt_missed", "appt_moved", "appt_cancelled", "confirm_reply"]);

function fill(body: string, values: DeskTextValues, withAddress: boolean, key?: DeskTextKey): string {
  const address = values.address ? plainText(values.address) : "";
  const phone = values.clinicPhone ? plainText(values.clinicPhone) : "";
  let text = body;
  // No clinic number on an appointment text: the approved wording leaves the
  // call-us part out ("Reply YES to confirm."). Status texts use Premier's.
  const dropPhone = !phone && (!key || APPT_KEYS.has(key));
  if (dropPhone) text = text.replace(/\s+or call \{\{\s*clinicPhone\s*\}\} to reschedule/g, "");
  const kept = sentences(text).filter(
    (s) => !(/\{\{\s*address\s*\}\}/.test(s) && (!withAddress || !address)) && !(dropPhone && /\{\{\s*clinicPhone\s*\}\}/.test(s)),
  );
  return plainText(
    kept.join(" ").replace(VAR, (_m, name: string) => {
      if (name === "firstName") return safeFirstName(values.firstName);
      if (name === "clinicPhone") return phone || plainText(SUPPORT_PHONE ?? "") || "us";
      if (name === "address") return address;
      const v = values[name as DeskVariable];
      return v ? plainText(v) : "";
    }),
  );
}

/**
 * Fill a desk text in. Too long: drop the address sentence, then shorten the
 * clinic's name (the same order the texts always shortened in).
 */
export function renderDeskText(body: string, values: DeskTextValues, key?: DeskTextKey): string {
  let text = fill(body, values, true, key);
  if (text.length > MAX_TEXT_LENGTH) text = fill(body, values, false, key);
  const clinic = values.clinic ? plainText(values.clinic) : "";
  if (text.length > MAX_TEXT_LENGTH && clinic.length > 10) {
    const over = text.length - MAX_TEXT_LENGTH;
    text = fill(body, { ...values, clinic: clinic.slice(0, Math.max(10, clinic.length - over - 1)).trim() }, false, key);
  }
  return text;
}

/**
 * The text to send: the saved wording filled in, or the default wording if
 * that breaks a house rule once filled in (a saved wording is checked when
 * saved; this is the last guard). `fellBack` says which.
 */
export function deskTextToSend(key: DeskTextKey, templates: Partial<Record<DeskTextKey, string>> | undefined, values: DeskTextValues) {
  const saved = templates?.[key];
  if (saved && saved !== DEFAULT_DESK_TEXTS[key]) {
    const text = renderDeskText(saved, values, key);
    if (!renderedProblems(key, text, values).length) return { text, fellBack: false };
    return { text: renderDeskText(DEFAULT_DESK_TEXTS[key], values, key), fellBack: true };
  }
  return { text: renderDeskText(DEFAULT_DESK_TEXTS[key], values, key), fellBack: false };
}

/** What a filled-in text must still have: brand, STOP line, its time and date, Reply YES, and the house rules. */
function renderedProblems(key: DeskTextKey, text: string, values: DeskTextValues): string[] {
  const out: string[] = [];
  if (!text.startsWith(BRAND_PREFIX)) out.push(`loses "${BRAND_PREFIX}"`);
  if (!text.endsWith(STOP_LINE)) out.push("loses the STOP line");
  for (const v of DESK_REQUIRED[key]) {
    const val = values[v] ? plainText(values[v]!) : "";
    if (val && !text.includes(val)) out.push(`loses {{${v}}}`);
  }
  if (ASKS_YES.has(key) && !/\breply yes\b/i.test(text)) out.push('loses "Reply YES"');
  out.push(...textProblems(text, key).filter((p) => !/brand|STOP line/.test(p)));
  return out;
}

/** The values for a text about `at` (an appointment or a call back) at a clinic. */
export function deskTextValues(info: ClinicTextInfo, at: Date | null, firstName?: string | null): DeskTextValues {
  const parts = at ? apptParts(at, info.tz) : null;
  return {
    firstName: firstName ?? "",
    clinic: info.name || "our clinic",
    day: parts?.day ?? "",
    date: parts?.date ?? "",
    time: parts?.time ?? "",
    address: info.address,
    clinicPhone: info.phone,
  };
}

/** An appointment text, in the saved wording (or the default). */
export function appointmentText(
  kind: ApptTextKind,
  info: ClinicTextInfo,
  apptAt: Date,
  opts: { templates?: Partial<Record<DeskTextKey, string>>; firstName?: string | null } = {},
): string {
  return deskTextToSend(kind, opts.templates, deskTextValues(info, apptAt, opts.firstName)).text;
}

// ─────────────────────────────────────────────────────────────── checks

export const DESK_SAMPLE: DeskTextValues = {
  firstName: "Pat",
  clinic: "Frisco Body Contouring",
  day: "Tuesday",
  date: "Dec 8",
  time: "2:30 PM",
  address: "123 Main St, Frisco, TX 75034",
  clinicPhone: "(469) 555-0142",
};
/** Long, realistic values: a text must fit with these (the address may be dropped). */
const LONG: DeskTextValues = {
  firstName: "Alexandria",
  clinic: "Southern Grace Medical Spa",
  day: "Wednesday",
  date: "Sep 30",
  time: "12:45 PM",
  address: "12345 Preston Road Suite 200, Frisco, TX 75034",
  clinicPhone: "(469) 555-0142",
};

/** Problems with a wording for one desk text, or [] when it's fine. */
export function deskTextProblems(key: DeskTextKey, body: string): string[] {
  const out: string[] = [];
  const t = body.trim();
  if (!t) return ["The text is empty."];
  if (!t.startsWith(BRAND_PREFIX)) out.push(`Start with "${BRAND_PREFIX}".`);
  if (!t.endsWith(STOP_LINE)) out.push(`End with "${STOP_LINE}".`);
  const used = deskTextVariables(t);
  const allowed = DESK_TEXT_VARIABLES[key] as string[];
  for (const v of used) if (!allowed.includes(v)) out.push(`{{${v}}} isn't available here. Use: ${allowed.map((a) => `{{${a}}}`).join(", ")}.`);
  for (const v of DESK_REQUIRED[key]) if (!used.includes(v)) out.push(`Include {{${v}}}.`);
  if (ASKS_YES.has(key) && !/\breply yes\b/i.test(t)) out.push('Keep "Reply YES": a YES reply is how they confirm.');
  if (/\{\{|\}\}/.test(t.replace(VAR, ""))) out.push("A {{variable}} isn't closed properly.");
  const rendered = renderDeskText(t, LONG, key);
  if (rendered.length > MAX_TEXT_LENGTH) out.push(`Too long: ${rendered.length} characters with long names (the limit is ${MAX_TEXT_LENGTH}).`);
  for (const p of textProblems(rendered, key)) {
    if (/brand|STOP line|too long/.test(p)) continue; // said above, in plainer words
    out.push(`The text ${p}.`);
  }
  // The same text for a clinic with no address, or no phone, must keep everything that matters.
  if (!out.length) {
    for (const [label, vals] of [
      ["a clinic with no address", { ...LONG, address: null }],
      ["a clinic with no phone", { ...LONG, clinicPhone: null }],
      ["a very long address", { ...LONG, address: "x ".repeat(160) }],
    ] as const) {
      const p = renderedProblems(key, renderDeskText(t, vals, key), vals);
      if (p.length) out.push(`For ${label}, the text ${p[0]}: keep {{address}} and {{clinicPhone}} each in a sentence of their own (left out when missing).`);
    }
  }
  if (plainText(t) !== t) out.push("Use plain letters and punctuation only (no emoji or curly quotes).");
  return out;
}

export function previewDeskText(key: DeskTextKey, body: string) {
  const text = renderDeskText(body.trim(), DESK_SAMPLE, key);
  return { text, length: text.length, problems: deskTextProblems(key, body) };
}
