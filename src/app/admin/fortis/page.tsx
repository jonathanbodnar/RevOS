import { requireSuperAdmin } from "@/lib/session";
import { logPageView } from "@/lib/page-view";
import { migrationStatus } from "@/lib/fortis-migration";
import { payments } from "@/lib/payments";
import { prisma } from "@/lib/prisma";
import { FortisMoveClient } from "./fortis-client";

export const dynamic = "force-dynamic";

/** Admin → Fortis move: link saved cards, move billing off LunarPay, check payments. */
export default async function FortisMovePage() {
  const session = await requireSuperAdmin();
  const [status, stuckAttempts, unconfirmedCheckouts, movingSubs, movingPlans, lastRun] = await Promise.all([
    migrationStatus(),
    prisma.billingAttempt.findMany({
      where: { kind: { in: ["subscription", "installment"] }, OR: [{ status: "unknown" }, { status: "pending", createdAt: { lt: new Date(Date.now() - 15 * 60_000) } }] },
      orderBy: { createdAt: "asc" },
      take: 100,
    }),
    prisma.billingAttempt.count({ where: { kind: "checkout", status: "unconfirmed" } }),
    prisma.subscription.findMany({ where: { processor: "moving" }, select: { id: true, customerId: true, amountCents: true, nextPaymentOn: true }, take: 100 }),
    prisma.paymentSchedule.findMany({ where: { processor: "moving" }, select: { id: true, customerId: true, totalAmountCents: true }, take: 100 }),
    prisma.auditLog.findFirst({ where: { action: "billing.cron" }, orderBy: { createdAt: "desc" }, select: { createdAt: true, metadata: true } }),
  ]);
  const unknownAttempts = stuckAttempts.length;
  const configured = payments.configured();
  await logPageView(session, "ui.admin_fortis_move.view", null, {
    configured,
    lunarpaySubs: status.subscriptions.filter((r) => r.processor === "lunarpay" && r.status === "active").reduce((n, r) => n + r.count, 0),
    unknownAttempts,
  });

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-semibold text-slate-900">Fortis move</h1>
        <p className="text-sm text-slate-500">
          RevOS now charges through Fortis and runs its own billing. This page links cards saved through LunarPay to
          their Fortis vaults, moves the subscriptions LunarPay still bills, and checks Fortis against RevOS.
        </p>
      </div>
      <FortisMoveClient
        configured={configured}
        status={status}
        unknownAttempts={unknownAttempts}
        stuck={{
          attempts: stuckAttempts.map((a) => ({ id: a.id, kind: a.kind, targetId: a.targetId, periodKey: a.periodKey, amountCents: a.amountCents, error: a.error, at: a.createdAt.toISOString() })),
          unconfirmedCheckouts,
          moving: [
            ...movingSubs.map((m) => ({ kind: "subscription" as const, id: m.id, customerId: m.customerId, amountCents: m.amountCents })),
            ...movingPlans.map((m) => ({ kind: "schedule" as const, id: m.id, customerId: m.customerId, amountCents: m.totalAmountCents })),
          ],
        }}
        lastRun={lastRun ? { at: lastRun.createdAt.toISOString(), metadata: lastRun.metadata ?? null } : null}
      />
    </div>
  );
}
