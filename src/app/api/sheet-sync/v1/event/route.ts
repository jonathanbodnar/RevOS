import { NextResponse } from "next/server";
import { logAudit } from "@/lib/audit";
import { readJsonBody } from "@/lib/call-center/import-server";
import { ScriptEventSchema } from "@/lib/call-center/sheet-sync";
import { requireSheetSyncApi } from "@/lib/call-center/sheet-sync-server";

export const dynamic = "force-dynamic";

/**
 * Which RevOS menu item someone used in the sheet, or what failed there
 * (`ui.sheet_sync.script_<action>`). Ids and short codes only.
 */
export async function POST(req: Request) {
  const auth = await requireSheetSyncApi(req);
  if ("error" in auth) return auth.error;
  const raw = await readJsonBody(req, 2 * 1024);
  const parsed = raw.ok ? ScriptEventSchema.safeParse(raw.value) : null;
  if (!parsed?.success) return NextResponse.json({ error: "Unknown event." }, { status: 400 });
  await logAudit({
    actorRole: "SHEET_SYNC",
    clinicId: auth.sync.clinicId,
    action: `ui.sheet_sync.script_${parsed.data.action}`,
    targetType: "ClinicSheetSync",
    targetId: auth.sync.id,
    metadata: parsed.data.detail ? { detail: parsed.data.detail } : {},
  });
  return NextResponse.json({ ok: true });
}
