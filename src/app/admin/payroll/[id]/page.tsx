import Link from "next/link";
import { notFound } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { requireAdmin } from "@/lib/session";
import { logPageView } from "@/lib/page-view";
import { formatMoneyCents } from "@/lib/format";
import { csvEsc, csvMoney } from "@/lib/csv";
import { centralDay, dayOf } from "@/lib/payouts/rules";
import { personName } from "@/lib/payouts/ledger";
import { TrackedCsvButton } from "@/components/tracked-csv-button";
import { PayrollActions, RemoveBonusButton } from "../payroll-client";

export const dynamic = "force-dynamic";

/** One payroll run, by implementor: each sale's commission and the bonuses. */
export default async function PayrollRunPage({ params }: { params: Promise<{ id: string }> }) {
  const session = await requireAdmin();
  const { id } = await params;
  if (typeof id !== "string" || !id) notFound();
  const run = await prisma.payrollRun.findUnique({
    where: { id },
    include: { lines: { orderBy: [{ implementorName: "asc" }, { occurredOn: "asc" }] } },
  });
  if (!run) notFound();
  const customerIds = [...new Set(run.lines.flatMap((l) => (l.customerId ? [l.customerId] : [])))];
  const clinicIds = [...new Set(run.lines.flatMap((l) => (l.clinicId ? [l.clinicId] : [])))];
  const [customers, clinics, implementors] = await Promise.all([
    prisma.customer.findMany({ where: { id: { in: customerIds } }, select: { id: true, firstName: true, lastName: true, email: true } }),
    prisma.clinic.findMany({ where: { id: { in: clinicIds } }, select: { id: true, name: true } }),
    prisma.implementor.findMany({ where: { isActive: true }, orderBy: { name: "asc" }, select: { id: true, name: true } }),
  ]);
  const customerName = new Map(customers.map((c) => [c.id, personName(c)]));
  const clinicName = new Map(clinics.map((c) => [c.id, c.name]));
  const byImplementor = new Map<string, typeof run.lines>();
  for (const l of run.lines) byImplementor.set(l.implementorName, [...(byImplementor.get(l.implementorName) ?? []), l]);

  await logPageView(session, "ui.admin_payroll_run.view", { targetType: "PayrollRun", targetId: run.id }, {
    status: run.status,
    lines: run.lines.length,
    implementors: byImplementor.size,
    totalCents: run.totalCents,
  });

  const csv = [
    `Payroll,${dayOf(run.payDate)},${dayOf(run.periodStart)} – ${dayOf(run.periodEnd)},${run.status}`,
    "",
    "Implementor,Kind,Date,Patient,Clinic,Note,Amount",
    ...run.lines.map((l) =>
      [
        csvEsc(l.implementorName),
        l.kind,
        centralDay(l.occurredOn),
        csvEsc(l.customerId ? customerName.get(l.customerId) ?? "" : ""),
        csvEsc(l.clinicId ? clinicName.get(l.clinicId) ?? "" : ""),
        csvEsc(l.note ?? ""),
        csvMoney(l.amountCents),
      ].join(","),
    ),
    "",
    "Implementor,Total",
    ...[...byImplementor.entries()].map(([name, lines]) => `${csvEsc(name)},${csvMoney(lines.reduce((s, l) => s + l.amountCents, 0))}`),
  ].join("\n");

  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div>
          <Link href="/admin/payroll" className="text-sm text-slate-500 hover:text-slate-700">
            ← Payroll
          </Link>
          <h2 className="text-xl font-semibold text-slate-900 mt-1">Payroll for {dayOf(run.payDate)}</h2>
          <p className="text-sm text-slate-500 mt-0.5">
            Sales {dayOf(run.periodStart)} – {dayOf(run.periodEnd)} · {run.status === "paid" ? `paid${run.paidAt ? ` ${centralDay(run.paidAt)}` : ""}` : "draft"} ·{" "}
            <span className="font-medium text-slate-700">{formatMoneyCents(run.totalCents)}</span>
          </p>
        </div>
        <TrackedCsvButton csv={csv} filename={`payroll-${dayOf(run.payDate)}.csv`} what="payroll_run" />
      </div>

      <PayrollActions runId={run.id} status={run.status} totalCents={run.totalCents} implementors={implementors} canReopen={session.user.originalRole === "SUPER_ADMIN"} />

      {byImplementor.size === 0 && <div className="card-pad text-sm text-slate-500">No sales with an implementor in this period yet.</div>}
      {[...byImplementor.entries()].map(([name, lines]) => (
        <div key={name} className="card overflow-hidden">
          <div className="px-5 py-3 border-b border-line flex items-center justify-between">
            <h3 className="text-sm font-semibold text-slate-900">{name}</h3>
            <span className="text-sm font-semibold tabular-nums">{formatMoneyCents(lines.reduce((s, l) => s + l.amountCents, 0))}</span>
          </div>
          <table className="table">
            <thead>
              <tr>
                <th>Date</th>
                <th>What</th>
                <th>Patient</th>
                <th>Clinic</th>
                <th className="text-right pr-5">Amount</th>
              </tr>
            </thead>
            <tbody>
              {lines.map((l) => (
                <tr key={l.id}>
                  <td className="text-slate-600">{centralDay(l.occurredOn)}</td>
                  <td>
                    {l.kind === "bonus" ? (
                      <span>
                        <span className="badge-purple">bonus</span>
                        {l.note && <span className="text-xs text-slate-500"> · {l.note}</span>}
                      </span>
                    ) : (
                      <span className="badge-green">commission</span>
                    )}
                  </td>
                  <td>{l.customerId ? customerName.get(l.customerId) ?? "—" : "—"}</td>
                  <td className="text-slate-600">{l.clinicId ? clinicName.get(l.clinicId) ?? "—" : "—"}</td>
                  <td className="text-right tabular-nums pr-5">
                    {formatMoneyCents(l.amountCents)}
                    {l.kind === "bonus" && run.status === "draft" && <RemoveBonusButton runId={run.id} lineId={l.id} />}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ))}
    </div>
  );
}
