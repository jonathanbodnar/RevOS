import { NextResponse } from "next/server";
import { logAudit } from "@/lib/audit";
import { runBilling } from "@/lib/billing";
import { billingRunTexts } from "@/lib/flows/billing-texts";
import { afterResponse } from "@/lib/flows/send";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * Daily billing (GitHub Actions, .github/workflows/billing-cron.yml): charges
 * every Fortis subscription period and installment that's due. See
 * src/lib/billing.ts for the never-twice rule.
 *
 * `?dryRun=1` lists what's due without charging anything.
 *
 * Auth: `Authorization: Bearer $CRON_SECRET`. Without CRON_SECRET the route is
 * off, so production never has an unauthenticated billing endpoint.
 */
export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    return NextResponse.json(
      { ok: false, error: "CRON_SECRET is not configured; cron disabled." },
      { status: 503 },
    );
  }
  const auth = req.headers.get("authorization") ?? "";
  if (auth !== `Bearer ${secret}`) {
    return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  }
  const dryRun = new URL(req.url).searchParams.get("dryRun") === "1";

  const summary = await runBilling({ dryRun });
  // Receipts and card-declined texts (src/lib/flows/) go after the response,
  // so this request keeps billing's own time budget; they only read its
  // results and never fail the run ("deferred" here; counts in tests).
  const results = summary.results;
  const texts = dryRun ? null : await afterResponse("billing run texts", () => billingRunTexts(results));

  await logAudit({
    actorId: null,
    actorRole: "CRON",
    clinicId: null,
    action: dryRun ? "billing.cron.dry_run" : "billing.cron",
    targetType: "Billing",
    targetId: "ALL",
    metadata: {
      due: summary.due,
      counts: summary.counts,
      unknownAttempts: summary.unknownAttempts.length,
      stoppedForConfig: summary.stoppedForConfig ?? null,
      texts,
    },
  });

  // Not ok when Fortis refused the run or a charge, or an answer never came
  // back, so the workflow run fails (and emails) and someone looks.
  const ok = !summary.stoppedForConfig && summary.unknownAttempts.length === 0 && summary.counts.rejected === 0;
  return NextResponse.json({ ok, ...summary, texts });
}
