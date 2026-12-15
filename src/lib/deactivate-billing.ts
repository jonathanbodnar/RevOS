/**
 * Cancelling a patient's recurring billing when they are marked inactive.
 *
 * RevOS is the scheduler (src/lib/billing.ts), so cancelling is stopping our
 * own rows. It's still never automatic: the caller counts first, a human
 * confirms, and only then do we cancel. Reactivating a patient deliberately
 * does NOT resume anything.
 *
 * A row LunarPay still bills (or one mid-move) is cancelled at LunarPay and
 * confirmed there first; if LunarPay won't confirm, it's left active and
 * reported, since marking it cancelled here wouldn't stop LunarPay.
 */
import { prisma } from "./prisma";
import { cancelAtLunarPay } from "./fortis-migration";

export type BillingToCancel = {
  subscriptions: { id: string; processor: string; amountCents: number; nextPaymentOn: Date | null }[];
  schedules: { id: string; processor: string; totalAmountCents: number; paidAmountCents: number }[];
};

/** What would be cancelled — for the confirmation prompt. Read-only. */
export async function pendingBillingForCustomer(
  customerId: string,
): Promise<BillingToCancel> {
  const [subscriptions, schedules] = await Promise.all([
    prisma.subscription.findMany({
      where: { customerId, status: "active" },
      select: { id: true, processor: true, amountCents: true, nextPaymentOn: true },
    }),
    prisma.paymentSchedule.findMany({
      where: { customerId, status: "active" },
      select: { id: true, processor: true, totalAmountCents: true, paidAmountCents: true },
    }),
  ]);
  return { subscriptions, schedules };
}

export type CancelOutcome = {
  subscriptionsCancelled: number;
  schedulesCancelled: number;
  errors: string[];
};

/**
 * Stop one subscription's billing. RevOS bills a Fortis row, so cancelling
 * stops the billing cron for it; a row LunarPay still bills (or one mid-move)
 * is cancelled at LunarPay and confirmed there first (throws if it won't).
 */
export async function cancelSubscriptionBilling(sub: { id: string; processor: string }): Promise<void> {
  if (sub.processor === "fortis") {
    await prisma.subscription.update({
      where: { id: sub.id },
      data: { status: "cancelled", cancelledAt: new Date(), cancelReason: "manual" },
    });
  } else {
    await cancelAtLunarPay("subscription", sub.id);
  }
}

/** Stop one installment plan's future payments (same rules as a subscription). */
export async function cancelScheduleBilling(sch: { id: string; processor: string }): Promise<void> {
  if (sch.processor === "fortis") {
    await prisma.paymentSchedule.update({
      where: { id: sch.id },
      data: { status: "cancelled" },
    });
  } else {
    await cancelAtLunarPay("schedule", sch.id);
  }
}

/**
 * Cancel every active subscription and schedule for a customer. Per-item error
 * handling: one failure must not abandon the rest, because a partial
 * cancellation that stops silently is how a patient keeps getting billed.
 */
export async function cancelBillingForCustomer(
  customerId: string,
): Promise<CancelOutcome> {
  const { subscriptions, schedules } = await pendingBillingForCustomer(customerId);
  const errors: string[] = [];
  let subscriptionsCancelled = 0;
  let schedulesCancelled = 0;

  for (const sub of subscriptions) {
    try {
      await cancelSubscriptionBilling(sub);
      subscriptionsCancelled++;
    } catch (e) {
      errors.push(`subscription ${sub.id}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  for (const sch of schedules) {
    try {
      await cancelScheduleBilling(sch);
      schedulesCancelled++;
    } catch (e) {
      errors.push(`schedule ${sch.id}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  return { subscriptionsCancelled, schedulesCancelled, errors };
}
