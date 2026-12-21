import { NextResponse } from "next/server";
import { submitFlashReport, timeOfDayLabel } from "@/lib/flash/server";
import { bad, clinicCalendar, dayAllowed, flashRoute, FlashReportBody, readJson } from "@/lib/flash/route-helpers";
import { flashAccessVia } from "@/lib/flash/access";

export const dynamic = "force-dynamic";

/**
 * "Submit report": save, stamp the time, update the call center's leads and
 * post the numbers to Slack. The last two never fail the submit.
 */
export async function POST(req: Request, ctx: { params: Promise<{ clinicId: string }> }) {
  const r = await flashRoute(ctx.params);
  if ("error" in r) return r.error;
  const parsed = FlashReportBody.safeParse(await readJson(req));
  if (!parsed.success) return bad("That report couldn't be read. Reload the page.");
  const { day, rows, notes } = parsed.data;
  const now = new Date();
  const cal = await clinicCalendar(r.clinic.id, now);
  const via = await flashAccessVia(r.user.id, r.session.user.originalRole, r.clinic.id);
  if (!dayAllowed(day, cal.today, r.session.user.originalRole, via)) return bad("That day can't be filled in here.");

  const res = await submitFlashReport({
    clinicId: r.clinic.id,
    userId: r.user.id,
    implementorId: r.user.implementorId,
    day,
    tz: cal.tz,
    workDays: cal.workDays,
    rows,
    notes,
    now,
    actorRole: r.session.user.originalRole,
    clinicName: r.clinic.name,
    implementorName: r.user.implementorName,
  });
  if (!res.ok) return bad(res.error, res.status, res.problems ? { problems: res.problems } : {});
  return NextResponse.json({
    ok: true,
    reportId: res.reportId,
    submittedAt: res.submittedAt.toISOString(),
    submittedLabel: timeOfDayLabel(res.submittedAt, cal.tz),
    resubmit: res.resubmit,
    leadsUpdated: res.leadSync?.updated ?? 0,
    leadSyncFailed: res.leadSync === null || res.leadSync.failed > 0,
    slack: res.slack?.status ?? "failed",
  });
}
