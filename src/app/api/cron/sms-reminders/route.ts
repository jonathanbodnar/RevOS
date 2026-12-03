import { NextResponse } from "next/server";
import { runReminders } from "@/lib/texting/appointments";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

/**
 * Appointment reminder texts and the text queue (src/lib/texting/), every 15
 * minutes from GitHub Actions. Same auth as the other crons:
 * `Authorization: Bearer $CRON_SECRET`, disabled when unset. With texting
 * off it queues nothing (queued texts are marked skipped).
 */
export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    return NextResponse.json({ ok: false, error: "CRON_SECRET is not configured; cron disabled." }, { status: 503 });
  }
  if ((req.headers.get("authorization") ?? "") !== `Bearer ${secret}`) {
    return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  }
  const result = await runReminders();
  return NextResponse.json({ ok: true, ...result });
}
