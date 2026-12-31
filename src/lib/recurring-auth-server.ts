/**
 * The recurring-billing authorization on the server (the wording and the
 * master link's plan are in ./recurring-auth, shared with the pages).
 *
 *  - `linkLaterCharges`: what a pay link (not the master link) leaves to
 *    charge later. The pay page builds its box from it and the route saves
 *    exactly these, so the two can't drift apart.
 *  - `cardUpdateCharges`: the plan a card from the save-card link will pay.
 *  - `checkRecurringAuth`: the page's claim against the wording rebuilt here.
 *  - `recordRecurringAuthorization`: the evidence row, `pay.recurring_authorization`
 *    on the patient (AuditLog), word for word, with when, where from and
 *    which plans. Written only once the card was accepted and the plan saved.
 *  - `billingAuthorizations`: a patient's records, newest first (the patient
 *    page; Admin → Disputes can show them too).
 */
import { prisma } from "./prisma";
import { logAudit } from "./audit";
import { calcFee } from "./fees";
import { addFrequency, dayKey, parseDay, parseScheduleItems } from "./billing";
import { createRateLimiter } from "./rate-limit";
import { plansForNewCard } from "./flows/billing-texts";
import {
  RECURRING_AUTH_VERSION,
  planKind,
  recurringAuthDigest,
  type LaterCharges,
  type LaterPayment,
  type LaterSubscription,
  type RecurringAuthClaim,
  type RecurringAuthContext,
  type RecurringPlanKind,
} from "./recurring-auth";

type Frequency = "weekly" | "monthly" | "quarterly" | "yearly";

/** The parts of a pay link's metadata that say what it charges later. */
export type LaterLinkMeta = {
  frequency?: string;
  subscriptionAmountCents?: number;
  startAfterDays?: number;
  startsToday?: boolean;
  trial?: boolean;
  startOn?: string;
  installments?: boolean;
  scheduleType?: "frequency" | "dates";
  count?: number;
  perPaymentCents?: number[] | number;
  remainingCount?: number;
  scheduledDates?: string[];
  daysDelays?: number[];
  firstIsToday?: boolean;
  subAmountCents?: number;
  subFrequency?: string;
  subFirstChargeDate?: string | null;
  subStartAfterDays?: number;
  firstChargeOn?: string;
};

const addDaysDay = (day: string, days: number) => {
  const d = parseDay(day);
  d.setUTCDate(d.getUTCDate() + days);
  return dayKey(d);
};

/**
 * Links made before the relative-start change stored an absolute `startOn`:
 * for those, the days from today to it (never negative).
 */
export function resolveStartAfterDays(meta: { startAfterDays?: number; startsToday?: boolean; startOn?: string }, today: string): number {
  if (typeof meta.startAfterDays === "number") return Math.max(0, meta.startAfterDays);
  if (meta.startsToday) return 0;
  if (meta.startOn) {
    const days = Math.round((parseDay(meta.startOn).getTime() - parseDay(today).getTime()) / 86_400_000);
    return Math.max(0, days);
  }
  return 0;
}

/**
 * A subscription link with a later first charge: that day ("YYYY-MM-DD"),
 * when it's after today. Nothing is charged at checkout then.
 */
export function laterFirstChargeDay(mode: string, meta: LaterLinkMeta, today: string): string | null {
  return mode === "subscription" && meta.firstChargeOn && meta.firstChargeOn > today ? meta.firstChargeOn : null;
}

/** A link whose settings hold a date that doesn't work: nothing can be saved for it. */
export class LinkScheduleError extends Error {
  constructor() {
    super("This payment link's schedule has a date that doesn't work. Please ask the clinic for a new link.");
  }
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const realDay = (day: string) => DAY_RE.test(day) && !Number.isNaN(parseDay(day).getTime()) && dayKey(parseDay(day)) === day;
/** Every date a real "YYYY-MM-DD" and every amount a positive whole number of cents, or LinkScheduleError. */
function checked(t: LaterCharges): LaterCharges {
  const ok =
    t.payments.every((p) => realDay(p.date) && Number.isInteger(p.amountCents) && p.amountCents > 0) &&
    t.subscriptions.every((s) => (s.firstChargeOn === null || realDay(s.firstChargeOn)) && Number.isInteger(s.amountCents) && s.amountCents > 0);
  if (!ok) throw new LinkScheduleError();
  return t;
}

/**
 * What a pay link of `mode` leaves to charge later, as of `now` (its UTC day
 * is "today"): the payment plan's later installments and any subscription.
 * The master link is `masterLaterCharges`. One-time links have none. A link
 * whose settings hold a date that doesn't work throws LinkScheduleError (the
 * page shows no box; the route refuses the checkout).
 */
export function linkLaterCharges(mode: string, meta: LaterLinkMeta, amountCents: number, now: Date = new Date()): LaterCharges {
  try {
    return checked(laterChargesOf(mode, meta, amountCents, now));
  } catch (e) {
    if (e instanceof LinkScheduleError) throw e;
    // A bad date in the settings (Invalid Date has no toISOString).
    throw new LinkScheduleError();
  }
}

function laterChargesOf(mode: string, meta: LaterLinkMeta, amountCents: number, now: Date): LaterCharges {
  const today = dayKey(now);
  const payments: LaterPayment[] = [];
  const subscriptions: LaterSubscription[] = [];

  if (mode === "installments" && meta.installments) {
    const per = Array.isArray(meta.perPaymentCents) ? meta.perPaymentCents : Array(meta.count ?? 1).fill(meta.perPaymentCents ?? 0);
    if ((meta.scheduleType ?? "frequency") === "dates") {
      if (meta.daysDelays) {
        // Each delay counts from the payment before, starting today.
        const dates: string[] = [now.toISOString().slice(0, 10)];
        let current = new Date(now);
        for (const delay of meta.daysDelays) {
          const next = new Date(current);
          next.setDate(next.getDate() + delay);
          dates.push(next.toISOString().slice(0, 10));
          current = next;
        }
        dates.slice(1).forEach((date, i) => payments.push({ amountCents: calcFee(per[1 + i] ?? per[0]).totalCents, date }));
      } else {
        const startIdx = meta.firstIsToday ? 1 : 0;
        // Stored dates may carry a time; the plan keeps the day (newScheduleItems).
        (meta.scheduledDates ?? []).slice(startIdx).forEach((date, i) =>
          payments.push({ amountCents: calcFee(per[startIdx + i] ?? per[0]).totalCents, date: String(date).slice(0, 10) }),
        );
      }
    } else {
      const frequency = (meta.frequency as Frequency) || "monthly";
      let next = addFrequency(parseDay(today), frequency);
      for (let i = 0; i < (meta.remainingCount ?? 0); i++) {
        payments.push({ amountCents: calcFee(per[i + 1] ?? per[0]).totalCents, date: dayKey(next) });
        next = addFrequency(next, frequency);
      }
    }
    // A subscription alongside the plan: N days out, or the chosen date, or
    // (no date) one cycle from today.
    if (meta.subAmountCents && meta.subFrequency && meta.subAmountCents >= 50) {
      let first: string;
      if (meta.subStartAfterDays !== undefined && Number(meta.subStartAfterDays) > 0) first = addDaysDay(today, Number(meta.subStartAfterDays));
      else if (meta.subStartAfterDays === undefined && meta.subFirstChargeDate) first = dayKey(parseDay(meta.subFirstChargeDate));
      else first = dayKey(addFrequency(parseDay(today), meta.subFrequency));
      subscriptions.push({ amountCents: calcFee(meta.subAmountCents).totalCents, frequency: meta.subFrequency, firstChargeOn: first });
    }
    return { payments, subscriptions };
  }

  if (mode === "subscription" || mode === "combined") {
    const frequency = (meta.frequency as Frequency) || "monthly";
    const subAmountCents =
      mode === "combined" ? meta.subscriptionAmountCents ?? 0 : meta.trial ? meta.subscriptionAmountCents ?? amountCents : amountCents;
    // The day-of charge (or the trial) covers the first cycle, so RevOS first
    // charges one cycle from today unless the link starts later.
    const later = laterFirstChargeDay(mode, meta, today);
    let first: string;
    if (later) first = dayKey(parseDay(later));
    else if (mode === "combined" && resolveStartAfterDays(meta, today) > 0) first = addDaysDay(today, resolveStartAfterDays(meta, today));
    else first = dayKey(addFrequency(parseDay(today), frequency));
    if (subAmountCents >= 50) subscriptions.push({ amountCents: calcFee(subAmountCents).totalCents, frequency, firstChargeOn: first });
  }
  return { payments, subscriptions };
}

/**
 * What a card saved from the save-card link will pay: the plans it takes
 * over (plansForNewCard, the same rule that moves them), the subscriptions
 * from their next date and the payments still due on the plans. Nothing
 * moves (every plan's card is fine): no box.
 */
export async function cardUpdateCharges(
  customerId: string,
  linkScheduleIds: string[] = [],
): Promise<{ terms: LaterCharges; subscriptionIds: string[]; scheduleIds: string[] }> {
  const { subs, plans } = await plansForNewCard(customerId, linkScheduleIds);
  const payments: LaterPayment[] = [];
  const scheduleIds: string[] = [];
  for (const p of plans) {
    const due = parseScheduleItems(p.paymentsJson).filter((it) => it.status === "pending" && it.amount > 0);
    if (!due.length) continue;
    scheduleIds.push(p.id);
    for (const it of due) payments.push({ amountCents: it.amount, date: it.date });
  }
  return {
    terms: {
      payments,
      subscriptions: subs.map((s) => ({ amountCents: s.amountCents, frequency: s.frequency, firstChargeOn: s.nextPaymentOn ? dayKey(s.nextPaymentOn) : null })),
    },
    subscriptionIds: subs.map((s) => s.id),
    scheduleIds,
  };
}

const CLAIM_RE = /^[0-9a-f]{64}$/;

/**
 * The page's claim against the wording rebuilt from the plan: the same
 * version and the SHA-256 of the same text, or why not.
 */
export async function checkRecurringAuth(
  claim: Partial<RecurringAuthClaim> | null | undefined,
  text: string,
): Promise<{ ok: true; digest: string } | { ok: false; reason: "missing" | "version" | "mismatch" }> {
  if (!claim || typeof claim.digest !== "string" || typeof claim.version !== "string") return { ok: false, reason: "missing" };
  if (claim.version !== RECURRING_AUTH_VERSION) return { ok: false, reason: "version" };
  const digest = await recurringAuthDigest(text);
  if (!CLAIM_RE.test(claim.digest) || claim.digest !== digest) return { ok: false, reason: "mismatch" };
  return { ok: true, digest };
}

/**
 * What the page tells the payer when the server refuses the box. "missing"
 * is what a page opened before the box existed gets (it has no box to tick).
 */
export const RECURRING_AUTH_REFUSED: Record<"missing" | "version" | "mismatch", string> = {
  missing: "Please reload this page, tick the box agreeing to the later payments, then submit your card again.",
  version: "The payment terms were updated. Review them above, tick the box and submit again.",
  mismatch: "The payment terms changed since this page opened. Review them above, tick the box and submit again.",
};

/**
 * The refusal's answer: the message, and the wording the server checks now,
 * so the page swaps its box to it and the payer ticks it again (the day
 * rolled over at UTC midnight, or a payment settled since the page opened).
 * Nothing was locked, saved or charged, so the same card can be submitted again.
 */
export async function recurringAuthRefusal(reason: "missing" | "version" | "mismatch", text: string, terms: LaterCharges) {
  return {
    error: RECURRING_AUTH_REFUSED[reason],
    code: "recurring_auth" as const,
    reason,
    recurringAuth: { text, version: RECURRING_AUTH_VERSION, digest: await recurringAuthDigest(text), plan: planKind(terms) as RecurringPlanKind },
  };
}

/** At most this many refusal rows per address and link every 10 minutes (the route is public). */
const refusedLog = createRateLimiter(10, 10 * 60_000);

/** A pay link whose settings hold a bad date, for the record (the checkout was refused before anything happened). */
export async function logBadLinkSchedule(input: { checkoutSessionId: string; clinicId: string | null; mode: string; ip: string }) {
  if (refusedLog.hit(`${input.ip}:${input.checkoutSessionId}`) > refusedLog.limit) return;
  await logAudit({
    actorRole: "PUBLIC",
    clinicId: input.clinicId,
    action: "payment_link.bad_schedule",
    targetType: "CheckoutSession",
    targetId: input.checkoutSessionId,
    metadata: { mode: input.mode },
  });
}

/** The refusal, for the record (no payer details): nothing was saved or charged. */
export async function logRecurringAuthRefused(input: {
  page: "pay" | "save_card";
  checkoutSessionId: string;
  clinicId: string | null;
  mode: string;
  reason: "missing" | "version" | "mismatch";
  versionSent: unknown;
  terms: LaterCharges;
  ip: string;
}) {
  if (refusedLog.hit(`${input.ip}:${input.checkoutSessionId}`) > refusedLog.limit) return;
  await logAudit({
    actorRole: "PUBLIC",
    clinicId: input.clinicId,
    action: "pay.recurring_authorization.refused",
    targetType: "CheckoutSession",
    targetId: input.checkoutSessionId,
    metadata: {
      page: input.page,
      mode: input.mode,
      reason: input.reason,
      versionSent: typeof input.versionSent === "string" ? input.versionSent.slice(0, 20) : null,
      version: RECURRING_AUTH_VERSION,
      plan: planKind(input.terms),
    },
  });
}

export type BillingAuthorization = {
  id: string;
  at: Date;
  version: string;
  text: string;
  digest: string;
  context: RecurringAuthContext;
  checkoutSessionId: string | null;
  subscriptionIds: string[];
  scheduleIds: string[];
  plan: string | null;
};

export const AUTH_ACTION = "pay.recurring_authorization";

/**
 * Keep one authorization, word for word. Written after the card was accepted
 * and the plan saved, in the same request. The money has moved by then, so a
 * failure here never fails the checkout: it's tried twice and logged.
 */
export async function recordRecurringAuthorization(input: {
  customerId: string;
  clinicId: string | null;
  checkoutSessionId: string;
  context: RecurringAuthContext;
  terms: LaterCharges;
  text: string;
  digest: string;
  subscriptionIds: string[];
  scheduleIds: string[];
  /** The card the plans charge (on save-card, the new card). */
  paymentMethodId: string | null;
  ip: string | null;
  userAgent: string | null;
  at?: Date;
}): Promise<boolean> {
  const at = input.at ?? new Date();
  const sub = input.terms.subscriptions[0];
  const metadata = {
    version: RECURRING_AUTH_VERSION,
    text: input.text,
    digest: input.digest,
    context: input.context,
    checkoutSessionId: input.checkoutSessionId,
    plan: planKind(input.terms),
    payments: input.terms.payments,
    subscriptions: input.terms.subscriptions,
    // The headline terms, for anyone reading the row: the subscription's
    // amount, how often and its first charge; or the plan's count and end.
    amountCents: sub?.amountCents ?? input.terms.payments[0]?.amountCents ?? null,
    frequency: sub?.frequency ?? null,
    firstChargeOn: sub?.firstChargeOn ?? [...input.terms.payments].sort((a, b) => a.date.localeCompare(b.date))[0]?.date ?? null,
    installmentCount: input.terms.payments.length || null,
    subscriptionIds: input.subscriptionIds,
    scheduleIds: input.scheduleIds,
    paymentMethodId: input.paymentMethodId,
    ip: input.ip,
    userAgent: input.userAgent?.slice(0, 300) ?? null,
    at: at.toISOString(),
  };
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      await prisma.auditLog.create({
        data: {
          actorId: null,
          actorRole: "CUSTOMER",
          clinicId: input.clinicId,
          action: AUTH_ACTION,
          targetType: "Customer",
          targetId: input.customerId,
          metadata: JSON.stringify(metadata),
          createdAt: at,
        },
      });
      return true;
    } catch (e) {
      console.error(`[recurring-auth] couldn't record the authorization (try ${attempt})`, e instanceof Error ? e.message : e);
    }
  }
  return false;
}

/** A patient's billing authorizations, newest first. */
export async function billingAuthorizations(customerId: string): Promise<BillingAuthorization[]> {
  const rows = await prisma.auditLog.findMany({
    where: { action: AUTH_ACTION, targetType: "Customer", targetId: customerId },
    orderBy: { createdAt: "desc" },
    take: 50,
    select: { id: true, createdAt: true, metadata: true },
  });
  const out: BillingAuthorization[] = [];
  for (const r of rows) {
    let m: Record<string, unknown> = {};
    try {
      m = JSON.parse(r.metadata ?? "{}") as Record<string, unknown>;
    } catch {
      continue;
    }
    if (typeof m.text !== "string") continue;
    const ids = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
    out.push({
      id: r.id,
      at: r.createdAt,
      version: typeof m.version === "string" ? m.version : "?",
      text: m.text,
      digest: typeof m.digest === "string" ? m.digest : "",
      context: m.context === "card_update" ? "card_update" : "checkout",
      checkoutSessionId: typeof m.checkoutSessionId === "string" ? m.checkoutSessionId : null,
      subscriptionIds: ids(m.subscriptionIds),
      scheduleIds: ids(m.scheduleIds),
      plan: typeof m.plan === "string" ? m.plan : null,
    });
  }
  return out;
}
