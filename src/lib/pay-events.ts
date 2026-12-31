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
  "card_entry", // the card form reported an error
  "server", // RevOS refused or the payment was declined
  "card_disputed", // the card has a dispute with the bank: RevOS won't charge it (src/lib/disputes)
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
