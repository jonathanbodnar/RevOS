import { NextResponse } from "next/server";
import { accessibleClinics, requireCallDirectorApi } from "@/lib/call-center/access";
import { buildTeamReport, teamReportText } from "@/lib/call-center/team-server";

export const dynamic = "force-dynamic";

/** The Team report for the director's clinics (`?day=YYYY-MM-DD`). */
export async function GET(req: Request) {
  const r = await requireCallDirectorApi();
  if ("error" in r) return r.error;
  const day = new URL(req.url).searchParams.get("day");
  const report = await buildTeamReport({ clinics: await accessibleClinics(r.session), now: new Date(), dayParam: day });
  return NextResponse.json({ data: { ...report, text: teamReportText(report) } });
}
