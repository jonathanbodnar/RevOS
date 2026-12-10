import { NextResponse } from "next/server";
import { logAudit } from "@/lib/audit";
import { readJsonBody } from "@/lib/call-center/import-server";
import { PushBodySchema } from "@/lib/call-center/sheet-sync";
import { pushRows, recordSheetSyncError, requireSheetSyncApi } from "@/lib/call-center/sheet-sync-server";

export const dynamic = "force-dynamic";

/**
 * Rows the sheet added or a person edited (≤ 500). Answers with the RevOS ID
 * for each row so the script can write it into the row's hidden cell.
 */
export async function POST(req: Request) {
  const auth = await requireSheetSyncApi(req);
  if ("error" in auth) return auth.error;
  const { sync } = auth;
  const audit = (action: string, metadata: Record<string, unknown>) =>
    logAudit({ actorRole: "SHEET_SYNC", clinicId: sync.clinicId, action, targetType: "ClinicSheetSync", targetId: sync.id, metadata });

  const raw = await readJsonBody(req);
  const parsed = raw.ok ? PushBodySchema.safeParse(raw.value) : null;
  if (!raw.ok || !parsed?.success) {
    const status = raw.ok ? 400 : raw.status;
    const error = raw.ok ? "RevOS couldn't read what the sheet sent. Copy the latest script from RevOS into the sheet." : raw.error;
    await recordSheetSyncError(sync.id, error);
    await audit("sheet_sync.push_rejected", { status });
    return NextResponse.json({ error }, { status });
  }

  try {
    const { rows, counts, importId } = await pushRows({ sync, body: parsed.data });
    await audit("sheet_sync.push", { ...counts, importId, via: parsed.data.via ?? null });
    return NextResponse.json({ rows, counts }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    console.error("[sheet-sync] push failed", sync.id, e);
    const error = "RevOS couldn't save the sheet's rows. The next sync tries again.";
    await recordSheetSyncError(sync.id, error);
    await audit("sheet_sync.push_failed", { rows: parsed.data.rows.length });
    return NextResponse.json({ error }, { status: 500 });
  }
}
