import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import { requireSuperAdminApi } from "@/lib/api-guard";
import { parseMoneyInputToCents } from "@/lib/format";
import { requireStringParams } from "@/lib/route-params";
import { setAutomations } from "@/lib/payouts/automations";
import { centralDay, isDay } from "@/lib/payouts/rules";
import { payoutErrorResponse } from "@/lib/payouts/guard";

export const dynamic = "force-dynamic";

const Body = z.object({
  enabled: z.boolean(),
  /** Dollars a month, e.g. "300". */
  monthly: z.string().max(20).default("300"),
  startOn: z.string().refine(isDay, "Pick a start date.").optional(),
});

/**
 * Turn the RevOS Automations tier on or off for a clinic, or change its fee.
 * The fee is taken out of what RevOS owes the clinic each month it's on; it
 * isn't charged to a card and doesn't switch any feature on.
 */
export async function PUT(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const guard = await requireSuperAdminApi();
  if ("error" in guard) return guard.error;
  const { session } = guard;
  const params = await requireStringParams(ctx.params, ["id"] as const);
  if (!params.ok) return params.response;
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Invalid input" }, { status: 400 });
  const clinic = await prisma.clinic.findUnique({ where: { id: params.value.id }, select: { id: true } });
  if (!clinic) return NextResponse.json({ error: "Clinic not found" }, { status: 404 });
  const cents = parseMoneyInputToCents(parsed.data.monthly);
  if (parsed.data.enabled && (cents === null || cents <= 0)) {
    return NextResponse.json({ error: "Enter a monthly fee above $0." }, { status: 400 });
  }
  try {
    const change = await setAutomations({
      clinicId: clinic.id,
      enabled: parsed.data.enabled,
      monthlyCents: cents ?? 0,
      startOn: parsed.data.startOn ?? null,
      actorId: session.user.id,
      today: centralDay(new Date()),
    });
    if (change.action !== "unchanged") {
      await logAudit({
        actorId: session.user.id,
        actorRole: session.user.originalRole,
        clinicId: clinic.id,
        action: "clinic.automations.update",
        targetType: "Clinic",
        targetId: clinic.id,
        metadata: { ...change, enabled: parsed.data.enabled, monthlyCents: cents, startOn: parsed.data.startOn ?? null },
      });
    }
    return NextResponse.json({ data: change });
  } catch (e) {
    return payoutErrorResponse(e, "save the Automations tier");
  }
}
