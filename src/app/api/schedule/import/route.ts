import { NextResponse } from "next/server";
import { readJsonBody } from "@/lib/call-center/import-server";
import { requireScheduleAdminApi } from "@/lib/schedule/access";
import { importSchedule, ScheduleImportSchema } from "@/lib/schedule/team-server";

export const dynamic = "force-dynamic";

/**
 * Import the team's schedule sheet (super admins). `dryRun: true` previews
 * it; nothing is saved. The sheet holds staff names and days, no patient data.
 */
export async function POST(req: Request) {
  const r = await requireScheduleAdminApi();
  if ("error" in r) return r.error;
  const body = await readJsonBody(req, 4 * 1024 * 1024);
  if (!body.ok) {
    const error = body.status === 413 ? "This schedule is too big to import at once (over 4 MB). Split it into smaller sheets." : body.error;
    return NextResponse.json({ error }, { status: body.status });
  }
  const parsed = ScheduleImportSchema.safeParse(body.value);
  if (!parsed.success) return NextResponse.json({ error: "Invalid input" }, { status: 400 });
  const res = await importSchedule(parsed.data, { id: r.session.user.id, role: r.session.user.originalRole });
  if (!res.ok) return NextResponse.json({ error: res.error }, { status: 400 });
  return NextResponse.json({ data: res.result });
}
