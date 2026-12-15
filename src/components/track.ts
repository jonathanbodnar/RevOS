/**
 * Taps, opens and errors on signed-in pages that no server route sees
 * otherwise. Each action must be listed in `/api/events`.
 */
export type AppEvent =
  | "ui.assign_clinic.select"
  | "ui.assign_clinic.error"
  | "ui.customer_profile.tab"
  | "ui.customer_notes.error"
  | "ui.clinic_switcher.open"
  | "ui.clinic_switcher.dismiss"
  | "ui.clinic_switcher.error"
  | "ui.admin_user_clinics.open"
  | "ui.admin_user_clinics.cancel"
  | "ui.admin_user_clinics.error"
  | "ui.swap_card.open"
  | "ui.swap_card.cancel"
  | "ui.swap_card.error"
  | "ui.admin_fortis_move.run"
  | "ui.admin_fortis_move.error"
  | "ui.payouts.open"
  | "ui.payouts.cancel"
  | "ui.payouts.csv"
  | "ui.payouts.error"
  | "ui.payout_import.file"
  | "ui.payout_import.error"
  | "ui.automations.error"
  | "ui.outside_payment.error"
  | "ui.clinic_api_key.copy"
  | "ui.clinic_api.error"
  | "ui.open_patient.error";

/** Records one event through `/api/events`; never throws or blocks. */
export function trackEvent(action: AppEvent, data: { target?: string; detail?: string } = {}) {
  try {
    void fetch("/api/events", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, target: data.target, detail: data.detail?.slice(0, 120) }),
      keepalive: true,
    }).catch(() => {});
  } catch {
    // Telemetry must never break the page.
  }
}
