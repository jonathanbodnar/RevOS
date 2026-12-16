import { requireSuperAdmin } from "@/lib/session";
import { logPageView } from "@/lib/page-view";
import { migrationStatus } from "@/lib/fortis-migration";
import { payments } from "@/lib/payments";
import { prisma } from "@/lib/prisma";
import { FortisMoveClient } from "./fortis-client";

export const dynamic = "force-dynamic";

/** Admin → Fortis billing: billing status, charges that need a person, link saved cards, check payments. */
export default async function FortisBillingPage() {
  const session = await requireSuperAdmin();
  // Active rows RevOS doesn't bill (processor other than "fortis"): rows from
  // before Dec 2026 that never moved. Nobody bills them.
  const notBilled = { processor: { not: "fortis" }, status: "active" };
  const [status, stuckAttempts, unconfirmedCheckouts, notBilledSubs, notBilledPlans, lastRun] = await Promise.all([
    migrationStatus(),
    prisma.billingAttempt.findMany({
      where: { kind: { in: ["subscription", "installment"] }, OR: [{ status: "unknown" }, { status: "pending", createdAt: { lt: new Date(Date.now() - 15 * 60_000) } }] },
      orderBy: { createdAt: "asc" },
      take: 100,
    }),
    prisma.billingAttempt.count({ where: { kind: "checkout", status: "unconfirmed" } }),
    prisma.subscription.findMany({ where: notBilled, select: { id: true, customerId: true, amountCents: true, processor: true }, take: 100 }),
    prisma.paymentSchedule.findMany({ where: notBilled, select: { id: true, customerId: true, totalAmountCents: true, processor: true }, take: 100 }),
    prisma.auditLog.findFirst({ where: { action: "billing.cron" }, orderBy: { createdAt: "desc" }, select: { createdAt: true, metadata: true } }),
  ]);
  const unknownAttempts = stuckAttempts.length;
  const configured = payments.configured();
  await logPageView(session, "ui.admin_fortis_move.view", null, {
    configured,
    notBilledSubs: notBilledSubs.length,
    notBilledPlans: notBilledPlans.length,
    unknownAttempts,
  });

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-semibold text-slate-900">Fortis billing</h1>
        <p className="text-sm text-slate-500">
          RevOS charges through Fortis and runs its own billing. This page shows what RevOS bills, the charges that need a
          person, links saved cards to their Fortis tokens, and checks Fortis against RevOS.
        </p>
      </div>
      <FortisMoveClient
        configured={configured}
        status={status}
        unknownAttempts={unknownAttempts}
        stuck={{
          attempts: stuckAttempts.map((a) => ({ id: a.id, kind: a.kind, targetId: a.targetId, periodKey: a.periodKey, amountCents: a.amountCents, error: a.error, at: a.createdAt.toISOString() })),
          unconfirmedCheckouts,
          notBilled: [
            ...notBilledSubs.map((m) => ({ kind: "subscription" as const, id: m.id, customerId: m.customerId, amountCents: m.amountCents, processor: m.processor })),
            ...notBilledPlans.map((m) => ({ kind: "schedule" as const, id: m.id, customerId: m.customerId, amountCents: m.totalAmountCents, processor: m.processor })),
          ],
        }}
        lastRun={lastRun ? { at: lastRun.createdAt.toISOString(), metadata: lastRun.metadata ?? null } : null}
      />
    </div>
  );
}
