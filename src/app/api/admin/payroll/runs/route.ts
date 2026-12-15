import { NextResponse } from "next/server";
import { z } from "zod";
import { logAudit } from "@/lib/audit";
import { isDay } from "@/lib/payouts/rules";
import { createPayrollRun } from "@/lib/payouts/payroll";
import { payoutErrorResponse, requireMoneyAdminApi } from "@/lib/payouts/guard";

export const dynamic = "force-dynamic";

const Body = z.object({
  first: z.string().refine(isDay, "Pick the first day."),
  last: z.string().refine(isDay, "Pick the last day."),
  payDate: z.string().refine(isDay, "Pick the pay date."),
});

/** Start a payroll run: every implementor's commission on the period's sales. */
export async function POST(req: Request) {
  const guard = await requireMoneyAdminApi();
  if ("error" in guard) return guard.error;
  const { session } = guard;
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Invalid input" }, { status: 400 });
  try {
    const { run, lines, totalCents } = await createPayrollRun({ ...parsed.data, actorId: session.user.id });
    await logAudit({
      actorId: session.user.id,
      actorRole: session.user.originalRole,
      action: "payroll_run.create",
      targetType: "PayrollRun",
      targetId: run.id,
      metadata: { ...parsed.data, lines, totalCents },
    });
    return NextResponse.json({ data: { id: run.id, lines, totalCents } }, { status: 201 });
  } catch (e) {
    return payoutErrorResponse(e, "start the payroll run");
  }
}
