import { NextResponse } from "next/server";
import { logAudit } from "@/lib/audit";
import { runFlows } from "@/lib/flows/run";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

/**
 * The automated flows (src/lib/flows/), hourly from GitHub Actions
 * (.github/workflows/flows-cron.yml): renewal reminders, card requests for
 * Push patients, and win-back. Each call works for about 50 seconds and says
 * `more` when there's work left; the workflow calls again.
 *
 * Auth: `Authorization: Bearer $CRON_SECRET`, like the other crons; off when
 * CRON_SECRET isn't set.
 */
export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    return NextResponse.json({ ok: false, error: "CRON_SECRET is not configured; cron disabled." }, { status: 503 });
  }
  if ((req.headers.get("authorization") ?? "") !== `Bearer ${secret}`) {
    return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  }
  const result = await runFlows();
  await logAudit({
    actorRole: "CRON",
    action: "flows.cron",
    targetType: "Flows",
    targetId: "ALL",
    metadata: {
      precharge: result.precharge,
      cardRequests: result.cardRequests,
      winBack: result.winBack,
      more: result.more,
    },
  });
  return NextResponse.json({ ok: true, ...result });
}
