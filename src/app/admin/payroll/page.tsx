import Link from "next/link";
import { prisma } from "@/lib/prisma";
import { requireAdmin } from "@/lib/session";
import { logPageView } from "@/lib/page-view";
import { formatMoneyCents } from "@/lib/format";
import { centralDay, dayOf, payrollPeriodFor } from "@/lib/payouts/rules";
import { NewPayrollForm } from "./payroll-client";

export const dynamic = "force-dynamic";

/** Implementor payroll on the 1st and 15th: commission per sale plus bonuses. */
export default async function PayrollPage() {
  const session = await requireAdmin();
  const runs = await prisma.payrollRun.findMany({
    orderBy: [{ periodEnd: "desc" }],
    take: 50,
    include: { _count: { select: { lines: true } } },
  });
  const defaults = payrollPeriodFor(centralDay(new Date()));
  await logPageView(session, "ui.admin_payroll.view", null, { runs: runs.length, drafts: runs.filter((r) => r.status === "draft").length });

  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div>
          <h2 className="text-xl font-semibold text-slate-900">Implementor payroll</h2>
          <p className="text-sm text-slate-500 mt-0.5 max-w-2xl">
            Paid on the 1st and 15th: each implementor&apos;s commission on the sales in the pay period (their commission on
            Implementors, $140 by default), plus any bonuses you add. A sale&apos;s commission is on one run only. Marking a run
            paid records it; pay the implementors yourself.
          </p>
        </div>
        <Link href="/admin/payouts" className="btn-secondary text-sm">
          Clinic payouts
        </Link>
      </div>

      <div className="card-pad space-y-3">
        <h3 className="text-sm font-semibold text-slate-900">New payroll run</h3>
        <NewPayrollForm defaults={{ first: defaults.first, last: defaults.last, payDate: defaults.payDate }} />
      </div>

      <div className="card overflow-hidden">
        <table className="table">
          <thead>
            <tr>
              <th>Pay date</th>
              <th>Sales from</th>
              <th>Status</th>
              <th className="text-right">Lines</th>
              <th className="text-right pr-5">Total</th>
            </tr>
          </thead>
          <tbody>
            {runs.length === 0 && (
              <tr>
                <td colSpan={5} className="text-center text-slate-500 py-6">
                  No payroll runs yet.
                </td>
              </tr>
            )}
            {runs.map((r) => (
              <tr key={r.id}>
                <td>
                  <Link href={`/admin/payroll/${r.id}`} className="text-brand-600 hover:underline">
                    {dayOf(r.payDate)}
                  </Link>
                </td>
                <td className="text-slate-600">
                  {dayOf(r.periodStart)} – {dayOf(r.periodEnd)}
                </td>
                <td>
                  <span className={r.status === "paid" ? "badge-green" : "badge-yellow"}>{r.status}</span>
                </td>
                <td className="text-right tabular-nums text-slate-600">{r._count.lines}</td>
                <td className="text-right tabular-nums font-medium pr-5">{formatMoneyCents(r.totalCents)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
