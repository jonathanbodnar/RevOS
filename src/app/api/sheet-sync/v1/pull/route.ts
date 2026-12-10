import { NextResponse } from "next/server";
import { logAudit } from "@/lib/audit";
import { pullLeads, pullLimit, recordSheetSyncError, requireSheetSyncApi } from "@/lib/call-center/sheet-sync-server";

export const dynamic = "force-dynamic";

/**
 * Leads the desk changed since the sheet's cursor (`?since=`), oldest first,
 * up to `?limit=` (default 500, at most 1,000). The script keeps calling with
 * `next` while `more` is true.
 */
export async function GET(req: Request) {
  const auth = await requireSheetSyncApi(req);
  if ("error" in auth) return auth.error;
  const { sync } = auth;
  const url = new URL(req.url);
  const since = url.searchParams.get("since");
  const via = url.searchParams.get("via");
  const audit = (action: string, metadata: Record<string, unknown>) =>
    logAudit({ actorRole: "SHEET_SYNC", clinicId: sync.clinicId, action, targetType: "ClinicSheetSync", targetId: sync.id, metadata });
  try {
    const page = await pullLeads({ sync, since, limit: pullLimit(url.searchParams.get("limit")) });
    await audit("sheet_sync.pull", {
      leads: page.leads.length,
      notes: page.leads.reduce((n, l) => n + l.newNotes.length, 0),
      more: page.more,
      fromStart: !since,
      via: via === "manual" || via === "auto" ? via : null,
    });
    return NextResponse.json(page, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    console.error("[sheet-sync] pull failed", sync.id, e);
    const error = "RevOS couldn't send the desk's changes. The next sync tries again.";
    await recordSheetSyncError(sync.id, error);
    await audit("sheet_sync.pull_failed", { fromStart: !since });
    return NextResponse.json({ error }, { status: 500 });
  }
}
