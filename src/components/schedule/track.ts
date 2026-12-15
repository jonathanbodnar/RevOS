import type { ScheduleEvent } from "@/lib/schedule/events";

/** Records one schedule-page event through `/api/schedule/events`; never throws or blocks. */
export function trackSchedule(action: ScheduleEvent, data: { target?: string; detail?: string } = {}) {
  try {
    void fetch("/api/schedule/events", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, target: data.target?.slice(0, 60), detail: data.detail?.slice(0, 120) }),
      keepalive: true,
    }).catch(() => {});
  } catch {
    // Telemetry must never break the page.
  }
}
