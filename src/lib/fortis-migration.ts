/**
 * Moving Premier's billing off LunarPay onto RevOS + Fortis (Dec 2026).
 *
 * Two steps, both run by a super admin from Admin → Fortis move, both safe to
 * run again:
 *
 *  1. Link cards. Every saved card already lives at Fortis as an account vault
 *     (LunarPay made them in Premier's Fortis location); RevOS only knew
 *     LunarPay's id for it. Match each card to its vault and save the vault id.
 *     Nothing is charged.
 *
 *  2. Move billing. For each subscription / plan LunarPay still runs:
 *       claim it (processor "moving": nobody bills it),
 *       cancel it at LunarPay, read it back and confirm it's cancelled,
 *       then hand it to RevOS (processor "fortis") with LunarPay's next date.
 *     Anything due within `minDaysAhead` is skipped (LunarPay may be about to
 *     charge it) and moved on a later run. If the cancel can't be confirmed,
 *     the row stays "moving": nothing bills it until someone checks, which
 *     can't double-charge.
 */
import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import { lunarpay } from "@/lib/lunarpay";
import { payments, type VaultSummary } from "@/lib/payments";
import { dayKey } from "@/lib/billing";

// ── Status ───────────────────────────────────────────────────────────────────

export async function migrationStatus() {
  const [subs, schedules, activeCards, linkedCards, unlinkedBilling] = await Promise.all([
    prisma.subscription.groupBy({ by: ["processor", "status"], _count: { _all: true } }),
    prisma.paymentSchedule.groupBy({ by: ["processor", "status"], _count: { _all: true } }),
    prisma.paymentMethod.count({ where: { isActive: true } }),
    prisma.paymentMethod.count({ where: { isActive: true, fortisAccountVaultId: { not: null } } }),
    prisma.subscription.count({
      where: { status: "active", paymentMethod: { fortisAccountVaultId: null } },
    }),
  ]);
  return {
    subscriptions: subs.map((r) => ({ processor: r.processor, status: r.status, count: r._count._all })),
    schedules: schedules.map((r) => ({ processor: r.processor, status: r.status, count: r._count._all })),
    cards: { active: activeCards, linked: linkedCards },
    activeSubscriptionsWithUnlinkedCard: unlinkedBilling,
  };
}

// ── 1. Link cards ────────────────────────────────────────────────────────────

const norm = (s: string | null | undefined) =>
  String(s ?? "").toLowerCase().replace(/[^a-z]/g, "");

/** "MMYY" from a card row's month and year ("4", "2027" → "0427"). */
function expKey(month: string | null, year: string | null): string | null {
  if (!month || !year) return null;
  const m = month.replace(/\D/g, "").padStart(2, "0").slice(-2);
  const y = year.replace(/\D/g, "").slice(-2);
  return m.length === 2 && y.length === 2 ? `${m}${y}` : null;
}

export type LinkResult = {
  scanned: number;
  vaults: number;
  linked: { paymentMethodId: string; accountVaultId: string; how: string }[];
  ambiguous: { paymentMethodId: string; candidates: number }[];
  notFound: string[];
};

/**
 * Match unlinked active cards to Fortis vaults: the same last four and expiry,
 * and the same holder name or the same email on the vault's contact. Only a
 * single, unclaimed match is linked; anything else is reported, never guessed.
 */
export async function linkCardsToFortis(opts: { dryRun: boolean }): Promise<LinkResult> {
  const cards = await prisma.paymentMethod.findMany({
    where: { isActive: true, fortisAccountVaultId: null, sourceType: "cc" },
    include: { customer: { select: { email: true, firstName: true, lastName: true } } },
  });
  const claimed = new Set(
    (
      await prisma.paymentMethod.findMany({
        where: { fortisAccountVaultId: { not: null } },
        select: { fortisAccountVaultId: true },
      })
    ).map((r) => r.fortisAccountVaultId!),
  );

  const vaults: VaultSummary[] = [];
  for await (const v of payments.listVaults()) {
    if (v.active && !claimed.has(v.accountVaultId)) vaults.push(v);
  }
  const byLast4Exp = new Map<string, VaultSummary[]>();
  for (const v of vaults) {
    const k = `${v.lastDigits}|${expKey(v.expMonth, v.expYear)}`;
    byLast4Exp.set(k, [...(byLast4Exp.get(k) ?? []), v]);
  }

  const result: LinkResult = { scanned: cards.length, vaults: vaults.length, linked: [], ambiguous: [], notFound: [] };
  const used = new Set<string>();
  for (const card of cards) {
    const exp = expKey(card.expMonth, card.expYear);
    if (!card.lastDigits || !exp) {
      result.notFound.push(card.id);
      continue;
    }
    const pool = (byLast4Exp.get(`${card.lastDigits}|${exp}`) ?? []).filter((v) => !used.has(v.accountVaultId));
    const holder = norm(card.nameHolder) || norm(`${card.customer.firstName ?? ""}${card.customer.lastName ?? ""}`);
    const email = (card.customer.email ?? "").toLowerCase();
    const byEmail = email ? pool.filter((v) => v.contactEmail && v.contactEmail.toLowerCase() === email) : [];
    const byName = holder ? pool.filter((v) => norm(v.nameHolder) === holder) : [];
    let pick: VaultSummary | null = null;
    let how = "";
    if (byEmail.length === 1) {
      pick = byEmail[0];
      how = "last4+exp+email";
    } else if (byName.length === 1) {
      pick = byName[0];
      how = "last4+exp+name";
    } else if (pool.length === 1 && !byEmail.length && !byName.length) {
      // One vault with this card number and expiry, but neither the name nor
      // the email confirms it: report, don't guess.
      result.ambiguous.push({ paymentMethodId: card.id, candidates: 1 });
      continue;
    }
    if (!pick) {
      if (pool.length) result.ambiguous.push({ paymentMethodId: card.id, candidates: pool.length });
      else result.notFound.push(card.id);
      continue;
    }
    used.add(pick.accountVaultId);
    result.linked.push({ paymentMethodId: card.id, accountVaultId: pick.accountVaultId, how });
    if (!opts.dryRun) {
      await prisma.paymentMethod.update({
        where: { id: card.id },
        data: { fortisAccountVaultId: pick.accountVaultId },
      });
    }
  }

  await logAudit({
    actorId: null,
    actorRole: "SYSTEM",
    clinicId: null,
    action: opts.dryRun ? "fortis_move.link_cards.dry_run" : "fortis_move.link_cards",
    targetType: "PaymentMethod",
    targetId: "ALL",
    metadata: {
      scanned: result.scanned,
      vaults: result.vaults,
      linked: result.linked.length,
      ambiguous: result.ambiguous.length,
      notFound: result.notFound.length,
    },
  });
  return result;
}

// ── 2. Move billing ──────────────────────────────────────────────────────────

export type MoveOutcome =
  | "moved"
  | "would_move"
  | "skipped_due_soon"
  | "skipped_no_next_date"
  | "skipped_card_not_linked"
  | "skipped_mismatch"
  | "skipped_not_active_at_lunarpay"
  | "cancel_unconfirmed"
  | "error";

export type MoveResult = {
  kind: "subscription" | "schedule";
  id: string;
  outcome: MoveOutcome;
  nextDue?: string | null;
  error?: string;
};

const DAY = 86_400_000;
type Actor = { id: string | null; role: string };

/** A LunarPay date as a Date, or null if it's missing or unreadable. */
function lpDate(v: string | null | undefined): Date | null {
  if (!v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Cancel at LunarPay and read it back. A cancel that errors may still have gone through, so it's read back either way. */
async function cancelAndConfirmSubscription(lpId: number): Promise<"cancelled" | "active" | "unknown"> {
  let cancelError: unknown = null;
  try {
    await lunarpay.cancelSubscription(lpId);
  } catch (e) {
    cancelError = e;
  }
  const after = (await lunarpay.getSubscription(lpId).catch(() => null))?.data;
  if (after?.status === "cancelled") return "cancelled";
  if (after?.status === "active") {
    if (cancelError) throw cancelError;
    return "unknown"; // LunarPay said OK but still shows active
  }
  return "unknown";
}

/**
 * A subscription active at LunarPay that RevOS has no row for (found by the
 * move-all list, e.g. Lisa's Aug test sub 466 billing the company card):
 * cancel it at LunarPay and confirm. Refused when RevOS does have a row (use
 * the move or the cancel routes then).
 */
export async function cancelLunarPayOnlySubscription(lpId: number, actor: Actor): Promise<{ lpId: number; outcome: "cancelled" | "not_lunarpay_only" | "cancel_unconfirmed" | "error"; error?: string }> {
  try {
    if (await prisma.subscription.count({ where: { lunarpaySubscriptionId: lpId } })) return { lpId, outcome: "not_lunarpay_only" };
    const state = await cancelAndConfirmSubscription(lpId);
    if (state !== "cancelled") return { lpId, outcome: "cancel_unconfirmed" };
    await logAudit({ actorId: actor.id, actorRole: actor.role, clinicId: null, action: "fortis_move.lunarpay_only_cancel", targetType: "LunarPaySubscription", targetId: String(lpId), metadata: { lunarpaySubscriptionId: lpId } });
    return { lpId, outcome: "cancelled" };
  } catch (e) {
    return { lpId, outcome: "error", error: e instanceof Error ? e.message : String(e) };
  }
}

async function cancelAndConfirmSchedule(lpId: number): Promise<"cancelled" | "active" | "unknown"> {
  let cancelError: unknown = null;
  try {
    await lunarpay.cancelSchedule(lpId);
  } catch (e) {
    cancelError = e;
  }
  const after = (await lunarpay.getSchedule(lpId).catch(() => null))?.data;
  if (after?.status === "cancelled") return "cancelled";
  if (after?.status === "active") {
    if (cancelError) throw cancelError;
    return "unknown";
  }
  return "unknown";
}

/**
 * Move one subscription LunarPay still bills over to RevOS.
 *
 * Checks first, before anything is cancelled: LunarPay still has it active;
 * its next date is readable and at least `minDaysAhead` out; amount and
 * frequency match RevOS's copy; the card is LunarPay's card (or, with
 * `paymentMethodId`, the new card staff chose) and is linked to Fortis.
 * Then: claim ("moving": nobody bills it) → cancel at LunarPay → confirm →
 * "fortis" with LunarPay's next date. A cancel that can't be confirmed
 * leaves it "moving" for a person.
 */
export async function moveOneSubscription(
  id: string,
  opts: { dryRun: boolean; actor: Actor; minDaysAhead?: number; paymentMethodId?: string },
): Promise<MoveResult> {
  const base = { kind: "subscription" as const, id };
  const minDaysAhead = opts.minDaysAhead ?? 2;
  try {
    const sub = await prisma.subscription.findUnique({
      where: { id },
      include: { paymentMethod: { select: { id: true, customerId: true, fortisAccountVaultId: true, isActive: true, lunarpayPaymentMethodId: true } } },
    });
    if (!sub || sub.processor !== "lunarpay" || sub.status !== "active" || !sub.lunarpaySubscriptionId) {
      return { ...base, outcome: "skipped_not_active_at_lunarpay" };
    }
    const lp = (await lunarpay.getSubscription(sub.lunarpaySubscriptionId)).data;
    if (lp.status !== "active") return { ...base, outcome: "skipped_not_active_at_lunarpay" };
    const next = lpDate(lp.nextPaymentOn);
    if (!next || next.getTime() < Date.now()) return { ...base, outcome: "skipped_no_next_date", nextDue: lp.nextPaymentOn ?? null };
    if (next.getTime() - Date.now() < minDaysAhead * DAY) return { ...base, outcome: "skipped_due_soon", nextDue: dayKey(next) };
    if (Math.round(lp.amount) !== sub.amountCents || lp.frequency !== sub.frequency) {
      return { ...base, outcome: "skipped_mismatch", nextDue: dayKey(next), error: `LunarPay bills ${lp.amount} ${lp.frequency}; RevOS has ${sub.amountCents} ${sub.frequency}` };
    }

    // The card RevOS will charge: the one staff chose, or the card LunarPay bills.
    let cardId: string | null = null;
    if (opts.paymentMethodId) {
      const chosen = await prisma.paymentMethod.findFirst({
        where: { id: opts.paymentMethodId, customerId: sub.customerId, isActive: true, fortisAccountVaultId: { not: null } },
        select: { id: true },
      });
      cardId = chosen?.id ?? null;
    } else if (sub.paymentMethod && sub.paymentMethod.lunarpayPaymentMethodId === lp.paymentMethodId) {
      cardId = sub.paymentMethod.isActive && sub.paymentMethod.fortisAccountVaultId ? sub.paymentMethod.id : null;
    } else {
      // RevOS's row may point at a re-added copy; find the row for LunarPay's card.
      const lpCard = await prisma.paymentMethod.findFirst({
        where: { lunarpayPaymentMethodId: lp.paymentMethodId, customerId: sub.customerId },
        select: { id: true, isActive: true, fortisAccountVaultId: true },
      });
      if (!lpCard) return { ...base, outcome: "skipped_mismatch", nextDue: dayKey(next), error: "LunarPay bills a card RevOS doesn't have on this patient" };
      cardId = lpCard.isActive && lpCard.fortisAccountVaultId ? lpCard.id : null;
    }
    if (!cardId) return { ...base, outcome: "skipped_card_not_linked", nextDue: dayKey(next) };
    if (opts.dryRun) return { ...base, outcome: "would_move", nextDue: dayKey(next) };

    // Claim: from here nobody bills it until it's handed over.
    const claim = await prisma.subscription.updateMany({ where: { id, processor: "lunarpay" }, data: { processor: "moving" } });
    if (claim.count !== 1) return { ...base, outcome: "skipped_not_active_at_lunarpay" };

    let state: "cancelled" | "active" | "unknown";
    try {
      state = await cancelAndConfirmSubscription(sub.lunarpaySubscriptionId);
    } catch (e) {
      // Confirmed still active at LunarPay: give it back.
      await prisma.subscription.update({ where: { id }, data: { processor: "lunarpay" } });
      throw e;
    }
    if (state !== "cancelled") return { ...base, outcome: "cancel_unconfirmed", nextDue: dayKey(next) };

    await prisma.subscription.update({
      where: { id },
      data: { processor: "fortis", nextPaymentOn: next, consecutiveFailures: 0, paymentMethodId: cardId },
    });
    await logAudit({
      actorId: opts.actor.id,
      actorRole: opts.actor.role,
      clinicId: sub.clinicId,
      action: "fortis_move.subscription",
      targetType: "Subscription",
      targetId: id,
      metadata: { lunarpaySubscriptionId: sub.lunarpaySubscriptionId, nextPaymentOn: dayKey(next), cardChanged: cardId !== sub.paymentMethodId },
    });
    return { ...base, outcome: "moved", nextDue: dayKey(next) };
  } catch (e) {
    return { ...base, outcome: "error", error: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * `allowPastDue`: installments already past their date move too. LunarPay's
 * scheduled-payments job stopped running (no run since at least Nov 16 2026),
 * so a past-due item was never attempted; the cancel is confirmed before
 * RevOS takes the plan, and RevOS's next billing run charges what's due.
 */
export async function moveOneSchedule(id: string, opts: { dryRun: boolean; actor: Actor; minDaysAhead?: number; allowPastDue?: boolean }): Promise<MoveResult> {
  const base = { kind: "schedule" as const, id };
  const minDaysAhead = opts.minDaysAhead ?? 2;
  try {
    const sched = await prisma.paymentSchedule.findUnique({
      where: { id },
      include: { paymentMethod: { select: { id: true, fortisAccountVaultId: true, isActive: true, lunarpayPaymentMethodId: true } } },
    });
    if (!sched || sched.processor !== "lunarpay" || sched.status !== "active" || !sched.lunarpayScheduleId) {
      return { ...base, outcome: "skipped_not_active_at_lunarpay" };
    }
    const lp = (await lunarpay.getSchedule(sched.lunarpayScheduleId)).data;
    if (lp.status !== "active") return { ...base, outcome: "skipped_not_active_at_lunarpay" };
    const items = (lp.payments ?? []).map((pmt) => ({
      id: `lp${pmt.id}`,
      amount: Math.round(pmt.amount),
      date: String(pmt.date).slice(0, 10),
      status: pmt.status,
    }));
    const pending = items.filter((pmt) => pmt.status === "pending");
    if (pending.some((pmt) => !lpDate(`${pmt.date}T00:00:00Z`))) return { ...base, outcome: "skipped_no_next_date" };
    const soonest = pending.map((pmt) => pmt.date).sort()[0] ?? null;
    // With allowPastDue only an item coming up (not one already past) can be "due soon".
    const guarded = opts.allowPastDue
      ? pending.map((pmt) => pmt.date).filter((d) => new Date(`${d}T00:00:00Z`).getTime() >= Date.now()).sort()[0] ?? null
      : soonest;
    if (guarded && new Date(`${guarded}T00:00:00Z`).getTime() - Date.now() < minDaysAhead * DAY) {
      return { ...base, outcome: "skipped_due_soon", nextDue: guarded };
    }
    const card = sched.paymentMethod;
    if (!card || card.lunarpayPaymentMethodId !== lp.paymentMethodId) {
      return { ...base, outcome: "skipped_mismatch", nextDue: soonest, error: "LunarPay bills a different card than RevOS shows" };
    }
    if (!card.isActive || !card.fortisAccountVaultId) return { ...base, outcome: "skipped_card_not_linked", nextDue: soonest };
    if (opts.dryRun) return { ...base, outcome: "would_move", nextDue: soonest };

    const claim = await prisma.paymentSchedule.updateMany({ where: { id, processor: "lunarpay" }, data: { processor: "moving" } });
    if (claim.count !== 1) return { ...base, outcome: "skipped_not_active_at_lunarpay" };
    let state: "cancelled" | "active" | "unknown";
    try {
      state = await cancelAndConfirmSchedule(sched.lunarpayScheduleId);
    } catch (e) {
      await prisma.paymentSchedule.update({ where: { id }, data: { processor: "lunarpay" } });
      throw e;
    }
    if (state !== "cancelled") return { ...base, outcome: "cancel_unconfirmed", nextDue: soonest };

    await prisma.paymentSchedule.update({
      where: { id },
      data: {
        processor: "fortis",
        // Item ids are prefixed ("lp…") so they can never collide with RevOS's own.
        paymentsJson: JSON.stringify(items),
        paidAmountCents: Math.round(lp.paidAmount),
        totalAmountCents: Math.round(lp.totalAmount),
      },
    });
    await logAudit({
      actorId: opts.actor.id,
      actorRole: opts.actor.role,
      clinicId: sched.clinicId,
      action: "fortis_move.schedule",
      targetType: "PaymentSchedule",
      targetId: id,
      metadata: { lunarpayScheduleId: sched.lunarpayScheduleId, pendingItems: pending.length, nextDue: soonest },
    });
    return { ...base, outcome: "moved", nextDue: soonest };
  } catch (e) {
    return { ...base, outcome: "error", error: e instanceof Error ? e.message : String(e) };
  }
}

export async function moveBillingToFortis(opts: {
  dryRun: boolean;
  limit?: number;
  /** Skip anything LunarPay is due to charge within this many days. */
  minDaysAhead?: number;
  actor: Actor;
}): Promise<MoveResult[]> {
  const limit = opts.limit ?? 25;
  const results: MoveResult[] = [];
  const subs = await prisma.subscription.findMany({
    where: { processor: "lunarpay", status: "active", lunarpaySubscriptionId: { not: null } },
    select: { id: true },
    orderBy: { nextPaymentOn: "desc" }, // furthest from due first
    take: limit,
  });
  for (const { id } of subs) results.push(await moveOneSubscription(id, opts));
  const schedules = await prisma.paymentSchedule.findMany({
    where: { processor: "lunarpay", status: "active", lunarpayScheduleId: { not: null } },
    select: { id: true },
    take: limit,
  });
  for (const { id } of schedules) results.push(await moveOneSchedule(id, opts));

  await logAudit({
    actorId: opts.actor.id,
    actorRole: opts.actor.role,
    clinicId: null,
    action: opts.dryRun ? "fortis_move.run.dry_run" : "fortis_move.run",
    targetType: "Billing",
    targetId: "ALL",
    metadata: {
      counts: results.reduce<Record<string, number>>((m, r) => ((m[`${r.kind}.${r.outcome}`] = (m[`${r.kind}.${r.outcome}`] ?? 0) + 1), m), {}),
    },
  });
  return results;
}

/**
 * A row stuck "moving" (LunarPay's cancel couldn't be confirmed): read
 * LunarPay again. Cancelled → hand it to RevOS from LunarPay's next date;
 * active → give it back to LunarPay. Anything else stays for a person.
 */
export async function recheckMoving(kind: "subscription" | "schedule", id: string, actor: Actor): Promise<MoveResult> {
  const base = { kind, id };
  if (kind === "subscription") {
    const sub = await prisma.subscription.findUnique({ where: { id } });
    if (!sub || sub.processor !== "moving" || !sub.lunarpaySubscriptionId) return { ...base, outcome: "skipped_not_active_at_lunarpay" };
    const lp = (await lunarpay.getSubscription(sub.lunarpaySubscriptionId).catch(() => null))?.data;
    if (lp?.status === "active") {
      await prisma.subscription.update({ where: { id }, data: { processor: "lunarpay" } });
      return { ...base, outcome: "skipped_not_active_at_lunarpay", error: "still active at LunarPay: returned to LunarPay" };
    }
    if (lp?.status !== "cancelled") return { ...base, outcome: "cancel_unconfirmed" };
    const next = lpDate(lp.nextPaymentOn) ?? sub.nextPaymentOn;
    if (!next) return { ...base, outcome: "skipped_no_next_date" };
    await prisma.subscription.update({ where: { id }, data: { processor: "fortis", nextPaymentOn: next } });
    await logAudit({ actorId: actor.id, actorRole: actor.role, clinicId: sub.clinicId, action: "fortis_move.subscription", targetType: "Subscription", targetId: id, metadata: { recheck: true, nextPaymentOn: dayKey(next) } });
    return { ...base, outcome: "moved", nextDue: dayKey(next) };
  }
  const sched = await prisma.paymentSchedule.findUnique({ where: { id } });
  if (!sched || sched.processor !== "moving" || !sched.lunarpayScheduleId) return { ...base, outcome: "skipped_not_active_at_lunarpay" };
  const lp = (await lunarpay.getSchedule(sched.lunarpayScheduleId).catch(() => null))?.data;
  if (lp?.status === "active") {
    await prisma.paymentSchedule.update({ where: { id }, data: { processor: "lunarpay" } });
    return { ...base, outcome: "skipped_not_active_at_lunarpay", error: "still active at LunarPay: returned to LunarPay" };
  }
  if (lp?.status !== "cancelled") return { ...base, outcome: "cancel_unconfirmed" };
  const items = (lp.payments ?? []).map((pmt) => ({ id: `lp${pmt.id}`, amount: Math.round(pmt.amount), date: String(pmt.date).slice(0, 10), status: pmt.status }));
  await prisma.paymentSchedule.update({ where: { id }, data: { processor: "fortis", paymentsJson: JSON.stringify(items) } });
  await logAudit({ actorId: actor.id, actorRole: actor.role, clinicId: sched.clinicId, action: "fortis_move.schedule", targetType: "PaymentSchedule", targetId: id, metadata: { recheck: true } });
  return { ...base, outcome: "moved" };
}

/**
 * Staff cancelling a subscription / plan LunarPay still bills (or one stuck
 * "moving"): cancel it at LunarPay (read back; an already-cancelled one is
 * fine), then mark it cancelled here. Throws if LunarPay still shows it active.
 */
export async function cancelAtLunarPay(kind: "subscription" | "schedule", id: string): Promise<void> {
  if (kind === "subscription") {
    const sub = await prisma.subscription.findUniqueOrThrow({ where: { id } });
    if (sub.lunarpaySubscriptionId) {
      const state = await cancelAndConfirmSubscription(sub.lunarpaySubscriptionId);
      if (state !== "cancelled") throw new Error("LunarPay didn't confirm the cancel. Try again, or cancel it in LunarPay.");
    }
    await prisma.subscription.update({
      where: { id },
      data: { status: "cancelled", cancelledAt: new Date(), cancelReason: "manual", processor: "fortis" },
    });
    return;
  }
  const sched = await prisma.paymentSchedule.findUniqueOrThrow({ where: { id } });
  if (sched.lunarpayScheduleId) {
    const state = await cancelAndConfirmSchedule(sched.lunarpayScheduleId);
    if (state !== "cancelled") throw new Error("LunarPay didn't confirm the cancel. Try again, or cancel it in LunarPay.");
  }
  await prisma.paymentSchedule.update({ where: { id }, data: { status: "cancelled", processor: "fortis" } });
}
