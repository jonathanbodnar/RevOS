/**
 * Taps, opens and errors on signed-in pages that no server route sees
 * otherwise. Each action must be listed in `/api/events`.
 */
export type AppEvent =
  | "ui.assign_clinic.select"
  | "ui.assign_clinic.error"
  | "ui.customer_profile.tab"
  | "ui.customer_notes.error";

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
