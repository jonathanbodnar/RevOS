/**
 * What each flow text says: the defaults, the variables each one may use,
 * filling them in, and the checks a clinic's own wording must pass before it
 * saves. Isomorphic: the settings page previews with the same code the flows
 * send with.
 *
 * Every text follows the texting house rules (src/lib/texting/messages.ts):
 * it starts with "Premier Wellness:", ends with the STOP line, stays within
 * 320 plain characters, names no drugs, and has no link except the card
 * texts' own save-card link ({{link}}).
 */
import { BRAND, SUPPORT_PHONE } from "../sms-program";
import { BRAND_PREFIX, MAX_TEXT_LENGTH, STOP_LINE, plainText, textProblems, type OutKind } from "../texting/messages";

export const TEMPLATE_KEYS = ["welcome", "receipt", "precharge", "failed_card", "card_request", "winback", "winback_followup"] as const;
export type TemplateKey = (typeof TEMPLATE_KEYS)[number];

export function isTemplateKey(v: unknown): v is TemplateKey {
  return typeof v === "string" && (TEMPLATE_KEYS as readonly string[]).includes(v);
}

/** The text kind each template sends as (its purpose decides consent, hours and caps). */
export const TEMPLATE_KIND: Record<TemplateKey, OutKind> = {
  welcome: "welcome",
  receipt: "receipt",
  precharge: "precharge",
  failed_card: "failed_card",
  card_request: "card_request",
  winback: "winback",
  winback_followup: "winback",
};

export const TEMPLATE_LABEL: Record<TemplateKey, string> = {
  welcome: "Welcome at the sale",
  receipt: "Receipt",
  precharge: "Reminder before a renewal",
  failed_card: "Card declined",
  card_request: "Card request (Push)",
  winback: "Win-back offer",
  winback_followup: "Win-back follow-up",
};

export const VARIABLES = {
  firstName: "Their first name (\"there\" when we don't have it)",
  clinic: "The clinic's name",
  supportPhone: "Premier Wellness's phone",
  clinicPhone: "The clinic's call-back number",
  amount: "The payment amount, like $260.14",
  date: "The payment date, like Dec 16",
  card: "\"ending in 4242\", or \"on file\"",
  link: "The patient's save-card link",
} as const;
export type Variable = keyof typeof VARIABLES;

export const TEMPLATE_VARIABLES: Record<TemplateKey, Variable[]> = {
  welcome: ["firstName", "clinic", "supportPhone"],
  receipt: ["firstName", "clinic", "amount", "date", "card", "supportPhone"],
  precharge: ["firstName", "clinic", "amount", "date", "card", "supportPhone"],
  failed_card: ["firstName", "clinic", "amount", "link", "supportPhone"],
  card_request: ["firstName", "clinic", "link", "supportPhone"],
  winback: ["firstName", "clinic", "clinicPhone"],
  winback_followup: ["firstName", "clinic", "clinicPhone"],
};

/** Variables a template can't do without. */
export const REQUIRED_VARIABLES: Record<TemplateKey, Variable[]> = {
  welcome: [],
  receipt: ["amount"],
  precharge: ["amount", "date"],
  failed_card: ["link"],
  card_request: ["link"],
  winback: [],
  winback_followup: [],
};

const STOP = STOP_LINE;
export const DEFAULT_TEMPLATES: Record<TemplateKey, string> = {
  welcome: `${BRAND}: Hi {{firstName}}, welcome! We're the billing partner for {{clinic}}. We take care of your payments, follow-ups and any change to your plan, including pausing or cancelling. Questions? Reply here or call {{supportPhone}}. ${STOP}`,
  receipt: `${BRAND}: Hi {{firstName}}, we received your {{clinic}} payment of {{amount}} on {{date}}. Thank you! Questions? Reply here or call {{supportPhone}}. ${STOP}`,
  precharge: `${BRAND}: Hi {{firstName}}, a reminder that your {{clinic}} plan payment of {{amount}} is scheduled for {{date}} on your card {{card}}. Questions or changes? Reply here or call {{supportPhone}}. ${STOP}`,
  failed_card: `${BRAND}: Hi {{firstName}}, your {{clinic}} plan payment of {{amount}} didn't go through. Please update your card here: {{link}} Questions? Call {{supportPhone}}. ${STOP}`,
  card_request: `${BRAND}: Hi {{firstName}}, to finish setting up your {{clinic}} plan, please add a card here: {{link}} Questions? Call {{supportPhone}}. ${STOP}`,
  winback: `${BRAND}: Hi {{firstName}}, we miss you at {{clinic}}! Ready to pick up where you left off? Reply here or call {{clinicPhone}} to book a visit. ${STOP}`,
  winback_followup: `${BRAND}: Hi {{firstName}}, {{clinic}} has openings this month. Want to come back in? Reply here or call {{clinicPhone}} to book. ${STOP}`,
};

export type TemplateValues = Partial<Record<Variable, string>>;

/** What the preview fills in. */
export const SAMPLE_VALUES: Record<Variable, string> = {
  firstName: "Pat",
  clinic: "Frisco Body Contouring",
  supportPhone: SUPPORT_PHONE ?? "(214) 905-5080",
  clinicPhone: "(469) 555-0142",
  amount: "$260.14",
  date: "Dec 16",
  card: "ending in 4242",
  link: "https://revosportal.com/pay/save-card/3f9c2a7d1b6e48c0a5f2e9d8c7b6a5f4e3d2c1b0a9f8e7d6",
};

/** The longest values a real text is likely to carry: a template must fit with these. */
const LONG_VALUES: Record<Variable, string> = {
  firstName: "Alexandria",
  clinic: "Southern Grace Medical Spa & Wellness",
  supportPhone: "(214) 905-5080",
  clinicPhone: "(469) 555-0142",
  amount: "$1,234.56",
  date: "Sep 30",
  card: "ending in 4242",
  link: `https://revosportal.com/pay/save-card/${"a".repeat(48)}`,
};

const VAR = /\{\{\s*([a-zA-Z]+)\s*\}\}/g;

/** The variable names a template uses, in order (repeats removed). */
export function templateVariables(body: string): string[] {
  const out: string[] = [];
  for (const m of body.matchAll(VAR)) if (!out.includes(m[1])) out.push(m[1]);
  return out;
}

/**
 * Fill in a template. Values are made plain (no curly quotes or accents);
 * a missing first name reads "there". If the text runs long, the clinic's
 * name is shortened first.
 */
export function renderTemplate(body: string, values: TemplateValues): string {
  const fill = (vals: TemplateValues) =>
    plainText(
      body.replace(VAR, (_m, name: string) => {
        if (name === "firstName") return plainText(vals.firstName ?? "").split(" ")[0] || "there";
        const v = vals[name as Variable];
        return v === undefined || v === null ? "" : plainText(v);
      }),
    );
  let text = fill(values);
  const clinic = values.clinic ? plainText(values.clinic) : "";
  if (text.length > MAX_TEXT_LENGTH && clinic.length > 12) {
    const over = text.length - MAX_TEXT_LENGTH;
    text = fill({ ...values, clinic: clinic.slice(0, Math.max(12, clinic.length - over - 1)).trim() });
  }
  return text;
}

/**
 * Problems with a clinic's wording for a template, or [] when it's fine.
 * Checked with long, realistic values so the real texts fit too.
 */
export function templateProblems(key: TemplateKey, body: string): string[] {
  const out: string[] = [];
  const t = body.trim();
  if (!t) return ["The text is empty."];
  if (!t.startsWith(BRAND_PREFIX)) out.push(`Start with "${BRAND_PREFIX}".`);
  if (!t.endsWith(STOP_LINE)) out.push(`End with "${STOP_LINE}".`);
  const used = templateVariables(t);
  const allowed = TEMPLATE_VARIABLES[key] as string[];
  for (const v of used) if (!allowed.includes(v)) out.push(`{{${v}}} isn't available here. Use: ${allowed.map((a) => `{{${a}}}`).join(", ")}.`);
  for (const v of REQUIRED_VARIABLES[key]) if (!used.includes(v)) out.push(`Include {{${v}}}.`);
  if (/\{\{|\}\}/.test(t.replace(VAR, ""))) out.push("A {{variable}} isn't closed properly.");
  const rendered = renderTemplate(t, LONG_VALUES);
  if (rendered.length > MAX_TEXT_LENGTH) out.push(`Too long: ${rendered.length} characters with long names (the limit is ${MAX_TEXT_LENGTH}).`);
  for (const p of textProblems(rendered, TEMPLATE_KIND[key])) {
    if (/brand|STOP line|too long/.test(p)) continue; // said above, in plainer words
    out.push(`The text ${p}.`);
  }
  if (plainText(t) !== t) out.push("Use plain letters and punctuation only (no emoji or curly quotes).");
  return out;
}

/** The preview: the text with sample values, its length, and its problems. */
export function previewTemplate(key: TemplateKey, body: string) {
  const text = renderTemplate(body.trim(), SAMPLE_VALUES);
  return { text, length: text.length, problems: templateProblems(key, body) };
}
