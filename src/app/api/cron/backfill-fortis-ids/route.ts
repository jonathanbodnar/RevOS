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
 * Answers { ok, dryRun, scanned, counts, problems, written, nextCursor,
 * remaining, stoppedEarly }; nextCursor null means that was the last batch.
 * A batch starts no new row after ~55 s (stoppedEarly "time"; nextCursor
 * resumes). 503 when LunarPay or Fortis refuses our credentials or rate limits
 * us (429): { ok: false, error, cursor, written, counts }, where `cursor`
 * resumes after the last finished row and `written` lists the writes made
 * before the stop. Each write gets a fortis_backfill.write audit row (charge id
 * + Fortis id); each batch one fortis_backfill.batch row (counts).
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
    if (e instanceof BackfillStopped) {
      return NextResponse.json(
        { ok: false, dryRun, error: e.message, cursor: e.resumeCursor, written: e.partial?.written ?? [], counts: e.partial?.counts ?? {} },
        { status: 503 },
      );
    }
    // The details go to the server log only, never into the answer.
    console.error("[backfill-fortis-ids] failed", e);
    return NextResponse.json({ ok: false, dryRun, error: "The backfill failed; see the server log. Re-run from this cursor.", cursor }, { status: 500 });
  }
}
