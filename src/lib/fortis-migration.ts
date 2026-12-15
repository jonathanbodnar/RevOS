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
  | "skipped_card_not_linked"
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

export async function moveBillingToFortis(opts: {
  dryRun: boolean;
  limit?: number;
  /** Skip anything LunarPay is due to charge within this many days. */
  minDaysAhead?: number;
  actor: { id: string | null; role: string };
}): Promise<MoveResult[]> {
  const limit = opts.limit ?? 25;
  const minDaysAhead = opts.minDaysAhead ?? 2;
  const now = Date.now();
  const results: MoveResult[] = [];

  const subs = await prisma.subscription.findMany({
    where: { processor: "lunarpay", status: "active", lunarpaySubscriptionId: { not: null } },
    include: { paymentMethod: { select: { fortisAccountVaultId: true, isActive: true } } },
    orderBy: { nextPaymentOn: "desc" }, // furthest from due first
    take: limit,
  });

  for (const sub of subs) {
    const base = { kind: "subscription" as const, id: sub.id };
    try {
      if (!sub.paymentMethod?.fortisAccountVaultId || !sub.paymentMethod.isActive) {
        results.push({ ...base, outcome: "skipped_card_not_linked" });
        continue;
      }
      const lp = (await lunarpay.getSubscription(sub.lunarpaySubscriptionId!)).data;
      if (lp.status !== "active") {
        results.push({ ...base, outcome: "skipped_not_active_at_lunarpay" });
        continue;
      }
      const next = lp.nextPaymentOn ? new Date(lp.nextPaymentOn) : sub.nextPaymentOn;
      if (!next || next.getTime() - now < minDaysAhead * DAY) {
        results.push({ ...base, outcome: "skipped_due_soon", nextDue: next ? dayKey(next) : null });
        continue;
      }
      if (opts.dryRun) {
        results.push({ ...base, outcome: "would_move", nextDue: dayKey(next) });
        continue;
      }

      // Claim: from here nobody bills it until it's handed over.
      const claim = await prisma.subscription.updateMany({
        where: { id: sub.id, processor: "lunarpay" },
        data: { processor: "moving" },
      });
      if (claim.count !== 1) continue;

      try {
        await lunarpay.cancelSubscription(sub.lunarpaySubscriptionId!);
      } catch (e) {
        // Still live at LunarPay: give it back.
        await prisma.subscription.update({ where: { id: sub.id }, data: { processor: "lunarpay" } });
        throw e;
      }
      const after = (await lunarpay.getSubscription(sub.lunarpaySubscriptionId!).catch(() => null))?.data;
      if (!after || after.status !== "cancelled") {
        results.push({ ...base, outcome: "cancel_unconfirmed", nextDue: dayKey(next) });
        continue;
      }
      await prisma.subscription.update({
        where: { id: sub.id },
        data: { processor: "fortis", nextPaymentOn: next, consecutiveFailures: 0 },
      });
      await logAudit({
        actorId: opts.actor.id,
        actorRole: opts.actor.role,
        clinicId: sub.clinicId,
        action: "fortis_move.subscription",
        targetType: "Subscription",
        targetId: sub.id,
        metadata: { lunarpaySubscriptionId: sub.lunarpaySubscriptionId, nextPaymentOn: dayKey(next) },
      });
      results.push({ ...base, outcome: "moved", nextDue: dayKey(next) });
    } catch (e) {
      results.push({ ...base, outcome: "error", error: e instanceof Error ? e.message : String(e) });
    }
  }

  const schedules = await prisma.paymentSchedule.findMany({
    where: { processor: "lunarpay", status: "active", lunarpayScheduleId: { not: null } },
    include: { paymentMethod: { select: { fortisAccountVaultId: true, isActive: true } } },
    take: limit,
  });
  for (const sched of schedules) {
    const base = { kind: "schedule" as const, id: sched.id };
    try {
      if (!sched.paymentMethod?.fortisAccountVaultId || !sched.paymentMethod.isActive) {
        results.push({ ...base, outcome: "skipped_card_not_linked" });
        continue;
      }
      const lp = (await lunarpay.getSchedule(sched.lunarpayScheduleId!)).data;
      if (lp.status !== "active") {
        results.push({ ...base, outcome: "skipped_not_active_at_lunarpay" });
        continue;
      }
      const items = (lp.payments ?? []).map((p) => ({
        id: String(p.id),
        amount: Math.round(p.amount),
        date: String(p.date).slice(0, 10),
        status: p.status,
      }));
      const pending = items.filter((p) => p.status === "pending");
      const soonest = pending.map((p) => p.date).sort()[0] ?? null;
      if (soonest && new Date(`${soonest}T00:00:00Z`).getTime() - now < minDaysAhead * DAY) {
        results.push({ ...base, outcome: "skipped_due_soon", nextDue: soonest });
        continue;
      }
      if (opts.dryRun) {
        results.push({ ...base, outcome: "would_move", nextDue: soonest });
        continue;
      }
      const claim = await prisma.paymentSchedule.updateMany({
        where: { id: sched.id, processor: "lunarpay" },
        data: { processor: "moving" },
      });
      if (claim.count !== 1) continue;
      try {
        await lunarpay.cancelSchedule(sched.lunarpayScheduleId!);
      } catch (e) {
        await prisma.paymentSchedule.update({ where: { id: sched.id }, data: { processor: "lunarpay" } });
        throw e;
      }
      const after = (await lunarpay.getSchedule(sched.lunarpayScheduleId!).catch(() => null))?.data;
      if (!after || after.status !== "cancelled") {
        results.push({ ...base, outcome: "cancel_unconfirmed", nextDue: soonest });
        continue;
      }
      await prisma.paymentSchedule.update({
        where: { id: sched.id },
        data: {
          processor: "fortis",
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
        targetId: sched.id,
        metadata: { lunarpayScheduleId: sched.lunarpayScheduleId, pendingItems: pending.length, nextDue: soonest },
      });
      results.push({ ...base, outcome: "moved", nextDue: soonest });
    } catch (e) {
      results.push({ ...base, outcome: "error", error: e instanceof Error ? e.message : String(e) });
    }
  }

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
