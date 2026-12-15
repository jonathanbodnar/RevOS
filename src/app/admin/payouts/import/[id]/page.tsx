import Link from "next/link";
import { notFound } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { requireSuperAdmin } from "@/lib/session";
import { logPageView } from "@/lib/page-view";
import { centralDay } from "@/lib/payouts/rules";
import { personName } from "@/lib/payouts/ledger";
import type { ReportRow } from "@/lib/payouts/workbook-server";
import { OpenCustomerLink } from "../../../transactions/open-customer-link";
import { UndoImportButton } from "../import-client";

export const dynamic = "force-dynamic";

const STATUS_BADGE: Record<string, string> = {
  created: "badge-green",
  merged: "badge-indigo",
  matched: "badge-slate",
  skipped: "badge-slate",
  unmatched: "badge-red",
};

/** An import's match report: everything that didn't line up first, each linked to the patient. */
export default async function ImportReportPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ all?: string }> }) {
  const session = await requireSuperAdmin();
  const { id } = await params;
  const { all } = await searchParams;
  if (typeof id !== "string" || !id) notFound();
  const batch = await prisma.paymentImport.findUnique({ where: { id }, include: { clinic: { select: { id: true, name: true } } } });
  if (!batch) notFound();
  const report = JSON.parse(batch.reportJson || "[]") as ReportRow[];
  const order: Record<string, number> = { unmatched: 0, created: 1, merged: 2, skipped: 3, matched: 4 };
  const rows = report.filter((r) => all === "1" || r.status !== "matched").sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9) || a.row - b.row);
  const ids = [...new Set(rows.flatMap((r) => (r.customerId ? [r.customerId] : [])))];
  const customers = await prisma.customer.findMany({ where: { id: { in: ids } }, select: { id: true, firstName: true, lastName: true, email: true, clinicId: true } });
  const byId = new Map(customers.map((c) => [c.id, c]));
  await logPageView(session, "ui.admin_payout_import_report.view", { targetType: "PaymentImport", targetId: batch.id, clinicId: batch.clinicId }, { rows: report.length, status: batch.status, all: all === "1" });

  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div>
          <Link href="/admin/payouts/import" className="text-sm text-slate-500 hover:text-slate-700">
            ← Imports
          </Link>
          <h2 className="text-xl font-semibold text-slate-900 mt-1">
            {batch.clinic.name} · {batch.fileName ?? "workbook"}
          </h2>
          <p className="text-sm text-slate-500 mt-0.5">
            Imported {centralDay(batch.createdAt)}
            {batch.status === "undone" ? ` · undone ${batch.undoneAt ? centralDay(batch.undoneAt) : ""}` : ""} ·{" "}
            <Link href={all === "1" ? `/admin/payouts/import/${batch.id}` : `/admin/payouts/import/${batch.id}?all=1`} className="text-brand-600 hover:underline">
              {all === "1" ? "Hide matched rows" : "Show matched rows too"}
            </Link>
          </p>
        </div>
        {batch.status === "applied" && <UndoImportButton id={batch.id} />}
      </div>
      <div className="card overflow-hidden">
        <div className="overflow-x-auto">
          <table className="table">
            <thead>
              <tr>
                <th>Tab · row</th>
                <th>Result</th>
                <th>Patient</th>
                <th>What</th>
                <th>Detail</th>
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 && (
                <tr>
                  <td colSpan={5} className="text-center text-slate-500 py-6">
                    Everything lined up.
                  </td>
                </tr>
              )}
              {rows.map((r, i) => {
                const c = r.customerId ? byId.get(r.customerId) : null;
                return (
                  <tr key={i}>
                    <td className="text-slate-500 whitespace-nowrap">
                      {r.sheet} · {r.row || "—"}
                    </td>
                    <td>
                      <span className={STATUS_BADGE[r.status] ?? "badge-slate"}>{r.status}</span>
                    </td>
                    <td>
                      {c ? (
                        <OpenCustomerLink customerId={c.id} clinicId={c.clinicId ?? batch.clinicId} customerClinicId={c.clinicId} name={personName(c) ?? "Unnamed"} clinics={[]} />
                      ) : r.name ? (
                        <span className="text-slate-700">{r.name} <span className="text-xs text-slate-400">(workbook)</span></span>
                      ) : (
                        <span className="text-slate-400">—</span>
                      )}
                    </td>
                    <td className="text-slate-900">{r.what}</td>
                    <td className="text-slate-600 text-sm">{r.detail}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
