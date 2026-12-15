import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { bad, clinicRoute } from "@/lib/call-center/route-helpers";
import { sendBooking } from "@/lib/schedule/bookings-server";

export const dynamic = "force-dynamic";

/** "Send again": only after a send the CRM refused, and only once the CRM is checked for it first. */
export async function POST(_req: Request, ctx: { params: Promise<{ clinicId: string; bookingId: string }> }) {
  const r = await clinicRoute(ctx.params, ["bookingId"] as const);
  if ("error" in r) return r.error;
  const booking = await prisma.consultBooking.findFirst({ where: { id: r.params.bookingId, clinicId: r.clinicId }, select: { id: true } });
  if (!booking) return bad("Booking not found", 404);
  const res = await sendBooking(booking.id, { id: r.session.user.id, role: r.session.user.originalRole }, new Date(), { retry: true });
  if (!res.ok) return bad(res.error, 409);
  return NextResponse.json({ data: { ok: true } });
}
