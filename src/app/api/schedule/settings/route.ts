import { NextResponse } from "next/server";
import { logAudit } from "@/lib/audit";
import { requireScheduleAdminApi } from "@/lib/schedule/access";
import { loadScheduleSettings, saveScheduleSettings, ScheduleSettingsSchema } from "@/lib/schedule/settings";

export const dynamic = "force-dynamic";

/** Schedule, booking and check settings (super admins). */
export async function GET() {
  const r = await requireScheduleAdminApi();
  if ("error" in r) return r.error;
  return NextResponse.json({ data: await loadScheduleSettings() });
}

export async function POST(req: Request) {
  const r = await requireScheduleAdminApi();
  if ("error" in r) return r.error;
  const parsed = ScheduleSettingsSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "One of the numbers is out of range." }, { status: 400 });
  const saved = await saveScheduleSettings(parsed.data, r.session.user.id);
  await logAudit({
    actorId: r.session.user.id,
    actorRole: r.session.user.originalRole,
    action: "schedule_settings.update",
    targetType: "ScheduleSettings",
    targetId: "default",
    metadata: saved,
  });
  return NextResponse.json({ data: saved });
}
