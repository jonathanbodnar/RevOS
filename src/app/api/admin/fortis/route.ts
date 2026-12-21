import { NextResponse } from "next/server";
import { z } from "zod";
import { requireSuperAdminApi } from "@/lib/api-guard";
import { logAudit } from "@/lib/audit";
import { linkCardsToFortis, migrationStatus } from "@/lib/fortis-migration";
import { prisma } from "@/lib/prisma";
import { fortis, FORTIS_ID } from "@/lib/fortis";
import { runBilling, settleFoundAttempt } from "@/lib/billing";
import { scanUnmatchedPayments } from "@/lib/payment-scan";
import { explainSale, FixError, linkCharge, RECORD_KINDS, recordRefund, recordSale, removeDuplicate, unexplainSale } from "@/lib/payment-fix";
import { payments } from "@/lib/payments";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * Admin → Fortis billing (super admins): status, link saved cards (dry run
 * first; safe to repeat, see src/lib/fortis-migration.ts), the billing
 * preview, settling a charge that got no answer, the unmatched-payments
 * scan and its fixes (src/lib/payment-fix.ts; each writes a fortis_scan.*
 * audit row). Other audit actions keep their fortis_move.* names.
 */
// Charge and patient ids: cuids, and UUIDs on rows from before RevOS 2.
const CUID = z.string().regex(/^[a-z0-9-]{20,40}$/i);
const FORTIS_TXN = z.string().regex(FORTIS_ID);
const Body = z.discriminatedUnion("action", [
  z.object({ action: z.literal("status") }),
  z.object({ action: z.literal("link_cards"), dryRun: z.boolean() }),
  z.object({ action: z.literal("billing_preview") }),
  z.object({
    action: z.literal("resolve_attempt"),
    attemptId: z.string().min(1).max(40),
    outcome: z.enum(["charged", "not_charged"]),
    fortisTransactionId: z.string().regex(FORTIS_ID).optional(),
  }),
  z.object({
    action: z.literal("scan"),
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  }),
  z.object({ action: z.literal("fix_link"), chargeId: CUID, fortisTransactionId: FORTIS_TXN }),
  z.object({ action: z.literal("fix_remove_duplicate"), chargeId: CUID }),
  z.object({ action: z.literal("fix_record"), fortisTransactionId: FORTIS_TXN, customerId: CUID, kind: z.enum(RECORD_KINDS) }),
  z.object({ action: z.literal("fix_record_refund"), fortisTransactionId: FORTIS_TXN, expectChargeId: CUID.optional() }),
  z.object({ action: z.literal("fix_explain"), fortisTransactionId: FORTIS_TXN, reason: z.string().trim().min(3).max(300) }),
  z.object({ action: z.literal("fix_unexplain"), fortisTransactionId: FORTIS_TXN }),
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
      case "fix_link":
        return NextResponse.json({ data: await linkCharge(body, actor) });
      case "fix_remove_duplicate":
        return NextResponse.json({ data: await removeDuplicate(body, actor) });
      case "fix_record":
        return NextResponse.json({ data: await recordSale(body, actor) });
      case "fix_record_refund":
        return NextResponse.json({ data: await recordRefund(body, actor) });
      case "fix_explain":
        return NextResponse.json({ data: await explainSale(body, actor) });
      case "fix_unexplain":
        return NextResponse.json({ data: await unexplainSale(body, actor) });
    }
  } catch (e) {
    if (e instanceof FixError) {
      await logAudit({
        actorId: actor.id,
        actorRole: actor.role,
        clinicId: null,
        action: "fortis_scan.refused",
        targetType: "Charge",
        targetId: "chargeId" in body ? body.chargeId : "fortisTransactionId" in body ? body.fortisTransactionId : null,
        metadata: { fix: body.action, why: e.message },
      });
      return NextResponse.json({ error: e.message }, { status: e.status });
    }
    const msg = e instanceof Error ? e.message : "Failed.";
    console.error(`[admin/fortis] ${body.action} failed`, msg);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
