import { NextResponse } from "next/server";
import { EVENING_REPORTS, runEveningReport, type EveningReportKind } from "@/lib/evening-reports";

export const dynamic = "force-dynamic";
export const maxDuration = 90;

/**
 * The evening Slack reports (src/lib/evening-reports.ts): 6 PM Central the
 * implementors' daily flash consults, 7 PM the call center's daily flash
 * calls. Each goes once a day from its hour, so the workflow can call this
 * every hour around then. Auth: `Authorization: Bearer $CRON_SECRET`.
 */
export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return NextResponse.json({ ok: false, error: "CRON_SECRET is not configured; cron disabled." }, { status: 503 });
  if ((req.headers.get("authorization") ?? "") !== `Bearer ${secret}`) return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  const now = new Date();
  const results = [];
  for (const kind of Object.keys(EVENING_REPORTS) as EveningReportKind[]) results.push(await runEveningReport(kind, now));
  // A Slack refusal fails the workflow run, so someone hears about it.
  const ok = results.every((r) => r.sent || !!r.skipped);
  return NextResponse.json({ ok, results }, { status: ok ? 200 : 502 });
}
