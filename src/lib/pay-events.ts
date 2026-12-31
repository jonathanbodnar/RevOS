/**
 * The pay page's telemetry vocabulary, shared by the page (src/components/public/track.ts)
 * and the open events route that checks it (src/app/api/public/events).
 */
export const PAY_MODES = ["payment", "subscription", "combined", "installments", "master"] as const;
export type PayMode = (typeof PAY_MODES)[number];

/** Why a pay-page step failed: a code only, never the message shown. */
export const PAY_FAIL_REASONS = [
  "init", // the card form couldn't be set up
  "sdk_missing", // the card form's script didn't load
  "missing_fields", // name, email or phone left blank
  "invalid_plan", // a master-link amount or date that doesn't work
  "recurring_auth", // the later-payments box wasn't ticked, or the terms changed
  "card_entry", // the card form reported an error
  "server", // RevOS refused or the payment was declined
  "incomplete", // paid, but the rest of the plan couldn't be set up
  "network",
] as const;
export type PayFailReason = (typeof PAY_FAIL_REASONS)[number];

/** The master link's switches. */
export const MASTER_TOGGLES = [
  "subscription_250",
  "subscription_350",
  "split",
  "care_credit_first",
  "care_credit_second",
  "schedule_first",
] as const;
export type MasterToggle = (typeof MASTER_TOGGLES)[number];

/** The pages with the recurring-billing box (src/lib/recurring-auth): the pay page's modes and the save-card page. */
export const RECURRING_AUTH_MODES = [...PAY_MODES, "save_card"] as const;
export type RecurringAuthMode = (typeof RECURRING_AUTH_MODES)[number];
/** What the box covers (src/lib/recurring-auth planKind). */
export const RECURRING_AUTH_PLANS = ["subscription", "installments", "scheduled", "mixed"] as const;
/** Where a payer tried to go on without ticking it. */
export const RECURRING_AUTH_BLOCKED_AT = ["card_form", "submit", "server"] as const;
