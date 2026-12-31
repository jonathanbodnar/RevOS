"use client";

import type { MasterToggle, PayFailReason, PayMode, RECURRING_AUTH_BLOCKED_AT, RECURRING_AUTH_PLANS, RecurringAuthMode } from "@/lib/pay-events";

export type { MasterToggle, PayFailReason, PayMode, RecurringAuthMode } from "@/lib/pay-events";
type AuthPlan = (typeof RECURRING_AUTH_PLANS)[number];
type AuthBlockedAt = (typeof RECURRING_AUTH_BLOCKED_AT)[number];

export type PublicPage = "home" | "text_reminders" | "privacy" | "terms" | "login";
export type PublicLinkTarget =
  | PublicPage
  | "email"
  | "phone"
  | "sign_in"
  | "revos_platform"
  // The home page's sections, from the header and footer.
  | "services"
  | "how_it_works"
  | "clinics"
  | "contact";

export type PublicEvent =
  | { action: "ui.text_reminders.consent_toggle"; box: "appointments" | "marketing" | "billing"; checked: boolean }
  | { action: "ui.pay.texts_toggle"; session: string; mode: PayMode; checked: boolean }
  | { action: "ui.save_card.texts_toggle"; session: string; checked: boolean }
  | {
      action: "ui.text_reminders.error";
      reason: "missing_name" | "invalid_phone" | "rate_limited" | "stale_page" | "server" | "network";
    }
  | { action: "ui.public_page.link_open"; from: PublicPage; to: PublicLinkTarget }
  // The pay page (/pay/<token>). `session` is the checkout session's id, never the token.
  | { action: "ui.pay.submit"; session: string; mode: PayMode }
  | { action: "ui.pay.result"; session: string; mode: PayMode; ok: boolean; reason?: PayFailReason; status?: number }
  | { action: "ui.pay_master.toggle"; session: string; control: MasterToggle; on: boolean }
  // The recurring-billing box (pay page and save-card page): shown once per
  // page view, ticked or unticked, and an attempt to go on without it.
  | { action: "ui.pay.recurring_auth.view"; session: string; mode: RecurringAuthMode; plan: AuthPlan }
  | { action: "ui.pay.recurring_auth.toggle"; session: string; mode: RecurringAuthMode; checked: boolean }
  | { action: "ui.pay.recurring_auth.blocked"; session: string; mode: RecurringAuthMode; at: AuthBlockedAt }
  | { action: "ui.pay.recurring_auth.resubmit"; session: string; mode: RecurringAuthMode }
  // The save-card page (/pay/save-card/<token>): card submitted, and the outcome.
  | { action: "ui.save_card.submit"; session: string }
  | { action: "ui.save_card.result"; session: string; ok: boolean; reason?: PayFailReason; status?: number };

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
