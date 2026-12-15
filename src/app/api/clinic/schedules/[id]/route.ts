import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireSuperAdminClinicApi } from "@/lib/api-guard";
import { parseScheduleItems } from "@/lib/billing";

/**
 * Read an installment schedule's individual payments (amount/date/status) so
 * the admin can see and reschedule the upcoming ones. RevOS charges them, so
 * its own record is the source of truth.
 */
export async function GET(
  _req: Request,
  ctx: { params: Promise<{ id: string }> },
) {
  const guard = await requireSuperAdminClinicApi();
  if ("error" in guard) return guard.error;
  const { clinicId } = guard;
  const { id } = await ctx.params;

  const schedule = await prisma.paymentSchedule.findFirst({
    where: { id, clinicId },
  });
  if (!schedule) {
    return NextResponse.json({ error: "Schedule not found" }, { status: 404 });
  }

  const payments = parseScheduleItems(schedule.paymentsJson).map((p) => ({
    amount: p.amount,
    date: p.date,
    status: p.status,
  }));
  return NextResponse.json({
    data: {
      id: schedule.id,
      status: schedule.status,
      payments,
    },
  });
}
