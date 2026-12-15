/**
 * Consult bookings and the clinic's CRM (src/lib/schedule/bookings-server.ts
 * does the writing and sending). Pure and isomorphic.
 *
 * Every consult the desk books becomes a ConsultBooking. If the clinic's CRM
 * takes bookings from RevOS (Zenoti or Mindbody, connected, with bookings
 * turned on), RevOS sends it there. Otherwise, or if sending fails, it goes
 * on the clinic's "Bookings to enter" list until someone there taps
 * "Entered in CRM". A booking that moves or is cancelled after it reached
 * the CRM goes back on that list so the clinic changes it there too.
 */

export const CRM_STATUSES = [
  "pending",
  "sending",
  "sent",
  "failed",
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
  to_enter: "badge-yellow",
  entered: "badge-green",
  cancel_in_crm: "badge-red",
  cancelled: "badge-slate",
  not_needed: "badge-slate",
};

export function isCrmStatus(v: unknown): v is CrmStatus {
  return typeof v === "string" && (CRM_STATUSES as readonly string[]).includes(v);
}

/** Reached the clinic's CRM (sent by RevOS or entered by the clinic). */
export function inCrm(status: string): boolean {
  return status === "sent" || status === "entered";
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
 * What the clinic still has to do in its CRM for a booking, or null.
 *  - enter:  RevOS couldn't send it (no connection, bookings off, or a failed send)
 *  - update: its time moved after it reached the CRM
 *  - cancel: it was cancelled after it reached the CRM
 */
export type ClinicAction = "enter" | "update" | "cancel";

export function clinicAction(b: { crmStatus: string; changedAt: Date | string | null; cancelledAt: Date | string | null }): ClinicAction | null {
  if (b.crmStatus === "cancel_in_crm") return "cancel";
  if (b.cancelledAt) return null;
  if (b.crmStatus === "to_enter" || b.crmStatus === "failed") return "enter";
  if (inCrm(b.crmStatus) && b.changedAt) return "update";
  return null;
}

export const CLINIC_ACTION_LABEL: Record<ClinicAction, string> = {
  enter: "Enter it in your CRM",
  update: "New time: change it in your CRM",
  cancel: "Cancelled: cancel it in your CRM",
};

/** The button on the clinic's list. */
export const CLINIC_ACTION_BUTTON: Record<ClinicAction, string> = {
  enter: "Entered in CRM",
  update: "Changed in CRM",
  cancel: "Cancelled in CRM",
};

/** How long a send may be stuck in "sending" before a retry can take it over. */
export const STALE_SENDING_MS = 5 * 60_000;

/** May this booking be sent (again) now? */
export function canRetry(b: { crmStatus: string; updatedAt: Date; cancelledAt: Date | null }, now: Date): boolean {
  if (b.cancelledAt) return false;
  if (b.crmStatus === "pending" || b.crmStatus === "failed" || b.crmStatus === "to_enter") return true;
  return b.crmStatus === "sending" && now.getTime() - b.updatedAt.getTime() > STALE_SENDING_MS;
}

/** First name and last initial, the way the flash sheet and calendars show a patient. */
export function shortName(first: string | null | undefined, last: string | null | undefined): string {
  const f = (first ?? "").trim().split(/\s+/)[0] ?? "";
  const l = (last ?? "").trim().charAt(0).toUpperCase();
  const name = [f ? f.charAt(0).toUpperCase() + f.slice(1) : "", l ? `${l}.` : ""].filter(Boolean).join(" ");
  return name || "Patient";
}
