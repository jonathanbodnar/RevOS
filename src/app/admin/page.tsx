import Link from "next/link";
import { prisma } from "@/lib/prisma";
import { formatMoneyCents } from "@/lib/format";
import { isSuperAdmin, requireAdmin } from "@/lib/session";
import { logAudit } from "@/lib/audit";

export default async function AdminOverviewPage() {
  // The transactions drill-down lists patient names, so only super admins get
  // the clickable stats — billing sees the same numbers, unlinked.
  // Its own guard: Next renders this page alongside the layout, so without it
  // anyone else (a provider, the front desk) ran these cross-clinic queries
  // and logged a view here before the layout's redirect.
  const session = await requireAdmin();
  const canDrillDown = isSuperAdmin(session);
  const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const [clinicCount, activePatients, inactivePatients, chargeAgg, activeSubs, failed30d] = await Promise.all([
    prisma.clinic.count(),
    prisma.customer.count({ where: { clinicId: { not: null }, isActive: true } }),
    prisma.customer.count({ where: { clinicId: { not: null }, isActive: false } }),
    prisma.charge.aggregate({
      where: { clinicId: { not: null }, status: { in: ["paid", "pending", "refunded"] } },
      _sum: { amountCents: true, refundedCents: true },
      _count: true,
    }),
    prisma.subscription.count({ where: { status: "active", clinicId: { not: null } } }),
    prisma.charge.count({
      where: { clinicId: { not: null }, status: "failed", createdAt: { gte: thirtyDaysAgo } },
    }),
  ]);

  const gross = chargeAgg._sum.amountCents ?? 0;
  const refunded = chargeAgg._sum.refundedCents ?? 0;
  const net = gross - refunded;

  await logAudit({
    actorId: session?.user?.id ?? null,
    actorRole: session?.user?.originalRole ?? null,
    action: "ui.admin_overview.view",
    metadata: { activePatients, inactivePatients },
  });

  const stats: {
    label: string;
    value: string;
    alert?: boolean;
    href?: string;
  }[] = [
    { label: "Clinics", value: clinicCount.toLocaleString() },
    // Active and inactive as separate numbers: one combined count (212 in
    // Oct 2026) hid how many patients had actually stopped.
    { label: "Active patients", value: activePatients.toLocaleString() },
    { label: "Inactive patients", value: inactivePatients.toLocaleString() },
    {
      label: "Transactions",
      value: (chargeAgg._count ?? 0).toLocaleString(),
      href: canDrillDown ? "/admin/transactions?days=all" : undefined,
    },
    { label: "Active subscriptions", value: activeSubs.toLocaleString() },
    { label: "Gross processed", value: formatMoneyCents(gross) },
    { label: "Net (after refunds)", value: formatMoneyCents(net) },
    {
      label: "Failed (30d)",
      value: failed30d.toLocaleString(),
      alert: failed30d > 0,
      href: canDrillDown ? "/admin/transactions?status=failed" : undefined,
    },
  ];

  return (
    <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
      {stats.map((s) => {
        const body = (
          <>
            <div className="text-xs text-slate-500">{s.label}</div>
            <div
              className={`mt-1 text-2xl font-semibold ${s.alert ? "text-red-600" : "text-slate-900"}`}
            >
              {s.value}
            </div>
          </>
        );
        return s.href ? (
          <Link
            key={s.label}
            href={s.href}
            className="card-pad hover:border-brand-300 hover:shadow-sm transition"
          >
            {body}
          </Link>
        ) : (
          <div key={s.label} className="card-pad">
            {body}
          </div>
        );
      })}
    </div>
  );
}
