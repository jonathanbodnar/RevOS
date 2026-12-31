/**
 * RevOS's own billing: subscriptions and installment plans, charged through
 * Fortis. Since Dec 2026 RevOS keeps these schedules (before, the payment
 * processor did) and the daily billing cron (`/api/cron/billing`) charges
 * whatever is due.
 *
 * The one rule: a period is never charged twice. Every try writes a
 * BillingAttempt row BEFORE Fortis is called, keyed on (kind, target, period,
 * attempt number). A second run, a crash and rerun, or two runs at once all
 * hit that key and skip. An answer we never got (timeout, 5xx) leaves the row
 * "unknown", which blocks the period until someone checks Fortis.
 *
 * Only rows with processor "fortis" are billed, here or anywhere. A row with
 * another processor is from before Dec 2026 and never moved: nobody bills it
 * (Admin → Fortis billing lists any that are still active).
 */
import type { PaymentMethod, PaymentSchedule, Prisma, Subscription } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import { isUniqueViolation } from "@/lib/charge-record";
import { recordFailedCharge } from "@/lib/failed-charge";
import { payments, PaymentError } from "@/lib/payments";

export type Frequency = "weekly" | "monthly" | "quarterly" | "yearly";

/**
 * Declined renewals: JB's retry ladder, the same as Aligned's (set Dec 11
 * 2026; the +30 try added Dec 15). A declined renewal is tried again this
 * many days after its ORIGINAL due date, for the same period: due day, +3,
 * +7, +14, +30. If the last try is declined too, the subscription is
 * cancelled (auto_failed). Each decline is a failed Charge row + alert
 * (collections). A paid try resets the count; where billing goes next is
 * nextAfterPaid (a late payment can move the billing day). Subscriptions people cancelled themselves are never
 * touched. Installments aren't retried (the old processor didn't either).
 */
export const RETRY_LADDER_DAYS = [3, 7, 14, 30] as const;
/** Declines in a row (due day + every retry) before the subscription is cancelled. */
export const MAX_FAILED_PERIODS = RETRY_LADDER_DAYS.length + 1;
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
export function nextDueAfter(due: Date, frequency: string, now: Date, anchor?: Date | null): Date {
  let n = 1;
  let next = addFrequency(due, frequency, n);
  while (next <= now && n < 520) {
    n += 1;
    next = addFrequency(due, frequency, n);
  }
  return keepMonthEnd(due, next, frequency, anchor);
}

const DAY_MS = 86_400_000;
/** Paid this close to the next regular date (or after it), a late payment moves the billing day. */
export const REANCHOR_WITHIN_DAYS = 7;

/**
 * Where billing goes after the period due on `due` is paid at `paidAt`, and
 * the new billing anchor when the billing day moved (null: it didn't).
 *
 * Paid on its due day: one period on, as always. Paid later (a retry, or a
 * first try that ran late), JB's rule for Aligned and Premier, Dec 15 2026:
 * if the next regular date has already passed or is under 7 days after the
 * payment, the billing day moves to the payment day and the next charge is
 * one period after the payment. So a late payment never pulls a second charge
 * right behind it, and no period goes unbilled: the payment covers the period
 * starting on its own date. Otherwise (a 3-day retry on a monthly plan) the
 * usual day stays.
 *   due Feb 1, paid Mar 3 → Apr 3 (then the 3rd)
 *   due Jan 1, paid Jan 31 → Feb 28 (a month after the payment, not Feb 1)
 *   due Feb 1, paid Feb 4 → Mar 1
 */
export function nextAfterPaid(due: Date, frequency: string, paidAt: Date, anchor?: Date | null): { next: Date; anchor: Date | null } {
  const paidDay = new Date(Date.UTC(paidAt.getUTCFullYear(), paidAt.getUTCMonth(), paidAt.getUTCDate()));
  if (paidDay.getTime() <= due.getTime()) return { next: nextDueAfter(due, frequency, paidAt, anchor), anchor: null };
  const regular = keepMonthEnd(due, addFrequency(due, frequency, 1), frequency, anchor);
  if (regular.getTime() - paidAt.getTime() < REANCHOR_WITHIN_DAYS * DAY_MS) {
    return { next: addFrequency(paidDay, frequency, 1), anchor: paidDay };
  }
  return { next: regular, anchor: null };
}

/** The anchor billing keeps the billing day from: a moved one, else the start date. */
export const billingAnchor = (sub: { billingAnchorOn?: Date | null; startOn?: Date | null }) => sub.billingAnchorOn ?? sub.startOn ?? null;

/** The subscription fields a paid period sets. */
function movedOn(after: { next: Date; anchor: Date | null }) {
  return { nextPaymentOn: after.next, consecutiveFailures: 0, ...(after.anchor ? { billingAnchorOn: after.anchor } : {}) };
}

const lastDay = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();

/**
 * A subscription that bills on the 29th–31st was clamped to a short month's
 * last day (Jan 31 → Feb 28). Going on from that clamped day, go back to the
 * original day where the month has it (Feb 28 → Mar 31), instead of drifting
 * to the 28th for good. Only when the due day was a clamped month end, so a
 * deliberate reschedule to another day sticks.
 */
function keepMonthEnd(due: Date, next: Date, frequency: string, anchor?: Date | null): Date {
  if (!anchor || frequency === "weekly") return next;
  const want = anchor.getUTCDate();
  if (due.getUTCDate() !== lastDay(due) || want <= due.getUTCDate()) return next;
  const out = new Date(next);
  out.setUTCDate(Math.min(want, lastDay(next)));
  return out;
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
  // Fresh ids every time: a replaced item's id may already have billing
  // attempts, and reusing it would block (or wrongly settle) the new one.
  const taken = new Set(after.map((it) => it.id));
  const stamp = Date.now().toString(36);
  return list.map((p, i) => {
    let id = `${stamp}-${i + 1}`;
    while (taken.has(id)) id = `${id}x`;
    taken.add(id);
    return { id, amount: Math.round(p.amount), date: p.date.slice(0, 10), status: "pending" as const };
  });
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
  /** Charged and approved. */
  | "paid"
  /** The card was declined: collections + alert; the schedule moved on. */
  | "declined"
  | "cancelled_after_declines"
  /** No answer from Fortis: the period is blocked until it's confirmed. */
  | "unknown"
  /** Fortis refused the request before processing: nothing charged, nothing moved. */
  | "rejected"
  /** An earlier attempt for this period was paid: settled now, nothing charged. */
  | "repaired"
  /** An attempt for this period is still pending / unconfirmed: skipped. */
  | "blocked"
  /** Declined; its next try (RETRY_LADDER_DAYS) isn't due yet. */
  | "retry_later"
  | "no_card"
  /** On hold: the card has a dispute with the bank (src/lib/disputes/billing-hold.ts). Nothing charged, nothing retried. */
  | "held";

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
  unknownAttempts: { id: string; kind: string; targetId: string; periodKey: string; amountCents: number; ageMinutes: number }[];
  /** Earlier unanswered charges found approved in Fortis and settled this run. */
  resolvedStuck: number;
  /** Set when Fortis refused our setup, throttled us, or refused several charges in a row: the run stopped. */
  stoppedForConfig?: string;
  /** The time budget ran out with more left to check: call again (the workflow loops). */
  more: boolean;
};

type CardRow = Pick<PaymentMethod, "id" | "fortisAccountVaultId" | "isActive" | "sourceType" | "blockedAt" | "blockedDisputeId">;
type Kind = "subscription" | "installment";

const CARD_SELECT = { id: true, fortisAccountVaultId: true, isActive: true, sourceType: true, blockedAt: true, blockedDisputeId: true } satisfies Prisma.PaymentMethodSelect;

/** Fortis refusing this many charges in a row (412 etc.) stops the run: it's us, not the cards. */
const MAX_REJECTIONS_IN_A_ROW = 3;

class StopRun extends Error {}

type Gate =
  | { state: "open"; nextAttempt: number }
  | { state: "wait" }
  | { state: "paid"; attempt: { id: string; fortisTransactionId: string | null; chargeId: string | null; amountCents: number; createdAt: Date } }
  | { state: "blocked" };

/**
 * May this period be charged? A paid attempt → it's paid (settle it); a
 * pending or unconfirmed one → blocked; only declined / rejected / resolved
 * "not charged" attempts (or none) → open, as the next attempt number.
 */
async function gatePeriod(kind: Kind, targetId: string, periodKey: string, now: Date): Promise<Gate> {
  const rows = await prisma.billingAttempt.findMany({
    where: { kind, targetId, periodKey },
    orderBy: { attempt: "desc" },
  });
  const paid = rows.find((r) => r.status === "paid");
  if (paid) return { state: "paid", attempt: paid };
  if (rows.some((r) => r.status === "pending" || r.status === "unknown")) return { state: "blocked" };
  const last = rows[0];
  if (kind === "subscription") {
    // Retry ladder: after n declines on this period, the next try is due
    // RETRY_LADDER_DAYS[n-1] days after the period's own due date.
    const declines = rows.filter((r) => r.status === "declined").length;
    if (declines > 0) {
      const offset = RETRY_LADDER_DAYS[Math.min(declines, RETRY_LADDER_DAYS.length) - 1];
      const retryOn = new Date(`${periodKey}T00:00:00Z`).getTime() + offset * 86_400_000;
      if (now.getTime() < retryOn) return { state: "wait" };
    }
  }
  return { state: "open", nextAttempt: (last?.attempt ?? 0) + 1 };
}

/** Is any attempt for this target still pending or unconfirmed? (Reschedule refuses then.) */
export async function hasUnsettledAttempt(kind: Kind, targetId: string): Promise<boolean> {
  return (await prisma.billingAttempt.count({ where: { kind, targetId, status: { in: ["pending", "unknown"] } } })) > 0;
}

async function claim(data: { kind: Kind; targetId: string; periodKey: string; attempt: number; amountCents: number }): Promise<string | null> {
  try {
    const row = await prisma.billingAttempt.create({ data: { ...data, status: "pending" } });
    return row.id;
  } catch (e) {
    if (isUniqueViolation(e)) return null;
    throw e;
  }
}

type Txn = { id: string; amount: number; type: string };

/**
 * Record an approved charge: the Charge row (once per Fortis transaction), the
 * attempt as paid, and (for a subscription still on that due date) the next
 * due date, all in one transaction. If that fails, the attempt is at least
 * marked paid with the Fortis id, so the next run repairs the rest instead of
 * charging again.
 */
async function settlePaid(opts: {
  kind: Kind;
  attemptId: string;
  txn: Txn;
  clinicId: string | null;
  customerId: string;
  paymentMethodId: string | null;
  description: string;
  subscription?: { id: string; due: Date; after: { next: Date; anchor: Date | null } };
}): Promise<string | undefined> {
  try {
    return await prisma.$transaction(async (tx) => {
      const existing = await tx.charge.findUnique({ where: { fortisTransactionId: opts.txn.id } });
      const charge =
        existing ??
        (await tx.charge.create({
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
        }));
      await tx.billingAttempt.update({
        where: { id: opts.attemptId },
        data: { status: "paid", fortisTransactionId: opts.txn.id, chargeId: charge.id, error: null },
      });
      if (opts.subscription) {
        // Only if nobody moved it meanwhile (a reschedule wins).
        await tx.subscription.updateMany({
          where: { id: opts.subscription.id, nextPaymentOn: opts.subscription.due },
          data: movedOn(opts.subscription.after),
        });
      }
      return charge.id;
    });
  } catch (e) {
    console.error(`[billing] Fortis transaction ${opts.txn.id} was approved but saving it failed; the next run repairs it`, e);
    await prisma.billingAttempt
      .update({ where: { id: opts.attemptId }, data: { status: "paid", fortisTransactionId: opts.txn.id } })
      .catch((err) => console.error(`[billing] couldn't even mark attempt ${opts.attemptId} paid`, err));
    return undefined;
  }
}

/**
 * Charge one claimed period. Returns the outcome; throws StopRun when Fortis
 * refuses our setup (the period is freed first).
 */
async function chargeClaimed(opts: {
  kind: Kind;
  attemptId: string;
  amountCents: number;
  card: CardRow & { fortisAccountVaultId: string };
  clinicId: string | null;
  customerId: string;
  description: string;
  /** This payment's place in its series (Fortis needs it with the recurring flags). */
  series: { number: number; total?: number };
}): Promise<{ outcome: "paid"; txn: Txn } | { outcome: "declined" | "rejected" | "unknown"; error: string }> {
  try {
    const res = await payments.charge({
      accountVaultId: opts.card.fortisAccountVaultId,
      amount: opts.amountCents,
      description: opts.description,
      kind: opts.kind === "subscription" ? "renewal" : "installment",
      reference: opts.attemptId,
      series: opts.series,
    });
    return { outcome: "paid", txn: { id: res.data.id, amount: res.data.amount, type: res.data.paymentMethod } };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const kind = e instanceof PaymentError ? e.kind : "unknown";
    if (kind === "config") {
      await prisma.billingAttempt.delete({ where: { id: opts.attemptId } }).catch(() => {});
      throw new StopRun(msg);
    }
    if (kind === "declined") {
      await prisma.billingAttempt.update({
        where: { id: opts.attemptId },
        data: { status: "declined", error: msg.slice(0, 500), fortisTransactionId: (e as PaymentError).transactionId ?? null },
      });
      await recordFailedCharge({
        clinicId: opts.clinicId,
        customerId: opts.customerId,
        paymentMethodId: opts.card.id,
        amountCents: opts.amountCents,
        reason: msg,
        paymentMethodType: opts.card.sourceType,
        description: opts.description,
        externalId: `attempt:${opts.attemptId}`,
      });
      return { outcome: "declined", error: msg };
    }
    if (kind === "rejected") {
      // Nothing was processed; not the patient's decline. Next run tries again.
      await prisma.billingAttempt.update({ where: { id: opts.attemptId }, data: { status: "rejected", error: msg.slice(0, 500) } });
      console.error(`[billing] Fortis refused attempt ${opts.attemptId}: ${msg}`);
      return { outcome: "rejected", error: msg };
    }
    await prisma.billingAttempt
      .update({ where: { id: opts.attemptId }, data: { status: "unknown", error: msg.slice(0, 500) } })
      .catch(() => {});
    console.error(`[billing] no answer from Fortis for attempt ${opts.attemptId}: ${msg}`);
    return { outcome: "unknown", error: msg };
  }
}

function usableCard(card: CardRow | null): (CardRow & { fortisAccountVaultId: string }) | null {
  return card && card.isActive && card.fortisAccountVaultId ? (card as CardRow & { fortisAccountVaultId: string }) : null;
}

/**
 * A plan on hold, or one whose card is blocked (a dispute): never charged.
 * A plan found on a blocked card is put on hold here, so it shows on the
 * patient's page and waits for someone to resume it on another card.
 */
async function heldPlan(kind: Kind, plan: { id: string; clinicId: string | null; heldAt?: Date | null; paymentMethod: CardRow | null }, now: Date, dryRun: boolean): Promise<boolean> {
  if (plan.heldAt) return true;
  const card = plan.paymentMethod;
  if (!card?.blockedAt) return false;
  if (dryRun) return true;
  const data = { heldAt: now, heldReason: "card_disputed", heldDisputeId: card.blockedDisputeId };
  const where = { id: plan.id, heldAt: null };
  const r = kind === "subscription" ? await prisma.subscription.updateMany({ where, data }) : await prisma.paymentSchedule.updateMany({ where, data });
  if (r.count) {
    await logAudit({
      actorId: null,
      actorRole: "SYSTEM",
      clinicId: plan.clinicId,
      action: "dispute.billing_held",
      targetType: kind === "subscription" ? "Subscription" : "PaymentSchedule",
      targetId: plan.id,
      metadata: { by: "billing", disputeId: card.blockedDisputeId, cardIds: [card.id] },
    });
  }
  return true;
}

async function noCard(opts: { kind: Kind; targetId: string; periodKey: string; amountCents: number; card: CardRow | null; clinicId: string | null; customerId: string; description: string }) {
  // Shows as a failed payment (and alerts once per period) so someone adds a card.
  await recordFailedCharge({
    clinicId: opts.clinicId,
    customerId: opts.customerId,
    paymentMethodId: opts.card?.id ?? null,
    amountCents: opts.amountCents,
    reason: opts.card && opts.card.isActive ? "The card isn't set up in Fortis yet." : "No active card on file.",
    description: opts.description,
    externalId: `nocard:${opts.kind}:${opts.targetId}:${opts.periodKey}`,
  });
}

async function billSubscription(id: string, now: Date, dryRun: boolean): Promise<BillingResult | null> {
  // Read it fresh: a cancel, card swap or reschedule since the run started wins.
  const sub = await prisma.subscription.findUnique({ where: { id }, include: { paymentMethod: { select: CARD_SELECT } } });
  if (!sub || sub.processor !== "fortis" || sub.status !== "active" || !sub.nextPaymentOn || sub.nextPaymentOn > now) return null;
  const due = sub.nextPaymentOn;
  const periodKey = dayKey(due);
  const base = { kind: "subscription" as const, targetId: sub.id, periodKey, attempt: 0, amountCents: sub.amountCents };
  const after = nextAfterPaid(due, sub.frequency, now, billingAnchor(sub));

  const gate = await gatePeriod("subscription", sub.id, periodKey, now);
  if (gate.state === "blocked") return { ...base, outcome: "blocked" };
  if (gate.state === "wait") return { ...base, outcome: "retry_later" };
  if (gate.state === "paid") {
    if (!dryRun) {
      // Moved on from when that try was made, not from now.
      const after = nextAfterPaid(due, sub.frequency, gate.attempt.createdAt, billingAnchor(sub));
      const txnId = gate.attempt.fortisTransactionId;
      if (txnId) {
        await settlePaid({
          kind: "subscription",
          attemptId: gate.attempt.id,
          txn: { id: txnId, amount: gate.attempt.amountCents, type: "cc" },
          clinicId: sub.clinicId,
          customerId: sub.customerId,
          paymentMethodId: sub.paymentMethodId,
          description: RENEWAL_DESCRIPTION,
          subscription: { id: sub.id, due, after },
        });
      } else {
        await prisma.subscription.updateMany({ where: { id: sub.id, nextPaymentOn: due }, data: movedOn(after) });
      }
    }
    return { ...base, outcome: "repaired", fortisTransactionId: gate.attempt.fortisTransactionId ?? undefined };
  }

  // A dispute on the card: on hold, nothing charged or retried, no failed payment.
  if (await heldPlan("subscription", sub, now, dryRun)) return { ...base, outcome: "held" };
  const card = usableCard(sub.paymentMethod);
  if (!card) {
    if (!dryRun) await noCard({ ...base, card: sub.paymentMethod, clinicId: sub.clinicId, customerId: sub.customerId, description: RENEWAL_DESCRIPTION });
    return { ...base, outcome: "no_card" };
  }
  if (dryRun) return { ...base, attempt: gate.nextAttempt, outcome: "paid" };

  const attemptId = await claim({ ...base, attempt: gate.nextAttempt });
  if (!attemptId) return { ...base, outcome: "blocked" };
  const result: BillingResult = { ...base, attempt: gate.nextAttempt, outcome: "blocked" };

  // Renewal number: the first payment was #1; each paid renewal RevOS billed adds one.
  const paidBefore = await prisma.billingAttempt.count({ where: { kind: "subscription", targetId: sub.id, status: "paid" } });
  const r = await chargeClaimed({ kind: "subscription", attemptId, amountCents: sub.amountCents, card, clinicId: sub.clinicId, customerId: sub.customerId, description: RENEWAL_DESCRIPTION, series: { number: paidBefore + 2 } });
  if (r.outcome === "paid") {
    result.outcome = "paid";
    result.fortisTransactionId = r.txn.id;
    result.chargeId = await settlePaid({
      kind: "subscription",
      attemptId,
      txn: r.txn,
      clinicId: sub.clinicId,
      customerId: sub.customerId,
      paymentMethodId: card.id,
      description: RENEWAL_DESCRIPTION,
      subscription: { id: sub.id, due, after },
    });
  } else {
    result.outcome = r.outcome;
    result.error = r.error;
    if (r.outcome === "declined") {
      // Same period (the due date stays), tried again per RETRY_LADDER_DAYS,
      // until the MAX_FAILED_PERIODS-th decline in a row cancels it.
      const failedInARow = (sub.consecutiveFailures ?? 0) + 1;
      const giveUp = failedInARow >= MAX_FAILED_PERIODS;
      await prisma.subscription.updateMany({
        where: { id: sub.id, nextPaymentOn: due },
        data: giveUp
          ? { status: "cancelled", cancelledAt: now, cancelReason: "auto_failed", consecutiveFailures: failedInARow }
          : { consecutiveFailures: failedInARow },
      });
      if (giveUp) result.outcome = "cancelled_after_declines";
    }
  }
  await logAudit({
    actorId: null,
    actorRole: "SYSTEM",
    clinicId: sub.clinicId,
    action: `billing.subscription.${result.outcome}`,
    targetType: "Subscription",
    targetId: sub.id,
    metadata: {
      periodKey,
      attempt: result.attempt,
      amountCents: sub.amountCents,
      chargeId: result.chargeId ?? null,
      fortisTransactionId: result.fortisTransactionId ?? null,
      failedInARow:
        result.outcome === "declined" || result.outcome === "cancelled_after_declines"
          ? (sub.consecutiveFailures ?? 0) + 1
          : result.outcome === "paid"
          ? 0
          : sub.consecutiveFailures ?? 0,
    },
  });
  return result;
}

/**
 * Change one plan item, on the plan's current state (read fresh, written only
 * if nothing changed it meanwhile; else re-read and apply again), so a
 * reschedule or another run is never overwritten by a stale copy.
 */
async function updateScheduleItem(scheduleId: string, itemId: string, patch: Partial<ScheduleItem>): Promise<void> {
  for (let tries = 0; tries < 5; tries++) {
    const fresh = await prisma.paymentSchedule.findUnique({ where: { id: scheduleId } });
    if (!fresh) return;
    const items = parseScheduleItems(fresh.paymentsJson);
    const item = items.find((it) => it.id === itemId);
    if (!item) return; // replaced by a reschedule: its attempt row keeps the record
    Object.assign(item, patch);
    const paid = items.filter((it) => it.status === "paid").reduce((sum, it) => sum + it.amount, 0);
    const open = items.some((it) => it.status === "pending");
    const written = await prisma.paymentSchedule.updateMany({
      where: { id: scheduleId, updatedAt: fresh.updatedAt },
      data: {
        paymentsJson: JSON.stringify(items),
        paidAmountCents: Math.max(fresh.paidAmountCents, paid),
        ...(open || fresh.status !== "active" ? {} : { status: "completed" }),
      },
    });
    if (written.count === 1) return;
  }
  console.error(`[billing] couldn't update item ${itemId} of plan ${scheduleId} after 5 tries`);
}

async function billSchedule(id: string, now: Date, dryRun: boolean): Promise<BillingResult[]> {
  const sched = await prisma.paymentSchedule.findUnique({ where: { id }, include: { paymentMethod: { select: CARD_SELECT } } });
  if (!sched || sched.processor !== "fortis" || sched.status !== "active") return [];
  const today = dayKey(now);
  const results: BillingResult[] = [];

  const planItems = parseScheduleItems(sched.paymentsJson);
  for (const [index, item] of planItems.entries()) {
    if (item.status !== "pending" || !item.date || item.date > today) continue;
    const base = { kind: "installment" as const, targetId: sched.id, periodKey: item.id, attempt: 0, amountCents: item.amount };
    const gate = await gatePeriod("installment", sched.id, item.id, now);
    if (gate.state === "blocked" || gate.state === "wait") {
      results.push({ ...base, outcome: "blocked" });
      continue;
    }
    if (gate.state === "paid") {
      if (!dryRun) {
        if (gate.attempt.fortisTransactionId && !gate.attempt.chargeId) {
          await settlePaid({
            kind: "installment",
            attemptId: gate.attempt.id,
            txn: { id: gate.attempt.fortisTransactionId, amount: gate.attempt.amountCents, type: "cc" },
            clinicId: sched.clinicId,
            customerId: sched.customerId,
            paymentMethodId: sched.paymentMethodId,
            description: INSTALLMENT_DESCRIPTION,
          });
        }
        await updateScheduleItem(sched.id, item.id, { status: "paid", fortisTransactionId: gate.attempt.fortisTransactionId });
      }
      results.push({ ...base, outcome: "repaired" });
      continue;
    }
    if (await heldPlan("installment", sched, now, dryRun)) {
      results.push({ ...base, outcome: "held" });
      continue;
    }
    const card = usableCard(sched.paymentMethod);
    if (!card) {
      if (!dryRun) await noCard({ ...base, card: sched.paymentMethod, clinicId: sched.clinicId, customerId: sched.customerId, description: INSTALLMENT_DESCRIPTION });
      results.push({ ...base, outcome: "no_card" });
      continue;
    }
    if (dryRun) {
      results.push({ ...base, attempt: gate.nextAttempt, outcome: "paid" });
      continue;
    }
    const attemptId = await claim({ ...base, attempt: gate.nextAttempt });
    if (!attemptId) {
      results.push({ ...base, outcome: "blocked" });
      continue;
    }
    const result: BillingResult = { ...base, attempt: gate.nextAttempt, outcome: "blocked" };
    const r = await chargeClaimed({ kind: "installment", attemptId, amountCents: item.amount, card, clinicId: sched.clinicId, customerId: sched.customerId, description: INSTALLMENT_DESCRIPTION, series: { number: index + 1, total: planItems.length } });
    if (r.outcome === "paid") {
      result.outcome = "paid";
      result.fortisTransactionId = r.txn.id;
      result.chargeId = await settlePaid({
        kind: "installment",
        attemptId,
        txn: r.txn,
        clinicId: sched.clinicId,
        customerId: sched.customerId,
        paymentMethodId: card.id,
        description: INSTALLMENT_DESCRIPTION,
      });
      await updateScheduleItem(sched.id, item.id, { status: "paid", fortisTransactionId: r.txn.id });
    } else {
      result.outcome = r.outcome;
      result.error = r.error;
      // Not retried: a decline goes to collections like a declined renewal.
      if (r.outcome === "declined") await updateScheduleItem(sched.id, item.id, { status: "failed" });
    }
    results.push(result);
    await logAudit({
      actorId: null,
      actorRole: "SYSTEM",
      clinicId: sched.clinicId,
      action: `billing.installment.${result.outcome}`,
      targetType: "PaymentSchedule",
      targetId: sched.id,
      metadata: { item: item.id, attempt: result.attempt, amountCents: item.amount, chargeId: result.chargeId ?? null },
    });
  }
  return results;
}

/**
 * Attempts that never got an answer: ask Fortis for the transaction we sent
 * (by the attempt id). Found and approved → record it and settle the period,
 * exactly as if the answer had arrived. Anything else stays blocked for a
 * person (Admin → Fortis billing): "not found" could also mean Fortis hasn't
 * indexed it yet, and freeing the period on a guess is how a patient gets
 * charged twice.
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
    if (await settleFoundAttempt(a, { id: txn.id, amount: txn.amount, type: txn.paymentMethod }, now)) resolved += 1;
  }
  return resolved;
}

/** An attempt confirmed paid in Fortis (found by lookup, or a person entered the id): record and settle it. */
export async function settleFoundAttempt(
  a: { id: string; kind: string; targetId: string; periodKey: string; amountCents: number; createdAt?: Date },
  txn: Txn,
  now: Date = new Date(),
): Promise<boolean> {
  if (a.kind === "subscription") {
    const sub = await prisma.subscription.findUnique({ where: { id: a.targetId } });
    if (!sub) return false;
    const due = sub.nextPaymentOn;
    const stillDue = !!due && dayKey(due) === a.periodKey;
    await settlePaid({
      kind: "subscription",
      attemptId: a.id,
      txn,
      clinicId: sub.clinicId,
      customerId: sub.customerId,
      paymentMethodId: sub.paymentMethodId,
      description: RENEWAL_DESCRIPTION,
      ...(stillDue && due ? { subscription: { id: sub.id, due, after: nextAfterPaid(due, sub.frequency, a.createdAt ?? now, billingAnchor(sub)) } } : {}),
    });
  } else {
    const sched = await prisma.paymentSchedule.findUnique({ where: { id: a.targetId } });
    if (!sched) return false;
    await settlePaid({
      kind: "installment",
      attemptId: a.id,
      txn,
      clinicId: sched.clinicId,
      customerId: sched.customerId,
      paymentMethodId: sched.paymentMethodId,
      description: INSTALLMENT_DESCRIPTION,
    });
    await updateScheduleItem(sched.id, a.periodKey, { status: "paid", fortisTransactionId: txn.id });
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
  return true;
}

/**
 * One call's time budget. revosportal.com sits behind Cloudflare, which cuts
 * a request off at 100 seconds (524), so each call stops starting new charges
 * after this and says `more`; the workflow calls again. Anything already
 * charged is settled, and the next call skips it (the attempt rows).
 */
const DEFAULT_TIME_BUDGET_MS = 60_000;

/** Charge every Fortis subscription period and installment that's due. */
export async function runBilling(opts: { now?: Date; dryRun?: boolean; limit?: number; timeBudgetMs?: number } = {}): Promise<BillingSummary> {
  const startedAt = Date.now();
  const budget = opts.timeBudgetMs ?? DEFAULT_TIME_BUDGET_MS;
  const outOfTime = () => Date.now() - startedAt > budget;
  let more = false;
  const now = opts.now ?? new Date();
  const dryRun = opts.dryRun ?? false;
  const limit = opts.limit ?? 500;
  const results: BillingResult[] = [];
  let stoppedForConfig: string | undefined;

  // Settle any earlier charge whose answer was lost, before reading what's due.
  const resolvedStuck = dryRun ? 0 : await resolveStuckAttempts(now);

  const subs = await prisma.subscription.findMany({
    where: { processor: "fortis", status: "active", nextPaymentOn: { lte: now } },
    select: { id: true },
    orderBy: { nextPaymentOn: "asc" },
    take: limit,
  });
  const schedules = await prisma.paymentSchedule.findMany({
    where: { processor: "fortis", status: "active" },
    select: { id: true },
    take: limit,
  });

  let rejectedInARow = 0;
  const track = (r: BillingResult) => {
    results.push(r);
    rejectedInARow = r.outcome === "rejected" ? rejectedInARow + 1 : r.outcome === "paid" || r.outcome === "declined" ? 0 : rejectedInARow;
    if (rejectedInARow >= MAX_REJECTIONS_IN_A_ROW) {
      throw new StopRun(`Fortis refused ${rejectedInARow} charges in a row (last: ${r.error ?? "?"})`);
    }
  };
  try {
    for (const { id } of subs) {
      if (outOfTime()) { more = true; break; }
      const r = await billSubscription(id, now, dryRun);
      if (r) track(r);
    }
    for (const { id } of schedules) {
      if (more || outOfTime()) { more = true; break; }
      for (const r of await billSchedule(id, now, dryRun)) track(r);
    }
  } catch (e) {
    if (!(e instanceof StopRun)) throw e;
    stoppedForConfig = e.message;
    console.error(`[billing] stopped: ${e.message}`);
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
    rejected: 0,
    repaired: 0,
    blocked: 0,
    retry_later: 0,
    no_card: 0,
    held: 0,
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
      amountCents: a.amountCents,
      ageMinutes: Math.round((now.getTime() - a.createdAt.getTime()) / 60000),
    })),
    resolvedStuck,
    stoppedForConfig,
    more: more && !stoppedForConfig,
  };
}
