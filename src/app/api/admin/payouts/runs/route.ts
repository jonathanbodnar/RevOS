import { NextResponse } from "next/server";
import { z } from "zod";
import { logAudit } from "@/lib/audit";
import { isDay } from "@/lib/payouts/rules";
import { createRun } from "@/lib/payouts/runs";
import { payoutErrorResponse, requireMoneyAdminApi } from "@/lib/payouts/guard";

export const dynamic = "force-dynamic";

const Body = z.object({
  clinicId: z.string().min(1).max(40),
  first: z.string().refine(isDay, "Pick a start day."),
  last: z.string().refine(isDay, "Pick an end day."),
  note: z.string().max(300).optional(),
});

/** Start a draft payout run for a clinic and period (Central days, both inclusive). */
export async function POST(req: Request) {
  const guard = await requireMoneyAdminApi();
  if ("error" in guard) return guard.error;
  const { session } = guard;
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Invalid input" }, { status: 400 });
  try {
    const { run, lines, totalCents } = await createRun({ ...parsed.data, actorId: session.user.id });
    await logAudit({
      actorId: session.user.id,
      actorRole: session.user.originalRole,
      clinicId: run.clinicId,
      action: "payout_run.create",
      targetType: "PayoutRun",
      targetId: run.id,
      metadata: { first: parsed.data.first, last: parsed.data.last, lines, totalCents },
    });
    return NextResponse.json({ data: { id: run.id, lines, totalCents } }, { status: 201 });
  } catch (e) {
    return payoutErrorResponse(e, "start the payout run");
  }
}
