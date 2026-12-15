import { NextResponse } from "next/server";
import { logAudit } from "@/lib/audit";
import { runInactivePass } from "@/lib/churn/inactive";
import { runAnomalyChecks } from "@/lib/anomalies/run";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Nightly churn work (.github/workflows/churn-cron.yml), one step per call so
 * each stays well under Cloudflare's 100-second limit:
 *  - ?step=inactive: patients whose plans have all ended go inactive, and ones
 *    RevOS marked inactive who have a plan again go active (src/lib/churn/inactive).
 *    Says `more` when its time budget ran out; the workflow calls again.
 *  - ?step=anomalies: run every anomaly check (src/lib/anomalies).
 * Same auth as the other crons: `Authorization: Bearer $CRON_SECRET`.
 */
export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    return NextResponse.json({ ok: false, error: "CRON_SECRET is not configured; cron disabled." }, { status: 503 });
  }
  if ((req.headers.get("authorization") ?? "") !== `Bearer ${secret}`) {
    return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  }
  const step = new URL(req.url).searchParams.get("step");
  const now = new Date();

  if (step === "inactive") {
    const summary = await runInactivePass({ now, timeBudgetMs: 45_000 });
    await logAudit({ actorId: null, actorRole: "CRON", action: "churn.cron.inactive", metadata: { ...summary } });
    return NextResponse.json({ ok: true, step, ...summary });
  }
  if (step === "anomalies") {
    const summary = await runAnomalyChecks(now);
    await logAudit({ actorId: null, actorRole: "CRON", action: "churn.cron.anomalies", metadata: { ...summary } });
    // A failed or unrun check fails the workflow, so someone hears about it.
    return NextResponse.json({ ok: summary.failed.length === 0 && summary.notRun.length === 0, step, ...summary });
  }
  return NextResponse.json({ ok: false, error: "step must be inactive or anomalies" }, { status: 400 });
}
