/**
 * RevOS's own billing: subscriptions and installment plans, charged through
 * Fortis. Before Dec 2026 LunarPay kept these schedules and charged them; now
 * RevOS keeps them and the daily billing cron (`/api/cron/billing`) charges
 * whatever is due.
 *
 * The one rule: a period is never charged twice. Every try writes a
 * BillingAttempt row BEFORE Fortis is called, keyed on (kind, target, period,
 * attempt number). A second run, a crash and rerun, or two runs at once all
 * hit that key and skip. An answer we never got (timeout, 5xx) leaves the row
 * "unknown", which blocks the period until someone checks Fortis.
 *
 * Only rows with processor "fortis" are billed here. "lunarpay" rows are still
 * charged by LunarPay until they're moved; "moving" rows by no one.
 */
import type { PaymentMethod, PaymentSchedule, Prisma, Subscription } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import { isUniqueViolation } from "@/lib/charge-record";
import { recordFailedCharge } from "@/lib/failed-charge";
import { payments, PaymentError } from "@/lib/payments";

export type Frequency = "weekly" | "monthly" | "quarterly" | "yearly";

/**
 * Declined periods in a row before a subscription is cancelled (auto_failed).
 * A declined period isn't retried automatically: like LunarPay, the schedule
 * moves on to the next period and the decline goes to collections follow-up
 * (the failed Charge row and alert), where staff collect it by hand. An
 * automatic retry could charge a period staff had already collected.
 */
export const MAX_FAILED_PERIODS = 3;
/** A "pending" attempt older than this never got an answer: treat it as unknown. */
const STALE_PENDING_MS = 15 * 60 * 1000;

export const RENEWAL_DESCRIPTION = "Subscription renewal";
export const INSTALLMENT_DESCRIPTION = "Installment payment";

// ── Dates ───────────────────────────────────────────────────────────────────

/** UTC calendar day, "YYYY-MM-DD". */
export function dayKey(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** "YYYY-MM-DD" (or a full ISO string) as midnight UTC that day. */
export function parseDay(day: string): Date {
  return new Date(day.length === 10 ? `${day}T00:00:00Z` : day);
}

function addMonthsClamped(d: Date, months: number): Date {
  const day = d.getUTCDate();
  const out = new Date(d);
  out.setUTCDate(1);
  out.setUTCMonth(out.getUTCMonth() + months);
  const last = new Date(Date.UTC(out.getUTCFullYear(), out.getUTCMonth() + 1, 0)).getUTCDate();
  out.setUTCDate(Math.min(day, last));
  return out;
}

/** One billing period later; month ends clamp (Jan 31 → Feb 28), never roll over. */
export function addFrequency(d: Date, frequency: string, n = 1): Date {
  switch (frequency) {
    case "weekly": {
      const out = new Date(d);
      out.setUTCDate(out.getUTCDate() + 7 * n);
      return out;
    }
    case "quarterly":
      return addMonthsClamped(d, 3 * n);
    case "yearly":
      return addMonthsClamped(d, 12 * n);
    default:
      return addMonthsClamped(d, n);
  }
}

/**
 * The next due date after a period is settled. Steps from the period's own due
 * date, then keeps stepping until it's in the future, so a subscription that
 * fell behind is never back-billed for the periods it missed.
 */
export function nextDueAfter(due: Date, frequency: string, now: Date): Date {
  let n = 1;
  let next = addFrequency(due, frequency, n);
  while (next <= now && n < 520) {
    n += 1;
    next = addFrequency(due, frequency, n);
  }
  return next;
}

// ── Creating subscriptions and plans ─────────────────────────────────────────

export async function createSubscriptionRecord(input: {
  clinicId: string | null;
  customerId: string;
  paymentMethodId: string;
  paymentLinkId?: string | null;
  amountCents: number;
  frequency: string;
  /** The first day RevOS charges it (a first payment taken today is the caller's). */
  firstChargeOn: Date;
  description?: string | null;
  restartedFromId?: string | null;
}): Promise<Subscription> {
  return prisma.subscription.create({
    data: {
      processor: "fortis",
      clinicId: input.clinicId,
      customerId: input.customerId,
      paymentMethodId: input.paymentMethodId,
      paymentLinkId: input.paymentLinkId ?? null,
      amountCents: input.amountCents,
      frequency: input.frequency,
      status: "active",
      startOn: input.firstChargeOn,
      nextPaymentOn: input.firstChargeOn,
      description: input.description ?? null,
      restartedFromId: input.restartedFromId ?? null,
    },
  });
}

export type ScheduleItem = {
  id: string;
  /** Cents, fee included. */
  amount: number;
  /** "YYYY-MM-DD". */
  date: string;
  status: "pending" | "paid" | "failed" | "cancelled";
  fortisTransactionId?: string | null;
};

export function parseScheduleItems(raw: string | null | undefined): ScheduleItem[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.map((p, i) => {
      const it = p as Partial<ScheduleItem> & { id?: unknown };
      return {
        ...it,
        id: it.id != null ? String(it.id) : String(i + 1),
        amount: Math.round(Number(it.amount) || 0),
        date: String(it.date ?? "").slice(0, 10),
        status: (it.status as ScheduleItem["status"]) ?? "pending",
      };
    });
  } catch {
    return [];
  }
}

/** New plan items from [{ amount, date }]; ids continue after `after` (kept history). */
export function newScheduleItems(
  list: { amount: number; date: string }[],
  after: ScheduleItem[] = [],
): ScheduleItem[] {
  const start = after.reduce((m, it) => Math.max(m, Number(it.id) || 0), 0);
  return list.map((p, i) => ({
    id: String(start + i + 1),
    amount: Math.round(p.amount),
    date: p.date.slice(0, 10),
    status: "pending" as const,
  }));
}

export async function createScheduleRecord(input: {
  clinicId: string | null;
  customerId: string;
  paymentMethodId: string;
  description?: string | null;
  payments: { amount: number; date: string }[];
}): Promise<PaymentSchedule> {
  const items = newScheduleItems(input.payments);
  return prisma.paymentSchedule.create({
    data: {
      processor: "fortis",
      clinicId: input.clinicId,
      customerId: input.customerId,
      paymentMethodId: input.paymentMethodId,
      status: "active",
      totalAmountCents: items.reduce((s, it) => s + it.amount, 0),
      paidAmountCents: 0,
      description: input.description ?? null,
      paymentsJson: JSON.stringify(items),
    },
  });
}

// ── The billing run ──────────────────────────────────────────────────────────

export type BillingOutcome =
  | "paid"
  | "declined"
  | "cancelled_after_declines"
  | "unknown"
  | "skipped_already_tried"
  | "no_card"
  | "error";

export type BillingResult = {
  kind: "subscription" | "installment";
  targetId: string;
  periodKey: string;
  attempt: number;
  amountCents: number;
  outcome: BillingOutcome;
  chargeId?: string;
  fortisTransactionId?: string;
  error?: string;
};

export type BillingSummary = {
  dryRun: boolean;
  now: string;
  due: number;
  results: BillingResult[];
  counts: Record<BillingOutcome, number>;
  /** Attempts with no answer from Fortis: check these in Fortis before anything else. */
  unknownAttempts: { id: string; kind: string; targetId: string; periodKey: string; ageMinutes: number }[];
  /** Earlier unanswered charges found approved in Fortis and settled this run. */
  resolvedStuck: number;
  /** Set when Fortis refused the request itself (keys, setup): the run stopped. */
  stoppedForConfig?: string;
};

type CardRow = Pick<PaymentMethod, "id" | "fortisAccountVaultId" | "isActive" | "sourceType">;

async function claim(data: {
  kind: "subscription" | "installment";
  targetId: string;
  periodKey: string;
  attempt: number;
  amountCents: number;
}): Promise<string | null> {
  try {
    const row = await prisma.billingAttempt.create({ data: { ...data, status: "pending" } });
    return row.id;
  } catch (e) {
    if (isUniqueViolation(e)) return null;
    throw e;
  }
}

/** A failure before Fortis processed anything (keys, setup, validation): nothing was charged. */
function isConfigError(e: unknown): boolean {
  return e instanceof PaymentError && e.kind === "config";
}

class StopRun extends Error {}

async function chargeDue(opts: {
  kind: "subscription" | "installment";
  targetId: string;
  periodKey: string;
  attempt: number;
  amountCents: number;
  card: CardRow | null;
  clinicId: string | null;
  customerId: string;
  description: string;
  dryRun: boolean;
}): Promise<{ result: BillingResult; chargedTxn?: { id: string; amount: number; type: string } }> {
  const base = {
    kind: opts.kind,
    targetId: opts.targetId,
    periodKey: opts.periodKey,
    attempt: opts.attempt,
    amountCents: opts.amountCents,
  };
  const card = opts.card;
  if (!card || !card.isActive || !card.fortisAccountVaultId) {
    if (!opts.dryRun) {
      // Shows as a failed payment (and alerts once per period) so someone adds a card.
      await recordFailedCharge({
        clinicId: opts.clinicId,
        customerId: opts.customerId,
        paymentMethodId: card?.id ?? null,
        amountCents: opts.amountCents,
        reason: card && card.isActive ? "The card isn't set up in Fortis yet." : "No active card on file.",
        description: opts.description,
        externalId: `nocard:${opts.kind}:${opts.targetId}:${opts.periodKey}`,
      });
    }
    return { result: { ...base, outcome: "no_card" } };
  }
  if (opts.dryRun) return { result: { ...base, outcome: "paid" } };

  const attemptId = await claim(base);
  if (!attemptId) return { result: { ...base, outcome: "skipped_already_tried" } };

  try {
    const res = await payments.charge({
      accountVaultId: card.fortisAccountVaultId,
      amount: opts.amountCents,
      description: opts.description,
      kind: opts.kind === "subscription" ? "renewal" : "installment",
      reference: attemptId,
    });
    const txn = res.data;
    await prisma.billingAttempt.update({
      where: { id: attemptId },
      data: { status: "paid", fortisTransactionId: txn.id },
    });
    return {
      result: { ...base, outcome: "paid", fortisTransactionId: txn.id },
      chargedTxn: { id: txn.id, amount: txn.amount, type: txn.paymentMethod },
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (isConfigError(e)) {
      // Nothing was charged; free the period so the next run tries again, and
      // stop: every other charge would fail the same way.
      await prisma.billingAttempt.delete({ where: { id: attemptId } }).catch(() => {});
      throw new StopRun(msg);
    }
    if (e instanceof PaymentError && e.kind === "declined") {
      await prisma.billingAttempt.update({
        where: { id: attemptId },
        data: { status: "declined", error: msg.slice(0, 500), fortisTransactionId: e.transactionId ?? null },
      });
      await recordFailedCharge({
        clinicId: opts.clinicId,
        customerId: opts.customerId,
        paymentMethodId: card.id,
        amountCents: opts.amountCents,
        reason: msg,
        paymentMethodType: card.sourceType,
        description: opts.description,
        externalId: `attempt:${attemptId}`,
      });
      return { result: { ...base, outcome: "declined", error: msg } };
    }
    // No answer (timeout, network, 5xx): the card may or may not have been
    // charged. Leave the attempt blocking this period until it's checked.
    await prisma.billingAttempt
      .update({ where: { id: attemptId }, data: { status: "unknown", error: msg.slice(0, 500) } })
      .catch(() => {});
    console.error(`[billing] no answer from Fortis for attempt ${attemptId}: ${msg}`);
    return { result: { ...base, outcome: "unknown", error: msg } };
  }
}

async function recordPaidCharge(opts: {
  attemptPeriod: BillingResult;
  txn: { id: string; amount: number; type: string };
  clinicId: string | null;
  customerId: string;
  paymentMethodId: string;
  description: string;
}): Promise<string | undefined> {
  try {
    const charge = await prisma.charge.create({
      data: {
        clinicId: opts.clinicId,
        customerId: opts.customerId,
        paymentMethodId: opts.paymentMethodId,
        fortisTransactionId: opts.txn.id,
        amountCents: opts.txn.amount,
        status: "paid",
        paymentMethodType: opts.txn.type,
        description: opts.description,
      },
    });
    await prisma.billingAttempt.updateMany({
      where: {
        kind: opts.attemptPeriod.kind,
        targetId: opts.attemptPeriod.targetId,
        periodKey: opts.attemptPeriod.periodKey,
        attempt: opts.attemptPeriod.attempt,
      },
      data: { chargeId: charge.id },
    });
    return charge.id;
  } catch (e) {
    // The money moved; the attempt row (status paid, with the Fortis id) still
    // blocks a second charge. Make it loud so the Charge row gets added.
    console.error(`[billing] Fortis transaction ${opts.txn.id} was approved but its Charge row failed`, e);
    return undefined;
  }
}

async function billSubscription(
  sub: Subscription & { paymentMethod: CardRow | null },
  now: Date,
  dryRun: boolean,
): Promise<BillingResult> {
  const due = sub.nextPaymentOn!;
  // One try per period (no automatic retries), so this is always 1.
  const attempt = 1;
  const { result, chargedTxn } = await chargeDue({
    kind: "subscription",
    targetId: sub.id,
    periodKey: dayKey(due),
    attempt,
    amountCents: sub.amountCents,
    card: sub.paymentMethod,
    clinicId: sub.clinicId,
    customerId: sub.customerId,
    description: RENEWAL_DESCRIPTION,
    dryRun,
  });
  if (dryRun) return result;

  if (result.outcome === "paid" && chargedTxn) {
    result.chargeId = await recordPaidCharge({
      attemptPeriod: result,
      txn: chargedTxn,
      clinicId: sub.clinicId,
      customerId: sub.customerId,
      paymentMethodId: sub.paymentMethod!.id,
      description: RENEWAL_DESCRIPTION,
    });
    await prisma.subscription.update({
      where: { id: sub.id },
      data: { nextPaymentOn: nextDueAfter(due, sub.frequency, now), consecutiveFailures: 0 },
    });
  } else if (result.outcome === "declined") {
    const failedInARow = (sub.consecutiveFailures ?? 0) + 1;
    const giveUp = failedInARow >= MAX_FAILED_PERIODS;
    await prisma.subscription.update({
      where: { id: sub.id },
      data: giveUp
        ? { status: "cancelled", cancelledAt: now, cancelReason: "auto_failed", consecutiveFailures: failedInARow }
        : { consecutiveFailures: failedInARow, nextPaymentOn: nextDueAfter(due, sub.frequency, now) },
    });
    if (giveUp) result.outcome = "cancelled_after_declines";
  }
  if (result.outcome !== "skipped_already_tried") {
    await logAudit({
      actorId: null,
      actorRole: "SYSTEM",
      clinicId: sub.clinicId,
      action: `billing.subscription.${result.outcome}`,
      targetType: "Subscription",
      targetId: sub.id,
      metadata: {
        periodKey: result.periodKey,
        amountCents: sub.amountCents,
        failedInARow: result.outcome === "paid" ? 0 : (sub.consecutiveFailures ?? 0) + (result.outcome === "declined" || result.outcome === "cancelled_after_declines" ? 1 : 0),
        chargeId: result.chargeId ?? null,
        fortisTransactionId: result.fortisTransactionId ?? null,
      },
    });
  }
  return result;
}

async function billSchedule(
  sched: PaymentSchedule & { paymentMethod: CardRow | null },
  now: Date,
  dryRun: boolean,
): Promise<BillingResult[]> {
  const today = dayKey(now);
  const items = parseScheduleItems(sched.paymentsJson);
  const results: BillingResult[] = [];
  let changed = false;

  for (const item of items) {
    const isDue = item.status === "pending" && !!item.date && item.date <= today;
    if (!isDue) continue;
    const attempt = 1;
    const { result, chargedTxn } = await chargeDue({
      kind: "installment",
      targetId: sched.id,
      periodKey: item.id,
      attempt,
      amountCents: item.amount,
      card: sched.paymentMethod,
      clinicId: sched.clinicId,
      customerId: sched.customerId,
      description: INSTALLMENT_DESCRIPTION,
      dryRun,
    });
    results.push(result);
    if (dryRun) continue;
    if (result.outcome === "paid" && chargedTxn) {
      result.chargeId = await recordPaidCharge({
        attemptPeriod: result,
        txn: chargedTxn,
        clinicId: sched.clinicId,
        customerId: sched.customerId,
        paymentMethodId: sched.paymentMethod!.id,
        description: INSTALLMENT_DESCRIPTION,
      });
      Object.assign(item, { status: "paid", fortisTransactionId: chargedTxn.id });
      changed = true;
    } else if (result.outcome === "declined") {
      // Not retried: it goes to collections follow-up like a declined renewal.
      Object.assign(item, { status: "failed" });
      changed = true;
    }
    if (result.outcome !== "skipped_already_tried") {
      await logAudit({
        actorId: null,
        actorRole: "SYSTEM",
        clinicId: sched.clinicId,
        action: `billing.installment.${result.outcome}`,
        targetType: "PaymentSchedule",
        targetId: sched.id,
        metadata: { item: item.id, amountCents: item.amount, chargeId: result.chargeId ?? null },
      });
    }
  }

  if (changed) {
    const paid = items.filter((it) => it.status === "paid").reduce((s, it) => s + it.amount, 0);
    const open = items.some((it) => it.status === "pending");
    await prisma.paymentSchedule.update({
      where: { id: sched.id },
      data: {
        paymentsJson: JSON.stringify(items),
        paidAmountCents: Math.max(sched.paidAmountCents, paid),
        ...(open ? {} : { status: "completed" }),
      },
    });
  }
  return results;
}

const CARD_SELECT = { id: true, fortisAccountVaultId: true, isActive: true, sourceType: true } satisfies Prisma.PaymentMethodSelect;

/**
 * Attempts that never got an answer: ask Fortis for the transaction we sent
 * (by the attempt id). Found and approved → record it and settle the period,
 * exactly as if the answer had arrived. Anything else stays blocked for a
 * person to check: "not found" could also mean Fortis hasn't indexed it yet,
 * and freeing the period on a guess is how a patient gets charged twice.
 */
async function resolveStuckAttempts(now: Date): Promise<number> {
  const stuck = await prisma.billingAttempt.findMany({
    where: {
      OR: [{ status: "unknown" }, { status: "pending", createdAt: { lt: new Date(now.getTime() - STALE_PENDING_MS) } }],
    },
    take: 50,
  });
  let resolved = 0;
  for (const a of stuck) {
    const txn = await payments.findCharge(a.id).catch(() => null);
    if (!txn) continue;
    const marked = await prisma.billingAttempt.updateMany({
      where: { id: a.id, status: { in: ["unknown", "pending"] } },
      data: { status: "paid", fortisTransactionId: txn.id, error: null },
    });
    if (marked.count !== 1) continue;
    resolved += 1;
    const description = a.kind === "subscription" ? RENEWAL_DESCRIPTION : INSTALLMENT_DESCRIPTION;
    if (a.kind === "subscription") {
      const sub = await prisma.subscription.findUnique({ where: { id: a.targetId } });
      if (!sub || !sub.paymentMethodId) continue;
      const result = { kind: "subscription" as const, targetId: a.targetId, periodKey: a.periodKey, attempt: a.attempt, amountCents: a.amountCents, outcome: "paid" as const };
      await recordPaidCharge({ attemptPeriod: result, txn: { id: txn.id, amount: txn.amount, type: txn.paymentMethod }, clinicId: sub.clinicId, customerId: sub.customerId, paymentMethodId: sub.paymentMethodId, description });
      // Settle the period only if the subscription is still waiting on it.
      if (sub.nextPaymentOn && dayKey(sub.nextPaymentOn) === a.periodKey) {
        await prisma.subscription.update({
          where: { id: sub.id },
          data: { nextPaymentOn: nextDueAfter(sub.nextPaymentOn, sub.frequency, now), consecutiveFailures: 0 },
        });
      }
    } else {
      const sched = await prisma.paymentSchedule.findUnique({ where: { id: a.targetId } });
      if (!sched || !sched.paymentMethodId) continue;
      const result = { kind: "installment" as const, targetId: a.targetId, periodKey: a.periodKey, attempt: a.attempt, amountCents: a.amountCents, outcome: "paid" as const };
      await recordPaidCharge({ attemptPeriod: result, txn: { id: txn.id, amount: txn.amount, type: txn.paymentMethod }, clinicId: sched.clinicId, customerId: sched.customerId, paymentMethodId: sched.paymentMethodId, description });
      const items = parseScheduleItems(sched.paymentsJson);
      const item = items.find((it) => it.id === a.periodKey);
      if (item && item.status !== "paid") {
        Object.assign(item, { status: "paid", fortisTransactionId: txn.id });
        const paid = items.filter((it) => it.status === "paid").reduce((sum, it) => sum + it.amount, 0);
        await prisma.paymentSchedule.update({
          where: { id: sched.id },
          data: {
            paymentsJson: JSON.stringify(items),
            paidAmountCents: Math.max(sched.paidAmountCents, paid),
            ...(items.some((it) => it.status === "pending") ? {} : { status: "completed" }),
          },
        });
      }
    }
    await logAudit({
      actorId: null,
      actorRole: "SYSTEM",
      clinicId: null,
      action: "billing.attempt.resolved_paid",
      targetType: a.kind === "subscription" ? "Subscription" : "PaymentSchedule",
      targetId: a.targetId,
      metadata: { attemptId: a.id, periodKey: a.periodKey, fortisTransactionId: txn.id },
    });
  }
  return resolved;
}

/** Charge every Fortis subscription period and installment that's due. */
export async function runBilling(opts: { now?: Date; dryRun?: boolean; limit?: number } = {}): Promise<BillingSummary> {
  const now = opts.now ?? new Date();
  const dryRun = opts.dryRun ?? false;
  const limit = opts.limit ?? 500;
  const results: BillingResult[] = [];
  let stoppedForConfig: string | undefined;

  // Settle any earlier charge whose answer was lost, before reading what's due.
  const resolvedStuck = dryRun ? 0 : await resolveStuckAttempts(now);

  const subs = await prisma.subscription.findMany({
    where: {
      processor: "fortis",
      status: "active",
      nextPaymentOn: { lte: now },
    },
    include: { paymentMethod: { select: CARD_SELECT } },
    orderBy: { nextPaymentOn: "asc" },
    take: limit,
  });
  const schedules = await prisma.paymentSchedule.findMany({
    where: { processor: "fortis", status: "active" },
    include: { paymentMethod: { select: CARD_SELECT } },
    take: limit,
  });

  try {
    for (const sub of subs) {
      results.push(await billSubscription(sub, now, dryRun));
    }
    for (const sched of schedules) {
      results.push(...(await billSchedule(sched, now, dryRun)));
    }
  } catch (e) {
    if (!(e instanceof StopRun)) throw e;
    stoppedForConfig = e.message;
    console.error(`[billing] stopped: Fortis refused the request (${e.message})`);
  }

  const stuck = await prisma.billingAttempt.findMany({
    where: {
      OR: [{ status: "unknown" }, { status: "pending", createdAt: { lt: new Date(now.getTime() - STALE_PENDING_MS) } }],
    },
    orderBy: { createdAt: "asc" },
    take: 100,
  });

  const counts = {
    paid: 0,
    declined: 0,
    cancelled_after_declines: 0,
    unknown: 0,
    skipped_already_tried: 0,
    no_card: 0,
    error: 0,
  } as Record<BillingOutcome, number>;
  for (const r of results) counts[r.outcome] += 1;

  return {
    dryRun,
    now: now.toISOString(),
    due: results.length,
    results,
    counts,
    unknownAttempts: stuck.map((a) => ({
      id: a.id,
      kind: a.kind,
      targetId: a.targetId,
      periodKey: a.periodKey,
      ageMinutes: Math.round((now.getTime() - a.createdAt.getTime()) / 60000),
    })),
    resolvedStuck,
    stoppedForConfig,
  };
}
