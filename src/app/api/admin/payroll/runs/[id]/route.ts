import { NextResponse } from "next/server";
import { z } from "zod";
import { logAudit } from "@/lib/audit";
import { parseMoneyInputToCents } from "@/lib/format";
import { requireStringParams } from "@/lib/route-params";
import { addBonus, deletePayrollRun, payPayrollRun, refreshPayrollRun, removeBonus, reopenPayrollRun } from "@/lib/payouts/payroll";
import { payoutErrorResponse, requireMoneyAdminApi } from "@/lib/payouts/guard";

export const dynamic = "force-dynamic";

const Body = z.discriminatedUnion("action", [
  z.object({ action: z.literal("refresh") }),
  z.object({
    action: z.literal("add_bonus"),
    implementorId: z.string().min(1).max(40),
    amount: z.string().min(1).max(20),
    note: z.string().max(200).default(""),
  }),
  z.object({ action: z.literal("remove_bonus"), lineId: z.string().min(1).max(40) }),
  z.object({ action: z.literal("pay"), expectedTotalCents: z.number().int() }),
  z.object({ action: z.literal("reopen") }),
]);

type Ctx = { params: Promise<{ id: string }> };

/** Recompute, add or remove a bonus, mark paid, or reopen a payroll run. */
export async function POST(req: Request, ctx: Ctx) {
  const guard = await requireMoneyAdminApi();
  if ("error" in guard) return guard.error;
  const { session } = guard;
  const params = await requireStringParams(ctx.params, ["id"] as const);
  if (!params.ok) return params.response;
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Invalid input" }, { status: 400 });
  const body = parsed.data;
  if (body.action === "reopen" && session.user.originalRole !== "SUPER_ADMIN") {
    return NextResponse.json({ error: "Only super admins can reopen a paid run." }, { status: 403 });
  }
  const runId = params.value.id;
  const audit = (action: string, metadata: Record<string, unknown> = {}) =>
    logAudit({ actorId: session.user.id, actorRole: session.user.originalRole, action, targetType: "PayrollRun", targetId: runId, metadata });
  try {
    switch (body.action) {
      case "refresh": {
        const r = await refreshPayrollRun(runId);
        await audit("payroll_run.refresh", r);
        return NextResponse.json({ data: r });
      }
      case "add_bonus": {
        const cents = parseMoneyInputToCents(body.amount);
        if (cents === null || cents <= 0) return NextResponse.json({ error: "Enter a valid bonus." }, { status: 400 });
        const r = await addBonus({ runId, implementorId: body.implementorId, amountCents: cents, note: body.note, actorId: session.user.id });
        await audit("payroll_run.bonus_add", { implementorId: body.implementorId, amountCents: cents, lineId: r.lineId });
        return NextResponse.json({ data: r });
      }
      case "remove_bonus": {
        const r = await removeBonus(runId, body.lineId);
        await audit("payroll_run.bonus_remove", { lineId: body.lineId });
        return NextResponse.json({ data: r });
      }
      case "pay": {
        const r = await payPayrollRun({ runId, expectedTotalCents: body.expectedTotalCents, actorId: session.user.id });
        await audit("payroll_run.pay", r);
        return NextResponse.json({ data: r });
      }
      case "reopen": {
        await reopenPayrollRun(runId);
        await audit("payroll_run.reopen");
        return NextResponse.json({ data: { ok: true } });
      }
    }
  } catch (e) {
    return payoutErrorResponse(e, "update the payroll run");
  }
}

/** Delete a draft payroll run. */
export async function DELETE(_req: Request, ctx: Ctx) {
  const guard = await requireMoneyAdminApi();
  if ("error" in guard) return guard.error;
  const { session } = guard;
  const params = await requireStringParams(ctx.params, ["id"] as const);
  if (!params.ok) return params.response;
  try {
    await deletePayrollRun(params.value.id);
    await logAudit({ actorId: session.user.id, actorRole: session.user.originalRole, action: "payroll_run.delete", targetType: "PayrollRun", targetId: params.value.id });
    return NextResponse.json({ data: { ok: true } });
  } catch (e) {
    return payoutErrorResponse(e, "delete the payroll run");
  }
}
