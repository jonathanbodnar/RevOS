import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { getSession } from "@/lib/session";
import { requireStringParams } from "@/lib/route-params";
import { logAudit } from "@/lib/audit";
import { assignDefaultProvider } from "@/lib/default-provider";

export const dynamic = "force-dynamic";

/**
 * Move a patient to a different clinic (super admin only).
 *
 * The customer AND every record that carries its own clinicId (charges,
 * subscriptions, schedules, checkout sessions, care credits, advanced costs,
 * InBody tests, chart weeks, notes) move together, so reporting and clinic
 * balances attribute the patient's full history to the destination clinic —
 * no split-brain rows left pointing at the old clinic.
 */
const Body = z.object({
  clinicId: z.string().min(1),
});

export async function POST(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
) {
  const session = await getSession();
  if (session?.user?.originalRole !== "SUPER_ADMIN") {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const params = await requireStringParams(ctx.params, ["id"] as const);
  if (!params.ok) return params.response;
  const { id } = params.value;

  const parsed = Body.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid input" }, { status: 400 });
  }
  const targetClinicId = parsed.data.clinicId;

  const [customer, targetClinic] = await Promise.all([
    prisma.customer.findUnique({
      where: { id },
      select: { id: true, clinicId: true, firstName: true, lastName: true, email: true },
    }),
    prisma.clinic.findUnique({
      where: { id: targetClinicId },
      select: { id: true, name: true, isActive: true },
    }),
  ]);
  if (!customer) {
    return NextResponse.json({ error: "Customer not found" }, { status: 404 });
  }
  if (!targetClinic) {
    return NextResponse.json({ error: "Destination clinic not found" }, { status: 404 });
  }
  if (customer.clinicId === targetClinic.id) {
    // A returning patient who pays through a global link opened without `?c=`
    // keeps their clinic, but the new charges/subscription/schedule are stored
    // with none — out of reach of every clinic page and refund/cancel route.
    // Attach those here; with nothing to attach this is the no-op it was.
    const where = { customerId: { equals: id }, clinicId: null };
    const data = { clinicId: targetClinicId };
    const [charges, subscriptions, schedules] = await prisma.$transaction([
      prisma.charge.updateMany({ where, data }),
      prisma.subscription.updateMany({ where, data }),
      prisma.paymentSchedule.updateMany({ where, data }),
    ]);
    if (charges.count + subscriptions.count + schedules.count === 0) {
      return NextResponse.json(
        { error: "Patient is already in that clinic." },
        { status: 400 },
      );
    }
    await logAudit({
      actorId: session.user.id,
      actorRole: session.user.originalRole,
      clinicId: targetClinic.id,
      action: "customer.attach_unassigned",
      targetType: "Customer",
      targetId: customer.id,
      metadata: {
        clinicId: targetClinic.id,
        charges: charges.count,
        subscriptions: subscriptions.count,
        schedules: schedules.count,
      },
    });
    return NextResponse.json({ data: { moved: false, clinicId: targetClinic.id } });
  }
  const fromClinicId = customer.clinicId;

  await prisma.$transaction(async (tx) => {
    await tx.customer.update({
      where: { id },
      data: { clinicId: targetClinicId },
    });
    // Build filters only from the validated scalar inputs. The lookups above
    // establish existence; no request or database object becomes a filter.
    const where = { customerId: { equals: id } };
    const data = { clinicId: targetClinicId };
    await tx.charge.updateMany({ where, data });
    await tx.subscription.updateMany({ where, data });
    await tx.paymentSchedule.updateMany({ where, data });
    await tx.checkoutSession.updateMany({ where, data });
    await tx.careCredit.updateMany({ where, data });
    await tx.advancedCost.updateMany({ where, data });
    await tx.inBodyTest.updateMany({ where, data });
    await tx.chartWeek.updateMany({ where, data });
    await tx.customerNote.updateMany({ where, data });
    // KPI flags carry their own clinicId — repoint so they don't linger in the
    // old clinic's at-risk dashboard.
    await tx.kPIFlag.updateMany({ where, data });
    // A cancel request still waiting for a decision goes with the patient;
    // decided ones stay where they happened (the churn report counts them there).
    await tx.cancellationRequest.updateMany({
      where: { customerId: { equals: id }, status: { in: ["open", "save_attempt", "deciding"] } },
      data,
    });
    // Provider assignments reference the OLD clinic's providers, who have no
    // access to the new clinic — drop them. The new clinic's default provider
    // picks the patient up below; anyone else is assigned on the profile.
    await tx.customerProviderAssignment.deleteMany({ where });
  });
  await assignDefaultProvider(customer.id, targetClinic.id);

  await logAudit({
    actorId: session.user.id,
    actorRole: session.user.originalRole,
    clinicId: targetClinic.id,
    action: "customer.move_clinic",
    targetType: "Customer",
    targetId: customer.id,
    metadata: { fromClinicId, toClinicId: targetClinic.id },
  });

  return NextResponse.json({ data: { moved: true, clinicId: targetClinic.id } });
}
