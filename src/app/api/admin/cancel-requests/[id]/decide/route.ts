import { NextResponse } from "next/server";
import { z } from "zod";
import { requireSuperAdminApi } from "@/lib/api-guard";
import { requireStringParams } from "@/lib/route-params";
import { decideCancelRequest } from "@/lib/churn/requests";
import { OUTCOMES, REFUND_DECISIONS, dayToDate } from "@/lib/churn/vocab";

export const dynamic = "force-dynamic";

const Body = z.object({
  outcome: z.enum(OUTCOMES),
  /** "subscription:<id>" / "schedule:<id>": the plans to cancel. */
  plans: z.array(z.string().regex(/^(subscription|schedule):[\w-]{1,64}$/)).max(50).default([]),
  refundDecision: z.enum(REFUND_DECISIONS).nullable().default(null),
  refundCents: z.number().int().min(1).max(10_000_000).nullable().default(null),
  writtenNoticeOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  note: z.string().max(2000).nullable().optional(),
});

/**
 * Decide a cancel request: keep the patient, or cancel the plans picked with a
 * refund decision (refunds are issued on the patient page). Super admins only.
 */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const guard = await requireSuperAdminApi();
  if ("error" in guard) return guard.error;
  const params = await requireStringParams(ctx.params, ["id"] as const);
  if (!params.ok) return params.response;
  const parsed = Body.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) return NextResponse.json({ error: "Invalid input" }, { status: 400 });
  const d = parsed.data;
  const written = d.writtenNoticeOn === undefined ? undefined : d.writtenNoticeOn === null ? null : dayToDate(d.writtenNoticeOn);
  if (written === null && d.writtenNoticeOn) return NextResponse.json({ error: "Invalid date" }, { status: 400 });

  const { session } = guard;
  const res = await decideCancelRequest(
    params.value.id,
    {
      outcome: d.outcome,
      plans: d.plans,
      refundDecision: d.refundDecision,
      refundCents: d.refundCents,
      writtenNoticeOn: written,
      note: d.note ?? null,
    },
    { id: session.user.id, role: session.user.originalRole },
    new Date(),
  );
  if (!res.ok) return NextResponse.json({ error: res.error }, { status: res.status });
  return NextResponse.json({ ok: true, status: res.status, inactive: res.inactive, cancelled: res.cancelled });
}
