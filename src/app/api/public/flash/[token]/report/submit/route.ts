import { NextResponse } from "next/server";
import { submitFlashReport, timeOfDayLabel } from "@/lib/flash/server";
import { bad, clinicCalendar, FlashReportBody, readJson } from "@/lib/flash/route-helpers";
import { linkClinics, linkDayAllowed, linkUser, requireFlashLinkApi } from "@/lib/implementors/flash-link";

export const dynamic = "force-dynamic";

/** An implementor's public link: submit the day's report (as /flash does: call center updates, Slack). */
export async function POST(req: Request, ctx: { params: Promise<{ token: string }> }) {
  const g = await requireFlashLinkApi(req, ctx.params);
  if ("error" in g) return g.error;
  const parsed = FlashReportBody.safeParse(await readJson(req));
  if (!parsed.success) return bad("That report couldn't be read. Reload the page.");
  const clinicId = new URL(req.url).searchParams.get("clinic") ?? "";
  const user = await linkUser(g.link.implementor.id);
  const now = new Date();
  const clinic = (await linkClinics(g.link.implementor.id, [user.id], parsed.data.day)).find((c) => c.id === clinicId);
  if (!clinic) return bad("That clinic isn't on your schedule.", 404);
  const cal = await clinicCalendar(clinic.id, now);
  if (!linkDayAllowed(parsed.data.day, cal.today)) return bad("This link fills in today's report (and yesterday's until it's submitted).");
  const res = await submitFlashReport({
    clinicId: clinic.id,
    userId: user.id,
    implementorId: user.implementorId,
    day: parsed.data.day,
    tz: cal.tz,
    workDays: cal.workDays,
    rows: parsed.data.rows,
    notes: parsed.data.notes,
    now,
    actorRole: "IMPLEMENTOR_LINK",
    clinicName: clinic.name,
    implementorName: user.implementorName,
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
