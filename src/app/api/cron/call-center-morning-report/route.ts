import { NextResponse } from "next/server";
import { runMorningReport } from "@/lib/call-center/morning-report";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

/**
 * The call center's morning report to Slack (see morning-report.ts). Same
 * auth as the other crons: `Authorization: Bearer $CRON_SECRET`, disabled
 * when unset. `?force=1` sends again for a day already sent.
 */
export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    return NextResponse.json({ ok: false, error: "CRON_SECRET is not configured; cron disabled." }, { status: 503 });
  }
  if ((req.headers.get("authorization") ?? "") !== `Bearer ${secret}`) {
    return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  }
  const force = new URL(req.url).searchParams.get("force") === "1";
  const result = await runMorningReport(new Date(), { force });
  // A Slack rejection fails the workflow run so someone hears about it.
  const ok = result.sent || !!result.skipped;
  return NextResponse.json({ ok, ...result }, { status: ok ? 200 : 502 });
}
