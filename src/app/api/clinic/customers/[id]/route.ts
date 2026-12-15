import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { requireSuperAdminClinicApi } from "@/lib/api-guard";
import { requireStringParams } from "@/lib/route-params";
import { logAudit } from "@/lib/audit";
import { encryptField } from "@/lib/encryption";
import { storablePhone } from "@/lib/phone";
import { rematchInBodyTestsForCustomer } from "@/lib/inbody-ingest";
import {
  cancelBillingForCustomer,
  pendingBillingForCustomer,
  type CancelOutcome,
} from "@/lib/deactivate-billing";

const PatchBody = z.object({
  implementorId: z.string().nullable().optional(),
  paymentNotes: z.string().max(2000).nullable().optional(),
  firstName: z.string().max(120).nullable().optional(),
  lastName: z.string().max(120).nullable().optional(),
  email: z.string().email().max(255).nullable().optional(),
  phone: z.string().max(40).nullable().optional(),
  isActive: z.boolean().optional(),
  // Opt-in, only meaningful with isActive:false. Cancelling recurring billing
  // isn't undone by reactivating, so it never happens as a side effect — the UI
  // counts what would be cancelled, a human confirms, and then sets this.
  cancelPendingPayments: z.boolean().optional(),
});

export async function PATCH(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
) {
  const guard = await requireSuperAdminClinicApi();
  if ("error" in guard) return guard.error;
  const { session, clinicId } = guard;

  const params = await requireStringParams(ctx.params, ["id"] as const);
  if (!params.ok) return params.response;
  const { id } = params.value;

  const parsed = PatchBody.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid input" }, { status: 400 });
  }

  const customer = await prisma.customer.findFirst({ where: { id, clinicId } });
  if (!customer) {
    return NextResponse.json({ error: "Customer not found" }, { status: 404 });
  }

  // Validate implementor if one is being set.
  if (parsed.data.implementorId) {
    const impl = await prisma.implementor.findUnique({
      where: { id: parsed.data.implementorId },
    });
    if (!impl) {
      return NextResponse.json({ error: "Implementor not found" }, { status: 404 });
    }
  }

  const d = parsed.data;
  const statusChanged = d.isActive !== undefined;
  const profileChanged =
    d.firstName !== undefined ||
    d.lastName !== undefined ||
    d.email !== undefined ||
    d.phone !== undefined;

  const updated = await prisma.customer.update({
    where: { id },
    data: {
      ...(d.implementorId !== undefined ? { implementorId: d.implementorId } : {}),
      ...(d.paymentNotes !== undefined ? { paymentNotes: encryptField(d.paymentNotes) } : {}),
      ...(d.firstName !== undefined ? { firstName: d.firstName } : {}),
      ...(d.lastName !== undefined ? { lastName: d.lastName } : {}),
      ...(d.email !== undefined ? { email: d.email } : {}),
      ...(d.phone !== undefined ? { phone: storablePhone(d.phone) } : {}),
      // A person decided: RevOS won't mark them inactive again for plans that
      // ended before now (src/lib/churn/inactive.ts).
      ...(d.isActive !== undefined
        ? { isActive: d.isActive, autoInactiveAt: null, activeSetByPersonAt: new Date() }
        : {}),
    },
  });

  // Deactivating does not stop money on its own. Only acts when the caller
  // explicitly asked, since reactivating never restarts cancelled billing.
  let billingCancelled: CancelOutcome | null = null;
  if (d.isActive === false && d.cancelPendingPayments) {
    billingCancelled = await cancelBillingForCustomer(id);
    await logAudit({
      actorId: session.user.id,
      actorRole: session.user.originalRole,
      clinicId,
      action: "customer.deactivate.cancel_billing",
      targetType: "Customer",
      targetId: id,
      metadata: billingCancelled,
    });
  }

  // A corrected phone number can claim InBody scans that never paired.
  if (d.phone !== undefined) {
    rematchInBodyTestsForCustomer(id).catch((err) => {
      // eslint-disable-next-line no-console
      console.error("[inbody] re-match after phone change failed", err);
    });
  }

  await logAudit({
    actorId: session.user.id,
    actorRole: session.user.originalRole,
    clinicId,
    action: statusChanged
      ? d.isActive
        ? "customer.activate"
        : "customer.deactivate"
      : profileChanged
        ? "customer.update.profile"
        : "customer.update.reporting",
    targetType: "Customer",
    targetId: id,
    metadata: {
      implementorId: d.implementorId,
      hasNotes: d.paymentNotes != null,
      profileChanged,
      isActive: d.isActive,
    },
  });

  return NextResponse.json({ data: { id: updated.id }, billingCancelled });
}

/**
 * What recurring billing is still live for this patient. The deactivate UI
 * calls this first so it can say "this will cancel N upcoming payments" before
 * anyone commits to something reactivating won't undo.
 */
export async function GET(
  _req: Request,
  ctx: { params: Promise<{ id: string }> },
) {
  const guard = await requireSuperAdminClinicApi();
  if ("error" in guard) return guard.error;
  const { clinicId } = guard;

  const params = await requireStringParams(ctx.params, ["id"] as const);
  if (!params.ok) return params.response;
  const { id } = params.value;

  const customer = await prisma.customer.findFirst({ where: { id, clinicId } });
  if (!customer) {
    return NextResponse.json({ error: "Customer not found" }, { status: 404 });
  }

  const pending = await pendingBillingForCustomer(id);
  return NextResponse.json({
    subscriptions: pending.subscriptions.length,
    schedules: pending.schedules.length,
    nextPaymentOn:
      pending.subscriptions
        .map((s) => s.nextPaymentOn)
        .filter((d): d is Date => Boolean(d))
        .sort((a, b) => a.getTime() - b.getTime())[0] ?? null,
  });
}

export async function DELETE(
  _req: Request,
  ctx: { params: Promise<{ id: string }> },
) {
  const guard = await requireSuperAdminClinicApi();
  if ("error" in guard) return guard.error;
  const { session, clinicId } = guard;

  const params = await requireStringParams(ctx.params, ["id"] as const);
  if (!params.ok) return params.response;
  const { id } = params.value;

  const customer = await prisma.customer.findFirst({
    where: { id, clinicId },
  });
  if (!customer) {
    return NextResponse.json({ error: "Customer not found" }, { status: 404 });
  }
  // Settled payouts and payroll trace to this patient's payments; deleting
  // would cascade their sales paid at the clinic away. Mark them inactive instead.
  const [onSettledRuns, onPaidPayroll] = await Promise.all([
    prisma.payoutLine.count({ where: { customerId: id, run: { status: { not: "draft" } } } }),
    prisma.payrollLine.count({ where: { customerId: id, run: { status: "paid" } } }),
  ]);
  if (onSettledRuns + onPaidPayroll > 0) {
    return NextResponse.json(
      { error: "Settled payouts or paid payroll include this patient's payments. Mark them inactive instead of deleting." },
      { status: 409 },
    );
  }

  await prisma.customer.delete({ where: { id } });

  await logAudit({
    actorId: session.user.id,
    actorRole: session.user.originalRole,
    clinicId,
    action: "customer.delete",
    targetType: "Customer",
    targetId: id,
    metadata: {
      email: customer.email,
      name: [customer.firstName, customer.lastName].filter(Boolean).join(" "),
    },
  });

  return NextResponse.json({ success: true });
}
