import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { requireClinicApi } from "@/lib/api-guard";
import { requireStringParams } from "@/lib/route-params";
import { customerScopeWhere } from "@/lib/roles";
import { createCancelRequest } from "@/lib/churn/requests";
import { CANCEL_CHANNELS, CANCEL_REASONS, dayToDate } from "@/lib/churn/vocab";

export const dynamic = "force-dynamic";

const Body = z.object({
  reason: z.enum(CANCEL_REASONS).optional(),
  /** Super admins say how it arrived; from a clinic it's always "clinic". */
  channel: z.enum(CANCEL_CHANNELS).optional(),
  writtenNoticeOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  notes: z.string().max(2000).nullable().optional(),
});

/**
 * Forward a patient's cancel request to Premiere Wellness (clinic admins and
 * providers for the patients they can open; super admins log one directly).
 * Nothing about billing changes here: a super admin decides it.
 */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const guard = await requireClinicApi();
  if ("error" in guard) return guard.error;
  const { session, clinicId } = guard;
  const role = session.user.originalRole;
  if (!["SUPER_ADMIN", "CLINIC_ADMIN", "PROVIDER"].includes(role)) {
    return NextResponse.json({ error: "You can't forward cancel requests." }, { status: 403 });
  }
  const params = await requireStringParams(ctx.params, ["id"] as const);
  if (!params.ok) return params.response;
  const { id } = params.value;

  const parsed = Body.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) return NextResponse.json({ error: "Invalid input" }, { status: 400 });
  const d = parsed.data;
  const written = d.writtenNoticeOn ? dayToDate(d.writtenNoticeOn) : null;
  if (d.writtenNoticeOn && (!written || written.getTime() > Date.now() + 86_400_000)) {
    return NextResponse.json({ error: "The written-notice date can't be in the future." }, { status: 400 });
  }

  // Providers only reach the patients assigned to them.
  const customer = await prisma.customer.findFirst({
    where: { id, ...customerScopeWhere(session.user, clinicId) },
    select: { id: true, clinicId: true },
  });
  if (!customer) return NextResponse.json({ error: "Customer not found" }, { status: 404 });

  const superAdmin = role === "SUPER_ADMIN";
  const res = await createCancelRequest({
    customerId: customer.id,
    clinicId: customer.clinicId ?? clinicId,
    reason: d.reason ?? "cancellation",
    channel: superAdmin ? d.channel ?? "clinic" : "clinic",
    writtenNoticeOn: written,
    notes: d.notes ?? null,
    source: superAdmin ? "staff" : "clinic",
    actor: { id: session.user.id, role },
    now: new Date(),
  });
  if (!res.ok) return NextResponse.json({ error: res.error, requestId: res.requestId }, { status: res.status });
  return NextResponse.json({ id: res.id }, { status: 201 });
}
