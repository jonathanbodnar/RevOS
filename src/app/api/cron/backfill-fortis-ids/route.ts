import { NextResponse } from "next/server";
import { payments } from "@/lib/payments";
import { lunarpay } from "@/lib/lunarpay";
import { backfillFortisIds, BackfillStopped } from "@/lib/fortis-id-backfill";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const CUID = /^c[a-z0-9]{20,32}$/;
const MAX_LIMIT = 100;

/**
 * ONE-TIME backfill, run from GitHub Actions (.github/workflows/backfill-fortis-ids.yml)
 * before LunarPay's client is removed: Charge rows from LunarPay days get
 * their Fortis transaction id, read from LunarPay and checked at Fortis
 * (src/lib/fortis-id-backfill.ts), so refunds keep working without LunarPay.
 *
 * POST ?dryRun=1|0&limit=N&cursor=<charge id>
 *   dryRun   anything but 0 only checks (the default).
 *   limit    rows per batch, 1-100 (default 25).
 *   cursor   the previous batch's nextCursor; omit to start from the first row.
 * Answers { ok, dryRun, scanned, counts, problems, nextCursor, remaining };
 * nextCursor null means that was the last batch. 503 when LunarPay or Fortis
 * refuses our credentials (nothing past that row was touched: run the same
 * cursor again). Each batch writes one fortis_backfill.batch audit row (counts).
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
  const dryRun = url.searchParams.get("dryRun") !== "0";
  const rawLimit = url.searchParams.get("limit");
  const limit = rawLimit === null || rawLimit === "" ? 25 : Number(rawLimit);
  const cursor = url.searchParams.get("cursor") || null;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    return NextResponse.json({ ok: false, error: `limit must be 1-${MAX_LIMIT}.` }, { status: 400 });
  }
  if (cursor && !CUID.test(cursor)) return NextResponse.json({ ok: false, error: "cursor must be a charge id." }, { status: 400 });
  if (!payments.configured()) return NextResponse.json({ ok: false, error: "Fortis isn't configured." }, { status: 503 });
  if (!lunarpay.configured()) return NextResponse.json({ ok: false, error: "LunarPay isn't configured." }, { status: 503 });

  try {
    const result = await backfillFortisIds({ dryRun, limit, cursor, actor: { id: null, role: "WORKFLOW" } });
    return NextResponse.json({ ok: true, ...result });
  } catch (e) {
    if (e instanceof BackfillStopped) return NextResponse.json({ ok: false, dryRun, error: e.message, cursor }, { status: 503 });
    console.error("[backfill-fortis-ids] failed", e);
    return NextResponse.json({ ok: false, dryRun, error: e instanceof Error ? e.message : String(e), cursor }, { status: 500 });
  }
}
