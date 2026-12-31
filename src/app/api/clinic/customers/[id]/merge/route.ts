import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { requireSuperAdminClinicApi } from "@/lib/api-guard";
import { requireStringParams } from "@/lib/route-params";
import { logAudit } from "@/lib/audit";
import {
  encryptField,
  decryptField,
  assertReadable,
  DecryptionError,
} from "@/lib/encryption";

/**
 * Merge a duplicate patient profile INTO the one being viewed.
 *
 * `[id]` is the PRIMARY profile we keep; `sourceCustomerId` is the duplicate
 * that gets emptied out and deleted. Every payment artifact (cards, charges,
 * subscriptions, schedules, checkout sessions, advanced costs, care credits)
 * and every Notes-tab note is repointed to the primary. Saved cards keep their
 * Fortis vault, so they stay chargeable after the move.
 */
const Body = z.object({
  sourceCustomerId: z.string().min(1),
});

export async function POST(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
) {
  const guard = await requireSuperAdminClinicApi();
  if ("error" in guard) return guard.error;
  const { session, clinicId } = guard;

  const params = await requireStringParams(ctx.params, ["id"] as const);
  if (!params.ok) return params.response;
  const { id } = params.value;

  const parsed = Body.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid input" }, { status: 400 });
  }
  const { sourceCustomerId } = parsed.data;

  if (sourceCustomerId === id) {
    return NextResponse.json(
      { error: "Pick a different profile to merge in." },
      { status: 400 },
    );
  }

  const [primary, source] = await Promise.all([
    prisma.customer.findFirst({ where: { id, clinicId } }),
    prisma.customer.findFirst({ where: { id: sourceCustomerId, clinicId } }),
  ]);
  if (!primary) {
    return NextResponse.json({ error: "Customer not found" }, { status: 404 });
  }
  if (!source) {
    return NextResponse.json(
      { error: "Profile to merge not found in this clinic." },
      { status: 404 },
    );
  }

  const primaryHasDefault = await prisma.paymentMethod.count({
    where: { customerId: primary.id, isActive: true, isDefault: true },
  });

  // Notes are encrypted at rest — decrypt both, join, re-encrypt. Do this
  // BEFORE the transaction: if either side can't be decrypted we must not
  // mutate anything, because re-encrypting the placeholder would destroy the
  // original ciphertext and the source profile is deleted below.
  let mergedNotes: string;
  try {
    mergedNotes = [
      assertReadable(decryptField(primary.paymentNotes), "primary payment notes"),
      assertReadable(decryptField(source.paymentNotes), "duplicate payment notes"),
    ]
      .filter(Boolean)
      .join("\n");
  } catch (e) {
    if (e instanceof DecryptionError) {
      console.error("[merge] aborted — unreadable payment notes:", e);
      return NextResponse.json(
        {
          error:
            "Can't merge: one of these profiles has payment notes the server " +
            "can't decrypt (encryption key problem). Merging would erase them. " +
            "Restore the original FIELD_ENCRYPTION_KEY first.",
        },
        { status: 409 },
      );
    }
    throw e;
  }

  await prisma.$transaction(async (tx) => {
    // Cards: if the primary already has a default, the moved cards must not
    // also be default (only one default per profile).
    await tx.paymentMethod.updateMany({
      where: { customerId: source.id },
      data: {
        customerId: primary.id,
        ...(primaryHasDefault > 0 ? { isDefault: false } : {}),
      },
    });

    await tx.charge.updateMany({
      where: { customerId: source.id },
      data: { customerId: primary.id },
    });
    await tx.subscription.updateMany({
      where: { customerId: source.id },
      data: { customerId: primary.id },
    });
    await tx.paymentSchedule.updateMany({
      where: { customerId: source.id },
      data: { customerId: primary.id },
    });
    await tx.checkoutSession.updateMany({
      where: { customerId: source.id },
      data: { customerId: primary.id },
    });
    await tx.advancedCost.updateMany({
      where: { customerId: source.id },
      data: { customerId: primary.id },
    });
    await tx.careCredit.updateMany({
      where: { customerId: source.id },
      data: { customerId: primary.id },
    });
    // Notes are clinical record, not billing, but they cascade-delete with the
    // duplicate below — carry them over (removed ones too) so none are lost.
    await tx.customerNote.updateMany({
      where: { customerId: source.id },
      data: { customerId: primary.id },
    });
    // Cancel requests cascade-delete too; losing an open one would leave the
    // patient billed with nobody deciding it.
    await tx.cancellationRequest.updateMany({
      where: { customerId: source.id },
      data: { customerId: primary.id },
    });
    // Clinic notes read from the CRM or an export cascade-delete too.
    await tx.crmNote.updateMany({
      where: { customerId: source.id },
      data: { customerId: primary.id },
    });
    // Money (src/lib/payouts/): sales paid at the clinic cascade-delete too,
    // which would drop what the clinic owes RevOS. Payout and payroll lines
    // follow the patient: the commission is decided per patient from them
    // (src/lib/payouts/commission.ts), so what was docked or paid for the
    // duplicate counts for the kept patient and is never paid again. The
    // duplicate's payroll key moves too, unless the kept patient has one.
    await tx.outsidePayment.updateMany({ where: { customerId: source.id }, data: { customerId: primary.id } });
    await tx.payoutLine.updateMany({ where: { customerId: source.id }, data: { customerId: primary.id } });
    await tx.payrollLine.updateMany({ where: { customerId: source.id }, data: { customerId: primary.id } });
    const keptKey = `commission:sale:${primary.id}`;
    if (!(await tx.payrollLine.findUnique({ where: { lineKey: keptKey }, select: { id: true } }))) {
      await tx.payrollLine.updateMany({ where: { lineKey: `commission:sale:${source.id}` }, data: { lineKey: keptKey } });
    }
    // The flows (src/lib/flows/): texts, done steps and fees follow the
    // patient, so nothing is sent twice or left pointing nowhere. Their
    // enrolments (running or finished) move too, so the kept patient can't
    // go through win-back or card requests twice for the same plan or sale;
    // where the kept patient already has one for the same thing, theirs
    // stays and the duplicate's stops.
    // Card disputes (src/lib/disputes/) follow the patient, so the banner and
    // the win-back skip hold for the kept patient straight away.
    await tx.dispute.updateMany({ where: { customerId: source.id }, data: { customerId: primary.id } });
    await tx.smsMessage.updateMany({ where: { customerId: source.id }, data: { customerId: primary.id } });
    await tx.flowEvent.updateMany({ where: { customerId: source.id }, data: { customerId: primary.id } });
    await tx.noShowFee.updateMany({ where: { customerId: source.id }, data: { customerId: primary.id } });
    const keptKeys = new Set(
      (await tx.flowEnrollment.findMany({ where: { customerId: primary.id }, select: { flow: true, refKey: true } })).map((e) => `${e.flow}|${e.refKey}`),
    );
    for (const en of await tx.flowEnrollment.findMany({ where: { customerId: source.id }, select: { id: true, flow: true, refKey: true, status: true } })) {
      if (!keptKeys.has(`${en.flow}|${en.refKey}`)) {
        await tx.flowEnrollment.update({ where: { id: en.id }, data: { customerId: primary.id } });
        keptKeys.add(`${en.flow}|${en.refKey}`);
      } else if (en.status === "active") {
        await tx.flowEnrollment.update({ where: { id: en.id }, data: { status: "stopped", stopReason: "merged", nextAt: null } });
      }
    }

    // Carry over attribution / notes / contact gaps from the duplicate.
    await tx.customer.update({
      where: { id: primary.id },
      data: {
        implementorId: primary.implementorId ?? source.implementorId,
        email: primary.email ?? source.email,
        phone: primary.phone ?? source.phone,
        firstName: primary.firstName ?? source.firstName,
        lastName: primary.lastName ?? source.lastName,
        paymentNotes: mergedNotes ? encryptField(mergedNotes) : null,
      },
    });

    await tx.customer.delete({ where: { id: source.id } });
  });

  await logAudit({
    actorId: session.user.id,
    actorRole: session.user.originalRole,
    clinicId,
    action: "customer.merge",
    targetType: "Customer",
    targetId: primary.id,
    metadata: {
      mergedFromCustomerId: source.id,
      mergedFromName:
        [source.firstName, source.lastName].filter(Boolean).join(" ") ||
        source.email,
    },
  });

  return NextResponse.json({ ok: true, data: { id: primary.id } });
}
