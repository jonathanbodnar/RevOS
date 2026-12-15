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
  const [status, unknownAttempts, lastRun] = await Promise.all([
    migrationStatus(),
    prisma.billingAttempt.count({ where: { status: "unknown" } }),
    prisma.auditLog.findFirst({ where: { action: "billing.cron" }, orderBy: { createdAt: "desc" }, select: { createdAt: true, metadata: true } }),
  ]);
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
        lastRun={lastRun ? { at: lastRun.createdAt.toISOString(), metadata: lastRun.metadata ?? null } : null}
      />
    </div>
  );
}
