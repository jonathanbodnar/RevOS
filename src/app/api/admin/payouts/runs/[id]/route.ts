import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import { requireStringParams } from "@/lib/route-params";
import { isDay } from "@/lib/payouts/rules";
import { deleteRun, refreshRun, reopenRun, settleRun } from "@/lib/payouts/runs";
import { payoutErrorResponse, requireMoneyAdminApi } from "@/lib/payouts/guard";

export const dynamic = "force-dynamic";

const Body = z.discriminatedUnion("action", [
  z.object({ action: z.literal("refresh") }),
  z.object({
    action: z.literal("settle"),
    /** The total the person reviewed; settling refuses if it changed. */
    expectedTotalCents: z.number().int(),
    /** Payout date (or the invoice date when the clinic owes RevOS). */
    paidOn: z.string().refine(isDay, "Pick the date."),
    dueOn: z.string().refine(isDay).optional(),
    note: z.string().max(300).optional(),
  }),
  z.object({ action: z.literal("reopen") }),
]);

type Ctx = { params: Promise<{ id: string }> };

/** Recompute, settle (record the payout or invoice) or reopen a payout run. */
export async function POST(req: Request, ctx: Ctx) {
  const guard = await requireMoneyAdminApi();
  if ("error" in guard) return guard.error;
  const { session } = guard;
  const params = await requireStringParams(ctx.params, ["id"] as const);
  if (!params.ok) return params.response;
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Invalid input" }, { status: 400 });
  const body = parsed.data;
  // Reopening undoes a recorded payout or invoice: super admins only.
  if (body.action === "reopen" && session.user.originalRole !== "SUPER_ADMIN") {
    return NextResponse.json({ error: "Only super admins can reopen a settled run." }, { status: 403 });
  }
  const { id } = params.value;
  const run = await prisma.payoutRun.findUnique({ where: { id }, select: { id: true, clinicId: true } });
  if (!run) return NextResponse.json({ error: "Payout run not found." }, { status: 404 });
  const audit = (action: string, metadata: Record<string, unknown>) =>
    logAudit({ actorId: session.user.id, actorRole: session.user.originalRole, clinicId: run.clinicId, action, targetType: "PayoutRun", targetId: run.id, metadata });
  try {
    if (body.action === "refresh") {
      const r = await refreshRun(id);
      await audit("payout_run.refresh", r);
      return NextResponse.json({ data: r });
    }
    if (body.action === "settle") {
      const r = await settleRun({ runId: id, expectedTotalCents: body.expectedTotalCents, paidOn: body.paidOn, dueOn: body.dueOn ?? null, note: body.note ?? null, actorId: session.user.id });
      await audit("payout_run.settle", { status: r.status, totalCents: r.totalCents, payoutId: r.payoutId, invoiceId: r.invoiceId });
      return NextResponse.json({ data: r });
    }
    const r = await reopenRun(id);
    await audit("payout_run.reopen", { removedPayoutId: r.removedPayoutId, removedInvoiceId: r.removedInvoiceId });
    return NextResponse.json({ data: { ok: true } });
  } catch (e) {
    await audit(`payout_run.${body.action}_failed`, { error: e instanceof Error ? e.message.slice(0, 200) : "unknown" });
    return payoutErrorResponse(e, `${body.action} the payout run`);
  }
}

/** Delete a draft run. */
export async function DELETE(_req: Request, ctx: Ctx) {
  const guard = await requireMoneyAdminApi();
  if ("error" in guard) return guard.error;
  const { session } = guard;
  const params = await requireStringParams(ctx.params, ["id"] as const);
  if (!params.ok) return params.response;
  const run = await prisma.payoutRun.findUnique({ where: { id: params.value.id }, select: { id: true, clinicId: true } });
  if (!run) return NextResponse.json({ error: "Payout run not found." }, { status: 404 });
  try {
    await deleteRun(run.id);
    await logAudit({ actorId: session.user.id, actorRole: session.user.originalRole, clinicId: run.clinicId, action: "payout_run.delete", targetType: "PayoutRun", targetId: run.id });
    return NextResponse.json({ data: { ok: true } });
  } catch (e) {
    return payoutErrorResponse(e, "delete the payout run");
  }
}
