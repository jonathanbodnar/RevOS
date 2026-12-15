import Link from "next/link";
import { requireSuperAdmin } from "@/lib/session";
import { logPageView } from "@/lib/page-view";
import { prisma } from "@/lib/prisma";
import { shortDay } from "@/lib/churn/vocab";
import { CancelledImport, type PastImport } from "./import-client";

export const dynamic = "force-dynamic";

/**
 * Admin → Cancellations → Import Cancelled tab: bring a clinic's revenue
 * workbook history in as decided cancel requests (src/lib/churn/cancelled-import.ts).
 */
export default async function CancelledImportPage() {
  const session = await requireSuperAdmin();
  const [clinics, imports] = await Promise.all([
    prisma.clinic.findMany({ where: { isActive: true }, orderBy: { name: "asc" }, select: { id: true, name: true } }),
    prisma.cancellationImport.findMany({ orderBy: { createdAt: "desc" }, take: 20 }),
  ]);
  const clinicName = new Map(clinics.map((c) => [c.id, c.name]));
  const past: PastImport[] = imports.map((i) => ({
    id: i.id,
    when: shortDay(i.createdAt),
    clinic: clinicName.get(i.clinicId) ?? "Unknown clinic",
    fileName: i.fileName,
    created: i.created,
    updated: i.updated,
    skipped: i.skipped,
    unmatched: i.unmatched,
    undone: !!i.undoneAt,
  }));

  await logPageView(session, "ui.admin_churn_import.view", null, { imports: past.length });

  return (
    <div className="space-y-4 max-w-4xl">
      <div>
        <Link href="/admin/churn" className="text-xs text-slate-500 hover:underline">
          ← Cancellations
        </Link>
        <h2 className="text-xl font-semibold text-slate-900 mt-1">Import the Cancelled tab</h2>
        <p className="text-sm text-slate-500 mt-0.5">
          Pick a clinic and its program revenue workbook. The file stays in your browser: only the Cancelled tab&apos;s
          name, sale date, down payment, Reason, In writing? and Accounting columns are sent. You&apos;ll see a preview
          before anything is saved, re-importing an updated workbook only adds what&apos;s new, and an import can be undone.
        </p>
      </div>
      <CancelledImport clinics={clinics} past={past} />
    </div>
  );
}
