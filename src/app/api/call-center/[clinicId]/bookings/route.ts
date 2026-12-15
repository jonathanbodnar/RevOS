import { NextResponse } from "next/server";
import { clinicRoute } from "@/lib/call-center/route-helpers";
import { recentBookings } from "@/lib/schedule/bookings-server";

export const dynamic = "force-dynamic";

/** The clinic's recent desk bookings and whether each reached its CRM. */
export async function GET(_req: Request, ctx: { params: Promise<{ clinicId: string }> }) {
  const r = await clinicRoute(ctx.params);
  if ("error" in r) return r.error;
  return NextResponse.json({ data: await recentBookings(r.clinicId) });
}
