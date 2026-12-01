"use client";

export type PublicPage = "text_reminders" | "privacy" | "terms" | "login";
export type PublicLinkTarget = PublicPage | "email" | "phone" | "sign_in";

export type PublicEvent =
  | { action: "ui.text_reminders.consent_toggle"; box: "appointments" | "marketing"; checked: boolean }
  | {
      action: "ui.text_reminders.error";
      reason: "missing_name" | "invalid_phone" | "rate_limited" | "stale_page" | "server" | "network";
    }
  | { action: "ui.public_page.link_open"; from: PublicPage; to: PublicLinkTarget };

/** Fire-and-forget telemetry that survives the page navigating away. */
export function trackPublic(event: PublicEvent) {
  const body = JSON.stringify(event);
  try {
    if (navigator.sendBeacon?.("/api/public/events", body)) return;
  } catch {
    // Fall through to fetch.
  }
  void fetch("/api/public/events", { method: "POST", body, keepalive: true }).catch(() => {});
}
