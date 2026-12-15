/**
 * Keeping "active" true (RevOS 2.0: "make the number true").
 *
 * A patient is active while any of their plans (subscription or installment
 * plan) is active. When the last one ends — cancelled, ended by billing after
 * declines (auto_failed), or an installment plan completed — RevOS marks the
 * patient inactive itself: `autoInactiveAt` is set and the audit log gets
 * customer.deactivate.auto. Never anyone with an active plan, and never anyone
 * who never had a plan (a new patient may have only a card or a one-off
 * charge so far).
 *
 * When a patient RevOS marked inactive gets an active plan again (a restart,
 * a new subscription), they're made active again (customer.activate.auto). A
 * patient a person marked inactive stays as they were: any change to isActive
 * by a person clears `autoInactiveAt`.
 *
 * It runs right after a person cancels a plan (the cancel routes and cancel
 * requests) and nightly (/api/cron/churn) for everything else: billing's
 * auto_failed, completed installments, LunarPay's webhook and reconcilers.
 * ChurnSettings.autoInactive turns it off.
 */
import { prisma } from "../prisma";
import { logAudit } from "../audit";
import { loadChurnSettings } from "./settings";

export type InactiveOutcome = "marked" | "has_active_plan" | "no_plans" | "already_inactive" | "not_found" | "disabled";

type Actor = { id: string | null; role: string | null };
const SYSTEM: Actor = { id: null, role: "SYSTEM" };

/**
 * Mark this patient inactive if they had plans and none is active now.
 * `evenWithoutPlans`: a decided cancel request ends the relationship even for
 * a patient who never got a plan (a Push), so it marks them too.
 */
export async function markInactiveIfPlansEnded(
  customerId: string,
  opts: { trigger: string; now?: Date; actor?: Actor; enabled?: boolean; evenWithoutPlans?: boolean },
): Promise<InactiveOutcome> {
  const enabled = opts.enabled ?? (await loadChurnSettings()).autoInactive;
  if (!enabled) return "disabled";
  const now = opts.now ?? new Date();
  const customer = await prisma.customer.findUnique({
    where: { id: customerId },
    select: { id: true, isActive: true, clinicId: true },
  });
  if (!customer) return "not_found";
  if (!customer.isActive) return "already_inactive";

  const [subs, schedules] = await Promise.all([
    prisma.subscription.findMany({
      where: { customerId },
      select: { id: true, status: true, cancelReason: true, cancelledAt: true, updatedAt: true },
    }),
    prisma.paymentSchedule.findMany({
      where: { customerId },
      select: { id: true, status: true, updatedAt: true },
    }),
  ]);
  if (!subs.length && !schedules.length && !opts.evenWithoutPlans) return "no_plans";
  if (subs.some((s) => s.status === "active") || schedules.some((s) => s.status === "active")) {
    return "has_active_plan";
  }

  // The guard is in the UPDATE itself, so a plan created a moment ago still wins.
  const res = await prisma.customer.updateMany({
    where: {
      id: customerId,
      isActive: true,
      subscriptions: { none: { status: "active" } },
      schedules: { none: { status: "active" } },
    },
    data: { isActive: false, autoInactiveAt: now },
  });
  if (res.count === 0) return "has_active_plan";

  const ended = [
    ...subs.map((s) => ({ at: s.cancelledAt ?? s.updatedAt, how: s.cancelReason === "auto_failed" ? "failed_card" : s.status })),
    ...schedules.map((s) => ({ at: s.updatedAt, how: s.status === "completed" ? "installments_completed" : s.status })),
  ].sort((a, b) => b.at.getTime() - a.at.getTime());
  const actor = opts.actor ?? SYSTEM;
  await logAudit({
    actorId: actor.id,
    actorRole: actor.role,
    clinicId: customer.clinicId,
    action: "customer.deactivate.auto",
    targetType: "Customer",
    targetId: customerId,
    metadata: {
      trigger: opts.trigger,
      plans: subs.length + schedules.length,
      lastPlanEndedAt: ended[0]?.at.toISOString() ?? null,
      lastPlanEnded: ended[0]?.how ?? null,
    },
  });
  return "marked";
}

/** Make a patient RevOS marked inactive active again, now that they have an active plan. */
async function reactivate(customerId: string, clinicId: string | null, now: Date): Promise<boolean> {
  const res = await prisma.customer.updateMany({
    where: { id: customerId, isActive: false, autoInactiveAt: { not: null } },
    data: { isActive: true, autoInactiveAt: null },
  });
  if (res.count === 0) return false;
  await logAudit({
    actorId: null,
    actorRole: "SYSTEM",
    clinicId,
    action: "customer.activate.auto",
    targetType: "Customer",
    targetId: customerId,
    metadata: { trigger: "nightly", at: now.toISOString() },
  });
  return true;
}

export type InactivePassSummary = {
  enabled: boolean;
  dryRun: boolean;
  /** Patients whose plans have all ended who were still active. */
  toDeactivate: number;
  deactivated: number;
  /** Patients RevOS marked inactive who have an active plan again. */
  toReactivate: number;
  reactivated: number;
  more: boolean;
};

/**
 * The nightly pass: everyone whose plans have all ended and who is still
 * active, and everyone RevOS marked inactive who has an active plan again.
 * Each change is re-checked in its own guarded update. Stops starting new
 * ones after `timeBudgetMs` and reports `more`.
 */
export async function runInactivePass(opts: { now: Date; dryRun?: boolean; timeBudgetMs?: number }): Promise<InactivePassSummary> {
  const settings = await loadChurnSettings();
  const dryRun = !!opts.dryRun;
  const summary: InactivePassSummary = {
    enabled: settings.autoInactive,
    dryRun,
    toDeactivate: 0,
    deactivated: 0,
    toReactivate: 0,
    reactivated: 0,
    more: false,
  };
  // A dry run counts even while it's off, so the settings page can say what turning it on would do.
  if (!settings.autoInactive && !dryRun) return summary;

  const [subs, schedules] = await Promise.all([
    prisma.subscription.findMany({ select: { customerId: true, status: true } }),
    prisma.paymentSchedule.findMany({ select: { customerId: true, status: true } }),
  ]);
  const plans = new Map<string, { active: boolean }>();
  for (const p of [...subs, ...schedules]) {
    const cur = plans.get(p.customerId) ?? { active: false };
    if (p.status === "active") cur.active = true;
    plans.set(p.customerId, cur);
  }
  const ended = [...plans.entries()].filter(([, p]) => !p.active).map(([id]) => id);
  const live = [...plans.entries()].filter(([, p]) => p.active).map(([id]) => id);

  const [toDeactivate, toReactivate] = await Promise.all([
    ended.length
      ? prisma.customer.findMany({ where: { id: { in: ended }, isActive: true }, select: { id: true } })
      : Promise.resolve([] as { id: string }[]),
    live.length
      ? prisma.customer.findMany({
          where: { id: { in: live }, isActive: false, autoInactiveAt: { not: null } },
          select: { id: true, clinicId: true },
        })
      : Promise.resolve([] as { id: string; clinicId: string | null }[]),
  ]);
  summary.toDeactivate = toDeactivate.length;
  summary.toReactivate = toReactivate.length;
  if (dryRun) return summary;

  const started = Date.now();
  const budget = opts.timeBudgetMs ?? 45_000;
  for (const c of toReactivate) {
    if (Date.now() - started > budget) {
      summary.more = true;
      return summary;
    }
    if (await reactivate(c.id, c.clinicId, opts.now)) summary.reactivated++;
  }
  for (const c of toDeactivate) {
    if (Date.now() - started > budget) {
      summary.more = true;
      return summary;
    }
    const r = await markInactiveIfPlansEnded(c.id, { trigger: "nightly", now: opts.now, enabled: true });
    if (r === "marked") summary.deactivated++;
  }
  return summary;
}
