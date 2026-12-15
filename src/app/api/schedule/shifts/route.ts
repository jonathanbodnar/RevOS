import { NextResponse } from "next/server";
import { requireScheduleAdminApi, requireScheduleApi } from "@/lib/schedule/access";
import { DAY_RE } from "@/lib/schedule/team";
import { createShift, loadShifts, ShiftInputSchema } from "@/lib/schedule/team-server";
import { diffDays } from "@/lib/call-center/time";

export const dynamic = "force-dynamic";

/** The team schedule for a range of days (at most ~3 months). */
export async function GET(req: Request) {
  const r = await requireScheduleApi();
  if ("error" in r) return r.error;
  const url = new URL(req.url);
  const from = url.searchParams.get("from") ?? "";
  const to = url.searchParams.get("to") ?? "";
  if (!DAY_RE.test(from) || !DAY_RE.test(to) || to < from || diffDays(from, to) > 100) {
    return NextResponse.json({ error: "Pick a range of up to 100 days." }, { status: 400 });
  }
  return NextResponse.json({ data: await loadShifts(from, to) });
}

/** Add a line (super admins). */
export async function POST(req: Request) {
  const r = await requireScheduleAdminApi();
  if ("error" in r) return r.error;
  const parsed = ShiftInputSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Invalid input" }, { status: 400 });
  const res = await createShift(parsed.data, { id: r.session.user.id, role: r.session.user.originalRole });
  if (!res.ok) return NextResponse.json({ error: res.error }, { status: 400 });
  return NextResponse.json({ data: { id: res.id } });
}
