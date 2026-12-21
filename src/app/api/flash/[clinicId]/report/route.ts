import { NextResponse } from "next/server";
import { logSaveThrottled, saveFlashReport } from "@/lib/flash/server";
import { bad, clinicCalendar, dayAllowed, flashRoute, FlashReportBody, readJson } from "@/lib/flash/route-helpers";
import { flashAccessVia } from "@/lib/flash/access";

export const dynamic = "force-dynamic";

/** Autosave: the whole report (rows and notes). Logged at most every 10 minutes per report. */
export async function PUT(req: Request, ctx: { params: Promise<{ clinicId: string }> }) {
  const r = await flashRoute(ctx.params);
  if ("error" in r) return r.error;
  const parsed = FlashReportBody.safeParse(await readJson(req));
  if (!parsed.success) return bad("That report couldn't be read. Reload the page.");
  const { day, rows, notes } = parsed.data;
  const now = new Date();
  const cal = await clinicCalendar(r.clinic.id, now);
  const via = await flashAccessVia(r.user.id, r.session.user.originalRole, r.clinic.id);
  if (!dayAllowed(day, cal.today, r.session.user.originalRole, via)) return bad("That day can't be filled in here.");

  const res = await saveFlashReport({
    clinicId: r.clinic.id,
    userId: r.user.id,
    implementorId: r.user.implementorId,
    day,
    tz: cal.tz,
    rows,
    notes,
    now,
  });
  if (!res.ok) return bad(res.error, res.status);
  await logSaveThrottled({
    actorId: r.user.id,
    actorRole: r.session.user.originalRole,
    clinicId: r.clinic.id,
    reportId: res.reportId,
    day,
    created: res.created,
    rows: res.rows,
    now,
  });
  return NextResponse.json({ ok: true, reportId: res.reportId, savedAt: now.toISOString() });
}
