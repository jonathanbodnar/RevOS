import { NextResponse } from "next/server";
import { logSaveThrottled, saveFlashReport } from "@/lib/flash/server";
import { bad, clinicCalendar, FlashReportBody, readJson } from "@/lib/flash/route-helpers";
import { linkClinics, linkDayAllowed, linkUser, requireFlashLinkApi } from "@/lib/implementors/flash-link";

export const dynamic = "force-dynamic";

/**
 * An implementor's public link (/f/<token>): autosave the day's flash report
 * (`?clinic=` one of the clinics the link may file for; today or yesterday).
 * Filed as the implementor's login (src/lib/implementors/flash-link.ts).
 */
export async function PUT(req: Request, ctx: { params: Promise<{ token: string }> }) {
  const g = await requireFlashLinkApi(req, ctx.params);
  if ("error" in g) return g.error;
  const parsed = FlashReportBody.safeParse(await readJson(req));
  if (!parsed.success) return bad("That report couldn't be read. Reload the page.");
  const clinicId = new URL(req.url).searchParams.get("clinic") ?? "";
  const user = await linkUser(g.link.implementor.id);
  const now = new Date();
  const clinics = await linkClinics(g.link.implementor.id, [user.id], parsed.data.day);
  const clinic = clinics.find((c) => c.id === clinicId);
  if (!clinic) return bad("That clinic isn't on your schedule.", 404);
  const cal = await clinicCalendar(clinic.id, now);
  if (!linkDayAllowed(parsed.data.day, cal.today)) return bad("This link fills in today's report (and yesterday's until it's submitted).");
  const res = await saveFlashReport({
    clinicId: clinic.id,
    userId: user.id,
    implementorId: user.implementorId,
    day: parsed.data.day,
    tz: cal.tz,
    rows: parsed.data.rows,
    notes: parsed.data.notes,
    now,
  });
  if (!res.ok) return bad(res.error, res.status);
  await logSaveThrottled({ actorId: user.id, actorRole: "IMPLEMENTOR_LINK", clinicId: clinic.id, reportId: res.reportId, day: parsed.data.day, created: res.created, rows: res.rows, now });
  return NextResponse.json({ ok: true, reportId: res.reportId, savedAt: now.toISOString() });
}
