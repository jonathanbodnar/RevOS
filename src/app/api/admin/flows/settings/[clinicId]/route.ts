import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireSuperAdminApi } from "@/lib/api-guard";
import { requireStringParams } from "@/lib/route-params";
import { saveFlowSettings } from "@/lib/flows/config";
import { cardDaysProblem, FlowSettingsInput } from "@/lib/flows/settings";

export const dynamic = "force-dynamic";

/**
 * Save one clinic's flow settings (Admin → Flows → the clinic): message
 * templates (each checked before it saves), timings, the no-show fee, the
 * win-back delays and the desk's call script. null = back to the default.
 * Super admins only.
 */
export async function PUT(req: Request, ctx: { params: Promise<{ clinicId: string }> }) {
  const guard = await requireSuperAdminApi();
  if ("error" in guard) return guard.error;
  const params = await requireStringParams(ctx.params, ["clinicId"] as const);
  if (!params.ok) return params.response;
  const { clinicId } = params.value;
  const clinic = await prisma.clinic.findUnique({ where: { id: clinicId }, select: { id: true } });
  if (!clinic) return NextResponse.json({ error: "Clinic not found" }, { status: 404 });

  const parsed = FlowSettingsInput.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return NextResponse.json({ error: issue ? `${issue.path.join(".") || "input"}: ${issue.message}` : "Invalid input" }, { status: 400 });
  }
  if (parsed.data.cardRequestDays) {
    const problem = cardDaysProblem(parsed.data.cardRequestDays);
    if (problem) return NextResponse.json({ error: problem }, { status: 400 });
  }
  const res = await saveFlowSettings({
    clinicId,
    patch: parsed.data,
    userId: guard.session.user.id,
    role: guard.session.user.originalRole,
  });
  if (!res.ok) return NextResponse.json({ error: res.error, problems: res.problems }, { status: 400 });
  return NextResponse.json({ data: { changed: res.changed } });
}
