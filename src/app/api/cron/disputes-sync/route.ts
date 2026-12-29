import { NextResponse } from "next/server";
import { logAudit } from "@/lib/audit";
import { fortisConfigured } from "@/lib/fortis";
import { syncDisputes, type DisputeSyncResult } from "@/lib/disputes/fortis-sync";

export const dynamic = "force-dynamic";
export const maxDuration = 90;

/**
 * Card disputes from Fortis (src/lib/disputes/fortis-sync.ts): every 6 hours
 * from GitHub Actions (.github/workflows/disputes-sync.yml). Reads Fortis
 * only. Stops starting new work after 50 s (`more`); running again continues.
 * Each run is one disputes.sync audit row. Auth: Bearer CRON_SECRET.
 */
export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return NextResponse.json({ ok: false, error: "CRON_SECRET is not configured; cron disabled." }, { status: 503 });
  if ((req.headers.get("authorization") ?? "") !== `Bearer ${secret}`) return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  if (!fortisConfigured()) return NextResponse.json({ ok: false, error: "Fortis isn't configured." }, { status: 503 });
  let result: DisputeSyncResult | null = null;
  let failed: string | null = null;
  try {
    result = await syncDisputes(new Date());
    return NextResponse.json(result);
  } catch (e) {
    console.error("[disputes-sync] failed", e);
    failed = e instanceof Error ? e.message.slice(0, 200) : "unknown";
    return NextResponse.json({ ok: false, error: "The disputes sync failed; see the server log. It's safe to run again." }, { status: 500 });
  } finally {
    await logAudit({ actorRole: "WORKFLOW", action: "disputes.sync", targetType: "Dispute", targetId: "ALL", metadata: result ? { ...result } : { failed } });
  }
}
