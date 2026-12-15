import { NextResponse } from "next/server";
import { z } from "zod";
import { requireSuperAdminApi } from "@/lib/api-guard";
import { requireStringParams } from "@/lib/route-params";
import { updateCancelRequest } from "@/lib/churn/requests";
import { CANCEL_CHANNELS, CANCEL_REASONS, dayToDate } from "@/lib/churn/vocab";

export const dynamic = "force-dynamic";

const Body = z.object({
  reason: z.enum(CANCEL_REASONS).optional(),
  channel: z.enum(CANCEL_CHANNELS).optional(),
  writtenNoticeOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  notes: z.string().max(4000).nullable().optional(),
});

/** Correct a cancel request's reason, channel, written-notice date or notes. */
export async function PATCH(req: Request, ctx: { params: Promise<{ id: string }> }) {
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
  const res = await updateCancelRequest(
    params.value.id,
    { reason: d.reason, channel: d.channel, writtenNoticeOn: written, notes: d.notes },
    { id: session.user.id, role: session.user.originalRole },
  );
  if (!res.ok) return NextResponse.json({ error: res.error }, { status: res.status });
  return NextResponse.json({ ok: true });
}
