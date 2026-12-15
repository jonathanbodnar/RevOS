import Link from "next/link";
import { prisma } from "@/lib/prisma";
import { requireSuperAdmin } from "@/lib/session";
import { logPageView } from "@/lib/page-view";
import { centralDay } from "@/lib/payouts/rules";
import { ImportClient, UndoImportButton } from "./import-client";

export const dynamic = "force-dynamic";

/** Import a clinic's program revenue workbook (Members, Payout and Invoices tabs). */
export default async function PayoutImportPage() {
  const session = await requireSuperAdmin();
  const [clinics, imports] = await Promise.all([
    prisma.clinic.findMany({ where: { isActive: true }, orderBy: { name: "asc" }, select: { id: true, name: true } }),
    prisma.paymentImport.findMany({ orderBy: { createdAt: "desc" }, take: 30, include: { clinic: { select: { name: true } } } }),
  ]);
  await logPageView(session, "ui.admin_payout_import.view", null, { imports: imports.length });

  return (
    <div className="space-y-6">
      <div>
        <Link href="/admin/payouts" className="text-sm text-slate-500 hover:text-slate-700">
          ← Payouts
        </Link>
        <h2 className="text-xl font-semibold text-slate-900 mt-1">Import a revenue workbook</h2>
        <p className="text-sm text-slate-500 mt-0.5 max-w-3xl">
          Reads the Members, Payout and Invoices tabs (nothing else leaves your browser). Each sale is matched to the
          patient, their RevOS charge and their $250 plan. Money the clinic collected itself becomes an outside payment
          (or Care Credit), the implementer is credited if nobody is yet, and invoices come across with what was paid.
          Preview first; running it again only adds what&apos;s new, and an import can be undone.
        </p>
      </div>

      <ImportClient clinics={clinics} />

      <div className="card overflow-hidden">
        <div className="px-5 py-3 border-b border-line">
          <h3 className="text-sm font-semibold text-slate-900">Past imports</h3>
        </div>
        <table className="table">
          <thead>
            <tr>
              <th>When</th>
              <th>Clinic</th>
              <th>File</th>
              <th>Result</th>
              <th className="text-right pr-5">·</th>
            </tr>
          </thead>
          <tbody>
            {imports.length === 0 && (
              <tr>
                <td colSpan={5} className="text-center text-slate-500 py-6">
                  Nothing imported yet.
                </td>
              </tr>
            )}
            {imports.map((i) => {
              const s = JSON.parse(i.summaryJson || "{}") as Partial<Record<string, number>>;
              return (
                <tr key={i.id}>
                  <td className="text-slate-600 whitespace-nowrap">{centralDay(i.createdAt)}</td>
                  <td>{i.clinic.name}</td>
                  <td className="text-slate-600">{i.fileName ?? "—"}</td>
                  <td>
                    <Link href={`/admin/payouts/import/${i.id}`} className="text-brand-600 hover:underline">
                      {s.created ?? 0} created · {s.merged ?? 0} merged · {s.unmatched ?? 0} to check
                    </Link>
                    {i.status === "undone" && <span className="badge-slate ml-2">undone</span>}
                  </td>
                  <td className="text-right pr-5">{i.status === "applied" && <UndoImportButton id={i.id} />}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
