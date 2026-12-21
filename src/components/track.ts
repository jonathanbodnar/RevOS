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
  | "ui.admin_fortis_move.open_patient"
  | "ui.admin_fortis_move.fix"
  | "ui.admin_fortis_move.dismiss"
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
  | "ui.cancel_request.open"
  | "ui.cancel_request.cancel"
  | "ui.cancel_request.error"
  | "ui.admin_cancel_requests.action"
  | "ui.admin_cancel_requests.error"
  | "ui.admin_churn_report.download"
  | "ui.admin_churn_import.action"
  | "ui.admin_churn_import.error"
  | "ui.admin_anomalies.action"
  | "ui.admin_anomalies.error"
  | "ui.admin_flows.pause"
  | "ui.admin_flows.fee"
  | "ui.admin_flows.section"
  | "ui.admin_flows.error"
  | "ui.admin_implementors.error"
  | "ui.admin_implementors.link_create"
  | "ui.admin_implementors.link_revoke"
  | "ui.admin_implementors.link_copy"
  | "ui.admin_implementors.set_usual_clinic"
  | "ui.admin_implementor.days_set"
  | "ui.admin_implementor.work_days"
  | "ui.admin_implementor.month"
  | "ui.admin_implementor.error"
  | "ui.admin_implementor.day_pick"
  | "ui.admin_flows.all_clinics_text_open"
  | "ui.admin_flows.dismiss"
  | "ui.admin_flow_settings.save"
  | "ui.admin_flow_settings.reset"
  | "ui.admin_flow_settings.preview"
  | "ui.admin_flow_settings.error"
  | "ui.customer_texts.open"
  | "ui.add_card.open"
  | "ui.add_card.close"
  | "ui.add_card.error"
  | "ui.card_link.copy"
  | "ui.card_link.cancel"
  | "ui.card_link.error"
  | "ui.charge_form.error"
  | "ui.holds.open"
  | "ui.holds.cancel"
  | "ui.holds.error"
  | "ui.clinic_team.open"
  | "ui.clinic_team.cancel"
  | "ui.clinic_team.role"
  | "ui.clinic_team.error"
  | "ui.admin_users.role"
  | "ui.admin_users.error"
  | "ui.admin_clinics.link_copy"
  | "ui.admin_clinics.link_open"
  | "ui.admin_clinics.link_make"
  | "ui.admin_clinics.link_error";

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
