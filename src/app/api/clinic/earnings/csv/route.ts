import { NextResponse } from "next/server";
import { requireClinicAdminApi } from "@/lib/api-guard";
import { logAudit } from "@/lib/audit";
import { clinicLines } from "@/lib/payouts/ledger";
import { earningsCsv, earningsRange, isEarningsPreset } from "@/lib/clinic-api/shape";

export const dynamic = "force-dynamic";

/** GET ?p=mtd|last_month|ytd|all: the active clinic's earnings lines as CSV (clinic admins). */
export async function GET(req: Request) {
  const guard = await requireClinicAdminApi();
  if ("error" in guard) return guard.error;
  const { session, clinicId } = guard;
  const p = new URL(req.url).searchParams.get("p");
  const preset = isEarningsPreset(p) ? p : "mtd";
  const range = earningsRange(preset);
  const { lines } = await clinicLines(clinicId, range.window);
  await logAudit({
    actorId: session.user.id,
    actorRole: session.user.originalRole,
    clinicId,
    action: "clinic_earnings.csv",
    targetType: "Clinic",
    targetId: clinicId,
    metadata: { preset, lines: lines.length },
  });
  return new NextResponse(earningsCsv(lines), {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="earnings-${preset}-${range.last}.csv"`,
      "Cache-Control": "no-store",
    },
  });
}
