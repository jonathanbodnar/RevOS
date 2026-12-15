import { NextResponse } from "next/server";
import { requireSuperAdminApi } from "@/lib/api-guard";
import { logAudit } from "@/lib/audit";
import { runAnomalyChecks } from "@/lib/anomalies/run";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** "Run checks now" on Admin → Anomalies (the same run as the nightly one). */
export async function POST() {
  const guard = await requireSuperAdminApi();
  if ("error" in guard) return guard.error;
  const summary = await runAnomalyChecks(new Date());
  await logAudit({
    actorId: guard.session.user.id,
    actorRole: guard.session.user.originalRole,
    action: "anomaly.run",
    metadata: { ...summary, via: "page" },
  });
  return NextResponse.json({ ok: summary.failed.length === 0 && summary.notRun.length === 0, ...summary });
}
