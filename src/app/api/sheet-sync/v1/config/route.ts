import { NextResponse } from "next/server";
import { logAudit } from "@/lib/audit";
import { loadRules } from "@/lib/call-center/access";
import { requireSheetSyncApi } from "@/lib/call-center/sheet-sync-server";
import { SHEET_STATUSES } from "@/lib/call-center/status-text";

export const dynamic = "force-dynamic";

/**
 * The sheet's settings: clinic name, status words (the Status dropdown) and
 * the clinic's time zone. The script calls this on Connect and before setting
 * up the Status column.
 */
export async function GET(req: Request) {
  const auth = await requireSheetSyncApi(req);
  if ("error" in auth) return auth.error;
  const { sync, clinic } = auth;
  const rules = await loadRules(sync.clinicId);
  await logAudit({
    actorRole: "SHEET_SYNC",
    clinicId: sync.clinicId,
    action: "sheet_sync.config",
    targetType: "ClinicSheetSync",
    targetId: sync.id,
    metadata: { style: sync.style },
  });
  return NextResponse.json(
    { clinicName: clinic.name, style: sync.style, statuses: SHEET_STATUSES[sync.style], timezone: rules.timezone },
    { headers: { "Cache-Control": "no-store" } },
  );
}
