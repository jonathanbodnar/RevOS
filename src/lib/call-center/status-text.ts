/**
 * The clinics' own status words, both ways.
 *
 * Each clinic has a Google Sheet ("Client Marketing Sheet") with a Status
 * column. Two vocabularies are in use:
 *  - "detailed" (the current template, e.g. St. Mary's): Attempt 1–3, Lost -
 *    Unable to Contact, Call Back, Not a good time, Not Interested, Phone Call
 *    Kill, Location, Service Not Offered, Wrong Number, Busy Signal, Spam,
 *    Appointment Set via Phone, Booked through automation.
 *  - "simple" (older sheets, e.g. Youthful Magnolia): Not Called Yet, New Lead,
 *    No Answer, Voicemail, Nurturing, Lost, Not Qualified, Booked, Booked then
 *    cancelled.
 *
 * readStatus() turns either into a stage plus the detail the desk keeps
 * (tries, reason, how it was booked). statusLabel() turns a lead back into the
 * sheet's words. Isomorphic: no server imports.
 */
import {
  LOST_HUNG_UP,
  LOST_NOT_INTERESTED,
  LOST_UNABLE,
  NQ_REASONS,
  type CallbackReason,
  type NqReason,
  type Stage,
} from "./stages";

export type StatusRead = {
  stage: Stage;
  /** "Attempt 2" → 2 no-answer tries used. */
  attempts?: number;
  /** Lost or not-qualified reason (Lead.lostReason). */
  lostReason?: string;
  callbackReason?: CallbackReason;
  /** "phone" = set by a caller; "automation" = booked online or by a text flow. */
  bookedVia?: "phone" | "automation";
};

const NQ_PATTERNS: [RegExp, NqReason][] = [
  [/^location$/, "Location"],
  [/service.*not.*offer|not.*offer/, "Service not offered"],
  [/wrong.*(number|#)/, "Wrong number"],
  [/busy/, "Busy signal"],
  [/^spam$/, "Spam"],
];

/** A status from a sheet or CRM → stage and detail. Unknown text is "new". */
export function readStatus(status: string | null | undefined): StatusRead {
  const s = String(status ?? "").toLowerCase().replace(/\s+/g, " ").trim();
  if (!s || /not called|^new( lead)?$/.test(s)) return { stage: "new" };
  if (/cancel|resched|no.?show/.test(s)) return { stage: "resched" };

  const attempt = s.match(/^attempt\s*#?\s*(\d+)$/);
  if (attempt) return { stage: "cycle", attempts: Math.max(1, Number(attempt[1])) };
  if (/unable to contact/.test(s)) return { stage: "lost", lostReason: LOST_UNABLE };
  if (/no answer|voicemail|^vm$|^na$/.test(s)) return { stage: "cycle", attempts: 1 };

  if (/not a good time/.test(s)) return { stage: "nurture", callbackReason: "Not a good time" };
  if (/nurtur|call ?back|follow/.test(s)) return { stage: "nurture", callbackReason: "Call back" };

  if (/front desk/.test(s)) return { stage: "handed" };
  if (/show(ed)?$/.test(s) && !/no/.test(s)) return { stage: "showed" };
  if (/automation|online|self.?book/.test(s)) return { stage: "booked", bookedVia: "automation" };
  if (/via phone|set via|^set$|^appointment set/.test(s)) return { stage: "booked", bookedVia: "phone" };
  if (/book|sched/.test(s)) return { stage: "booked" };

  for (const [re, reason] of NQ_PATTERNS) if (re.test(s)) return { stage: "dnq", lostReason: reason };
  if (/not qual|dnq|disqual/.test(s)) return { stage: "dnq" };
  if (/do not call|dnc|remove/.test(s)) return { stage: "dnc" };
  if (/call kill|hung up|hang ?up/.test(s)) return { stage: "lost", lostReason: LOST_HUNG_UP };
  if (/not interest/.test(s)) return { stage: "lost", lostReason: LOST_NOT_INTERESTED };
  if (/lost/.test(s)) return { stage: "lost" };
  return { stage: "new" };
}

export const SHEET_STYLES = ["detailed", "simple"] as const;
export type SheetStyle = (typeof SHEET_STYLES)[number];

/** Every value statusLabel() can write, per style: the sheet's dropdown. */
export const SHEET_STATUSES: Record<SheetStyle, string[]> = {
  detailed: [
    "Attempt 1",
    "Attempt 2",
    "Attempt 3",
    "Lost - Unable to Contact",
    "Call Back",
    "Not a good time",
    "Not Interested",
    "Phone Call Kill",
    "Location",
    "Service Not Offered",
    "Wrong Number",
    "Busy Signal",
    "Spam",
    "Not Qualified",
    "Appointment Set via Phone",
    "Booked through automation",
    "Booked then cancelled",
    "Front desk to text",
    "Showed",
    "Do Not Call",
  ],
  simple: [
    "Not Called Yet",
    "New Lead",
    "No Answer",
    "Voicemail",
    "Nurturing",
    "Lost",
    "Not Qualified",
    "Booked",
    "Booked then cancelled",
    "Front desk to text",
    "Showed",
    "Do Not Call",
  ],
};

export type LabelLead = {
  stage: string;
  attempts: number;
  lostReason: string | null;
  callbackReason: string | null;
  bookedVia: string | null;
};

const NQ_LABEL: Record<NqReason, string> = {
  Location: "Location",
  "Service not offered": "Service Not Offered",
  "Wrong number": "Wrong Number",
  "Busy signal": "Busy Signal",
  Spam: "Spam",
};

/** A lead's status in the sheet's words. "" means leave the cell blank (not called yet). */
export function statusLabel(lead: LabelLead, style: SheetStyle): string {
  const simple = style === "simple";
  switch (lead.stage) {
    case "new":
      return simple ? "Not Called Yet" : "";
    case "cycle":
      return simple ? "No Answer" : `Attempt ${Math.max(1, lead.attempts || 0)}`;
    case "nurture":
      return simple ? "Nurturing" : lead.callbackReason === "Not a good time" ? "Not a good time" : "Call Back";
    case "booked":
      if (simple) return "Booked";
      // The call center's own booking is "via Phone"; the clinic's (online or its own CRM) isn't the call center's.
      return lead.bookedVia === "automation" || lead.bookedVia === "clinic_crm" ? "Booked through automation" : "Appointment Set via Phone";
    case "resched":
      return "Booked then cancelled";
    case "handed":
      return "Front desk to text";
    case "showed":
      return "Showed";
    case "lost":
      if (simple) return "Lost";
      if (lead.lostReason === LOST_UNABLE) return "Lost - Unable to Contact";
      if (lead.lostReason === LOST_HUNG_UP) return "Phone Call Kill";
      return "Not Interested";
    case "dnq":
      if (simple) return "Not Qualified";
      return (NQ_REASONS as readonly string[]).includes(lead.lostReason ?? "")
        ? NQ_LABEL[lead.lostReason as NqReason]
        : "Not Qualified";
    case "dnc":
      return "Do Not Call";
    default:
      return "";
  }
}

/**
 * Does the sheet's current text already say what the lead's status is? Then
 * the sync leaves it alone, so a sheet's own wording ("New Lead", "Voicemail")
 * isn't replaced by a synonym.
 */
export function sameStatus(text: string | null | undefined, lead: LabelLead): boolean {
  const r = readStatus(text);
  if (r.stage !== lead.stage) return false;
  if (r.stage === "cycle" && /^\s*attempt/i.test(text ?? "")) return (r.attempts ?? 1) === Math.max(1, lead.attempts || 0);
  if (r.stage === "nurture" && r.callbackReason === "Not a good time") return lead.callbackReason === "Not a good time";
  if ((r.stage === "lost" || r.stage === "dnq") && r.lostReason) return r.lostReason === lead.lostReason;
  if (r.stage === "booked" && r.bookedVia) return r.bookedVia === (lead.bookedVia ?? "phone");
  return true;
}

/** Short status for the desk: "No answer · try 2", "Not qualified · Wrong number". */
export function statusDetail(lead: LabelLead): string | null {
  switch (lead.stage) {
    case "cycle":
      return lead.attempts ? `try ${lead.attempts}` : null;
    case "nurture":
      return lead.callbackReason === "Not a good time" ? "Not a good time" : null;
    case "booked":
      return lead.bookedVia === "automation" ? "booked online" : lead.bookedVia === "phone" ? "set by phone" : null;
    case "lost":
    case "dnq":
      return lead.lostReason;
    default:
      return null;
  }
}
