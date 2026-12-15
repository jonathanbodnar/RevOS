/**
 * Consult bookings and the clinic's CRM (src/lib/schedule/bookings-server.ts
 * does the writing and sending). Pure and isomorphic.
 *
 * Every consult the desk books becomes a ConsultBooking. If the clinic's CRM
 * takes bookings from RevOS (Zenoti or Mindbody, connected, with bookings
 * turned on), RevOS sends it there once. Otherwise, or if sending fails, it
 * goes on the clinic's "Bookings to enter" list until someone there taps
 * "Entered in CRM". A booking that moves or is cancelled after it reached
 * the CRM goes back on that list so the clinic changes it there too.
 *
 * Never booking twice: a booking is sent automatically only while "pending"
 * (its first send). A send that may have reached the CRM without a clear
 * answer becomes "unknown" (the clinic checks); only a "failed" send (the CRM
 * certainly doesn't have it) can be sent again, and only after checking the
 * CRM for an appointment at that time.
 */

export const CRM_STATUSES = [
  "pending",
  "sending",
  "sent",
  "failed",
  "unknown",
  "to_enter",
  "entered",
  "cancel_in_crm",
  "cancelled",
  "not_needed",
] as const;
export type CrmStatus = (typeof CRM_STATUSES)[number];

export const CRM_STATUS_LABEL: Record<CrmStatus, string> = {
  pending: "Waiting to send",
  sending: "Sending",
  sent: "In the CRM",
  failed: "Couldn't send",
  unknown: "May be in the CRM",
  to_enter: "Clinic enters it",
  entered: "Entered by the clinic",
  cancel_in_crm: "Cancel it in the CRM",
  cancelled: "Cancelled",
  not_needed: "From a sheet",
};

export const CRM_STATUS_BADGE: Record<CrmStatus, string> = {
  pending: "badge-yellow",
  sending: "badge-yellow",
  sent: "badge-green",
  failed: "badge-red",
  unknown: "badge-red",
  to_enter: "badge-yellow",
  entered: "badge-green",
  cancel_in_crm: "badge-red",
  cancelled: "badge-slate",
  not_needed: "badge-slate",
};

export function isCrmStatus(v: unknown): v is CrmStatus {
  return typeof v === "string" && (CRM_STATUSES as readonly string[]).includes(v);
}

/** In the clinic's CRM: sent by RevOS, entered by the clinic, or a past booking from a sheet (typed in by hand). */
export function inCrm(status: string): boolean {
  return status === "sent" || status === "entered" || status === "not_needed";
}

/** What a desk result did to the lead's appointment. */
export type BookingChange =
  | { kind: "none" }
  | { kind: "new"; at: Date }
  | { kind: "moved"; from: Date; to: Date }
  | { kind: "cancelled"; from: Date };

export function bookingChange(before: Date | null | undefined, after: Date | null | undefined): BookingChange {
  const b = before ?? null;
  const a = after ?? null;
  if (!b && a) return { kind: "new", at: a };
  if (b && !a) return { kind: "cancelled", from: b };
  if (b && a && b.getTime() !== a.getTime()) return { kind: "moved", from: b, to: a };
  return { kind: "none" };
}

/** Where a new booking starts: sent to the CRM, or on the clinic's list. */
export function startingStatus(canSend: boolean): CrmStatus {
  return canSend ? "pending" : "to_enter";
}

/**
 * How long a booking may sit waiting to send ("pending") or mid-send
 * ("sending") before it counts as stuck: the clinic checks its CRM, and it
 * shows in the anomaly queue.
 */
export const STALE_SENDING_MS = 15 * 60_000;

/** Waiting to send, or mid-send, for longer than STALE_SENDING_MS. */
export function isStuck(b: { crmStatus: string; updatedAt?: Date | string | null }, now?: Date): boolean {
  return (
    (b.crmStatus === "pending" || b.crmStatus === "sending") &&
    !!now &&
    !!b.updatedAt &&
    now.getTime() - new Date(b.updatedAt).getTime() > STALE_SENDING_MS
  );
}

/**
 * What the clinic still has to do in its CRM for a booking, or null.
 *  - enter:  RevOS didn't send it (no connection, sending off, or a send the CRM refused)
 *  - check:  a send got no clear answer or got stuck, so the CRM may have it: check, enter it if not
 *  - update: its time moved after it reached the CRM
 *  - cancel: it was cancelled after it reached (or may have reached) the CRM
 */
export type ClinicAction = "enter" | "check" | "update" | "cancel";

export function clinicAction(
  b: {
    crmStatus: string;
    changedAt: Date | string | null;
    cancelledAt: Date | string | null;
    updatedAt?: Date | string | null;
    /** False when a no-show or a cancel the clinic reported ended it: nothing to cancel there. */
    cancelNeedsCrm?: boolean | null;
  },
  now?: Date,
): ClinicAction | null {
  if (b.crmStatus === "cancel_in_crm") return "cancel";
  if (b.cancelledAt) {
    // Cancelled while a send was stuck: it may be in the CRM, so cancel it there if it is.
    return b.crmStatus === "sending" && isStuck(b, now) && b.cancelNeedsCrm !== false ? "cancel" : null;
  }
  if (b.crmStatus === "unknown" || isStuck(b, now)) return "check";
  if (b.crmStatus === "to_enter" || b.crmStatus === "failed") return "enter";
  if (inCrm(b.crmStatus) && b.changedAt) return "update";
  return null;
}

export const CLINIC_ACTION_LABEL: Record<ClinicAction, string> = {
  enter: "Enter it in your CRM",
  check: "RevOS may have sent it: check your CRM, enter it at this time if it's not there",
  update: "New time: change it in your CRM",
  cancel: "Cancelled: cancel it in your CRM",
};

/** The button on the clinic's list. */
export const CLINIC_ACTION_BUTTON: Record<ClinicAction, string> = {
  enter: "Entered in CRM",
  check: "It's in our CRM",
  update: "Changed in CRM",
  cancel: "Cancelled in CRM",
};

/**
 * May the call center press "Send again"? Only after a send the CRM refused
 * outright ("failed": it certainly doesn't have it). Never for bookings the
 * clinic enters, for sends that may have landed, or for cancelled ones.
 */
export function canRetry(b: { crmStatus: string; cancelledAt: Date | null }): boolean {
  return !b.cancelledAt && b.crmStatus === "failed";
}

/** First name and last initial, the way the flash sheet and calendars show a patient. */
export function shortName(first: string | null | undefined, last: string | null | undefined): string {
  const f = (first ?? "").trim().split(/\s+/)[0] ?? "";
  const l = (last ?? "").trim().charAt(0).toUpperCase();
  const name = [f ? f.charAt(0).toUpperCase() + f.slice(1) : "", l ? `${l}.` : ""].filter(Boolean).join(" ");
  return name || "Patient";
}
