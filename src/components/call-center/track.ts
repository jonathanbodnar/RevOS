/** Call center taps and errors that no server route sees otherwise. */
export type CallCenterEvent =
  | "ui.call_desk.error"
  | "ui.call_desk.copy_number"
  | "ui.call_desk.open_from_search"
  | "ui.call_desk.cancel_prompt"
  | "ui.call_center_team.slack_test"
  | "ui.call_center_team.error"
  | "ui.call_desk.reason"
  | "ui.call_desk.script_toggle"
  | "ui.call_center.error";

/** Records one event through `/api/call-center/events`; never throws or blocks. */
export function trackCallCenter(action: CallCenterEvent, data: { clinicId?: string; detail?: string } = {}) {
  try {
    void fetch("/api/call-center/events", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, clinicId: data.clinicId, detail: data.detail?.slice(0, 120) }),
      keepalive: true,
    }).catch(() => {});
  } catch {
    // Telemetry must never break the desk.
  }
}
