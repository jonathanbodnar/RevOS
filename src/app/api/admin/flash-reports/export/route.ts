import { NextResponse } from "next/server";
import { logAudit } from "@/lib/audit";
import { requireFlashReportsApi } from "@/lib/flash/access";
import { flashReportsCsv, loadFlashReports, parseFlashFilters } from "@/lib/flash/admin";

export const dynamic = "force-dynamic";

/**
 * CSV of consult rows on submitted flash reports (first name + last initial,
 * as on the paper). Super admins and billing only; every export is logged.
 */
export async function GET(req: Request) {
  const g = await requireFlashReportsApi();
  if ("error" in g) return g.error;
  const q = Object.fromEntries(new URL(req.url).searchParams);
  const f = parseFlashFilters(q, new Date());
  const { csv, rows } = flashReportsCsv(await loadFlashReports(f));
  await logAudit({
    actorId: g.session.user.id,
    actorRole: g.session.user.originalRole,
    clinicId: f.clinicId,
    action: "flash_report.export",
    targetType: "FlashReport",
    metadata: { from: f.from, to: f.to, clinicId: f.clinicId, implementorId: f.implementorId, rows },
  });
  return new NextResponse(csv, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="flash-reports-${f.from}-to-${f.to}.csv"`,
      "Cache-Control": "no-store",
    },
  });
}
