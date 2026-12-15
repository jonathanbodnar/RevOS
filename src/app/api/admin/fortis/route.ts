import { NextResponse } from "next/server";
import { z } from "zod";
import { requireSuperAdminApi } from "@/lib/api-guard";
import { logAudit } from "@/lib/audit";
import { linkCardsToFortis, migrationStatus, moveBillingToFortis } from "@/lib/fortis-migration";
import { runBilling } from "@/lib/billing";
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
  z.object({ action: z.literal("billing_preview") }),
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
      case "billing_preview":
        return NextResponse.json({ data: await runBilling({ dryRun: true }) });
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
