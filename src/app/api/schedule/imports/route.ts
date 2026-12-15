import { NextResponse } from "next/server";
import { requireScheduleAdminApi } from "@/lib/schedule/access";
import { listSheetImports } from "@/lib/schedule/sheet-import-server";

export const dynamic = "force-dynamic";

/** Past team schedule imports (super admins). */
export async function GET() {
  const r = await requireScheduleAdminApi();
  if ("error" in r) return r.error;
  return NextResponse.json({ data: await listSheetImports({ clinicId: null, kinds: ["team_schedule"] }) });
}
