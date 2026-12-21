import { NextResponse } from "next/server";
import { runAppointmentSyncs } from "@/lib/crm/appointments-sync";

export const dynamic = "force-dynamic";
export const maxDuration = 90;

/**
 * Two-way CRM (src/lib/crm/appointments-sync.ts): bring in what clinics
 * booked, moved or cancelled in their own CRM. Every 10 minutes from GitHub
 * Actions (.github/workflows/crm-appointments.yml). Auth: Bearer CRON_SECRET.
 */
export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return NextResponse.json({ ok: false, error: "CRON_SECRET is not configured; cron disabled." }, { status: 503 });
  if ((req.headers.get("authorization") ?? "") !== `Bearer ${secret}`) return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  const r = await runAppointmentSyncs(new Date());
  // A CRM problem is kept on its integration (shown on the clinic's Bookings tab); the run itself is fine.
  return NextResponse.json({ ok: true, ...r });
}
