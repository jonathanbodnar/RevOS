import { NextResponse } from "next/server";
import { payments } from "@/lib/payments";
import { moveOneSubscription } from "@/lib/fortis-migration";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const CUID = /^c[a-z0-9]{20,32}$/;

/**
 * Move ONE subscription from LunarPay to RevOS billing (Fortis), the same as
 * Admin → Fortis move → "Move one subscription", for when no super admin is
 * at a browser. Run from GitHub Actions (.github/workflows/fortis-move-one.yml,
 * workflow_dispatch with the subscription id).
 *
 * `?id=<subscription id>` (required) and `&dryRun=1` to only check it. The move
 * itself checks the amount, frequency and card against LunarPay, refuses a
 * subscription due within 2 hours, cancels it at LunarPay and confirms the
 * cancel before RevOS takes it, and writes its fortis_move.* audit rows
 * (actor role WORKFLOW).
 *
 * Auth: `Authorization: Bearer $CRON_SECRET`; off without CRON_SECRET.
 */
export async function POST(req: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return NextResponse.json({ ok: false, error: "CRON_SECRET is not configured." }, { status: 503 });
  if ((req.headers.get("authorization") ?? "") !== `Bearer ${secret}`) {
    return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  }
  const url = new URL(req.url);
  const id = url.searchParams.get("id") ?? "";
  if (!CUID.test(id)) return NextResponse.json({ ok: false, error: "Pass ?id=<subscription id>." }, { status: 400 });
  if (!payments.configured()) return NextResponse.json({ ok: false, error: "Fortis isn't configured." }, { status: 503 });
  const dryRun = url.searchParams.get("dryRun") === "1";

  const result = await moveOneSubscription(id, { dryRun, actor: { id: null, role: "WORKFLOW" }, minDaysAhead: 2 / 24 });
  const ok = dryRun ? result.outcome === "would_move" : result.outcome === "moved";
  return NextResponse.json({ ok, dryRun, result }, { status: ok ? 200 : 409 });
}
