import { NextResponse } from "next/server";
import { z } from "zod";
import { requireSuperAdminApi } from "@/lib/api-guard";
import { logAudit } from "@/lib/audit";
import { linkCardsToFortis, migrationStatus, moveBillingToFortis, moveOneSubscription, recheckMoving } from "@/lib/fortis-migration";
import { prisma } from "@/lib/prisma";
import { fortis, FORTIS_ID } from "@/lib/fortis";
import { runBilling, settleFoundAttempt } from "@/lib/billing";
import { scanUnmatchedPayments } from "@/lib/payment-scan";
import { payments } from "@/lib/payments";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * Admin → Fortis move (super admins). Every action has a dry run; the real
 * runs are safe to repeat (see src/lib/fortis-migration.ts).
 */
const Body = z.discriminatedUnion("action", [
  z.object({ action: z.literal("status") }),
  z.object({ action: z.literal("link_cards"), dryRun: z.boolean() }),
  z.object({ action: z.literal("move"), dryRun: z.boolean(), limit: z.number().int().min(1).max(200).default(25) }),
  // One chosen subscription (a soft first move). It may be due as soon as 2
  // hours out: LunarPay only charges at its nightly 02:00 UTC run, and the
  // move confirms LunarPay's cancel before RevOS takes it.
  z.object({ action: z.literal("move_one"), subscriptionId: z.string().min(1).max(40), dryRun: z.boolean() }),
  z.object({ action: z.literal("billing_preview") }),
  z.object({
    action: z.literal("resolve_attempt"),
    attemptId: z.string().min(1).max(40),
    outcome: z.enum(["charged", "not_charged"]),
    fortisTransactionId: z.string().regex(FORTIS_ID).optional(),
  }),
  z.object({ action: z.literal("recheck_moving"), kind: z.enum(["subscription", "schedule"]), id: z.string().min(1).max(40) }),
  z.object({
    action: z.literal("scan"),
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  }),
]);

export async function POST(req: Request) {
  const guard = await requireSuperAdminApi();
  if ("error" in guard) return guard.error;
  const { session } = guard;
  const parsed = Body.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) return NextResponse.json({ error: "Invalid input" }, { status: 400 });
  const body = parsed.data;
  const actor = { id: session.user.id, role: session.user.originalRole };

  if (body.action !== "status" && !payments.configured()) {
    return NextResponse.json({ error: "Fortis isn't configured on the server yet (FORTIS_* variables)." }, { status: 503 });
  }

  try {
    switch (body.action) {
      case "status":
        return NextResponse.json({ data: { ...(await migrationStatus()), fortisConfigured: payments.configured() } });
      case "link_cards":
        return NextResponse.json({ data: await linkCardsToFortis({ dryRun: body.dryRun }) });
      case "move":
        return NextResponse.json({ data: await moveBillingToFortis({ dryRun: body.dryRun, limit: body.limit, actor }) });
      case "move_one":
        return NextResponse.json({
          data: [await moveOneSubscription(body.subscriptionId, { dryRun: body.dryRun, actor, minDaysAhead: 2 / 24 })],
        });
      case "billing_preview":
        return NextResponse.json({ data: await runBilling({ dryRun: true }) });
      case "resolve_attempt": {
        const a = await prisma.billingAttempt.findUnique({ where: { id: body.attemptId } });
        if (!a || !["unknown", "pending"].includes(a.status) || a.kind === "checkout") {
          return NextResponse.json({ error: "That attempt isn't waiting to be resolved." }, { status: 404 });
        }
        if (body.outcome === "charged") {
          // Check the transaction in Fortis before recording it.
          if (!body.fortisTransactionId) return NextResponse.json({ error: "Enter the Fortis transaction id." }, { status: 400 });
          const t = await fortis.getTransaction(body.fortisTransactionId);
          const sc = t.status_code ?? t.status_id;
          if (!((sc === 101 || sc === 102) && t.reason_code_id === 1000)) {
            return NextResponse.json({ error: `That Fortis transaction isn't an approved charge (status ${sc}, code ${t.reason_code_id}).` }, { status: 400 });
          }
          if (Math.round(t.transaction_amount ?? 0) !== a.amountCents) {
            return NextResponse.json({ error: `That transaction is for ${t.transaction_amount} cents; this charge was ${a.amountCents}.` }, { status: 400 });
          }
          if (await prisma.charge.findUnique({ where: { fortisTransactionId: body.fortisTransactionId } })) {
            return NextResponse.json({ error: "That Fortis transaction is already recorded on another charge." }, { status: 409 });
          }
          await settleFoundAttempt(a, { id: body.fortisTransactionId, amount: a.amountCents, type: "cc" });
        } else {
          // "Not charged": only if Fortis has no transaction for it.
          const found = await payments.findCharge(a.id).catch(() => "error" as const);
          if (found) {
            return NextResponse.json(
              { error: found === "error" ? "Couldn't check Fortis; try again." : `Fortis does have this charge (${found.id}). Choose "Fortis charged it".` },
              { status: 409 },
            );
          }
          await prisma.billingAttempt.update({ where: { id: a.id }, data: { status: "void", error: `marked not charged by ${actor.id}` } });
        }
        await logAudit({
          actorId: actor.id,
          actorRole: actor.role,
          clinicId: null,
          action: "fortis_move.resolve_attempt",
          targetType: "BillingAttempt",
          targetId: a.id,
          metadata: { outcome: body.outcome, fortisTransactionId: body.fortisTransactionId ?? null, kind: a.kind, periodKey: a.periodKey },
        });
        return NextResponse.json({ data: { ok: true } });
      }
      case "recheck_moving":
        return NextResponse.json({ data: await recheckMoving(body.kind, body.id, actor) });
      case "scan": {
        const from = new Date(`${body.from}T00:00:00Z`);
        const to = new Date(`${body.to}T23:59:59Z`);
        const data = await scanUnmatchedPayments({ from, to });
        await logAudit({
          actorId: actor.id,
          actorRole: actor.role,
          clinicId: null,
          action: "fortis_move.scan",
          targetType: "Charge",
          targetId: "ALL",
          metadata: {
            from: body.from,
            to: body.to,
            fortisTotal: data.fortis.total,
            inFortisNotRevos: data.inFortisNotRevos.length,
            inRevosNotFortis: data.inRevosNotFortis.length,
            madeOutsideRevos: data.madeOutsideRevos.length,
            refundsNotInRevos: data.refundsNotInRevos.length,
          },
        });
        return NextResponse.json({ data });
      }
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : "Failed.";
    console.error(`[admin/fortis] ${body.action} failed`, msg);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
