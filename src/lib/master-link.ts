/**
 * Master (configurable) payment link constants.
 *
 * A master link is a single reusable global link where the payer chooses the
 * amounts at checkout instead of the admin baking them into the link:
 *   - a down payment amount (optionally split 50/50 with a second dated payment)
 *   - an optional monthly subscription, $250 or $350, starting on a chosen date
 *
 * The 3.9% + $0.39 processing fee is applied to every resulting payment (the
 * down payment, the split second payment, and each subscription cycle).
 */

// The monthly subscriptions a payer can pick on a master link, pre-fee: the
// original $250 and $350 (Lisa, Dec 2026: "Add $350.00/month subscription").
// The server accepts only these amounts.
export const MASTER_SUBSCRIPTION_OPTIONS_CENTS = [25000, 35000] as const;
export type MasterSubscriptionCents = (typeof MASTER_SUBSCRIPTION_OPTIONS_CENTS)[number];

// The amount when a checkout doesn't say which (pages loaded before the $350
// option existed).
export const MASTER_SUBSCRIPTION_CENTS: MasterSubscriptionCents = 25000;

// Master subscriptions always bill monthly.
export const MASTER_SUBSCRIPTION_FREQUENCY = "monthly" as const;

// Default number of days until the first subscription charge.
export const MASTER_SUBSCRIPTION_DEFAULT_DAYS = 30;
