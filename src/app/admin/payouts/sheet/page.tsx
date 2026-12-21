import Link from "next/link";
import { requireAdmin } from "@/lib/session";
import { logPageView } from "@/lib/page-view";
import { prisma } from "@/lib/prisma";
import { SheetClient } from "./sheet-client";

export const dynamic = "force-dynamic";

/**
 * Admin → Payouts → Sheet: one clinic's month as a spreadsheet. RevOS's own
 * numbers per payment (read-only), plus the columns and rows Lisa adds, which
 * flow into payout runs and Reports (src/lib/payouts/sheet-server.ts).
 */
export default async function PayoutSheetPage({ searchParams }: { searchParams: Promise<{ clinicId?: string; month?: string }> }) {
  const session = await requireAdmin();
  const sp = await searchParams;
  const clinics = await prisma.clinic.findMany({ where: { isActive: true }, select: { id: true, name: true }, orderBy: { name: "asc" } });
  const thisMonth = new Date().toLocaleDateString("en-CA", { timeZone: "America/Chicago" }).slice(0, 7);
  const clinicId = clinics.some((c) => c.id === sp.clinicId) ? sp.clinicId! : clinics[0]?.id ?? "";
  const month = typeof sp.month === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(sp.month) ? sp.month : thisMonth;
  await logPageView(session, "ui.admin_payout_sheet.view", clinicId ? { targetType: "Clinic", targetId: clinicId, clinicId } : null, { month });
  return (
    <div className="space-y-4">
      <div>
        <Link href="/admin/payouts" className="text-sm text-indigo-700 underline">
          ← Payouts
        </Link>
        <h1 className="mt-2 text-xl font-semibold text-slate-900">Payouts sheet</h1>
        <p className="text-sm text-slate-500">
          Every payment of the month with RevOS&apos;s numbers (grey: they come from the payments). Add your own columns and rows: a
          row is money owed to the clinic (+) or by it (−), and a money column can add to or take from what&apos;s due. Both are paid
          by the next payout run, and the columns you pick show in Reports.
        </p>
      </div>
      <SheetClient clinics={clinics} clinicId={clinicId} month={month} />
    </div>
  );
}
