import { NextResponse } from "next/server";
import { requireStringParams } from "@/lib/route-params";
import { requireClinicBookingsApi } from "@/lib/schedule/access";
import { markDone } from "@/lib/schedule/bookings-server";

export const dynamic = "force-dynamic";

/** "Entered in CRM" (or "Changed / Cancelled in CRM") on the clinic's bookings list. */
export async function POST(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const guard = await requireClinicBookingsApi();
  if ("error" in guard) return guard.error;
  const p = await requireStringParams(ctx.params, ["id"] as const);
  if (!p.ok) return p.response;
  const res = await markDone(guard.clinicId, p.value.id, { id: guard.session.user.id, role: guard.session.user.originalRole });
  if (!res.ok) return NextResponse.json({ error: res.error }, { status: res.status });
  return NextResponse.json({ data: { action: res.action } });
}
