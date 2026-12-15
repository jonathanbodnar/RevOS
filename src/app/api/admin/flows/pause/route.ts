import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { requireSuperAdminApi } from "@/lib/api-guard";
import { setFlowPaused } from "@/lib/flows/config";
import { FLOW_KEYS } from "@/lib/flows/settings";

export const dynamic = "force-dynamic";

const Body = z.object({
  clinicId: z.string().min(1).max(40),
  flow: z.enum(FLOW_KEYS),
  paused: z.boolean(),
});

/** Pause or resume one flow at one clinic (Admin → Flows). Super admins only. */
export async function POST(req: Request) {
  const guard = await requireSuperAdminApi();
  if ("error" in guard) return guard.error;
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Invalid input" }, { status: 400 });
  const clinic = await prisma.clinic.findUnique({ where: { id: parsed.data.clinicId }, select: { id: true } });
  if (!clinic) return NextResponse.json({ error: "Clinic not found" }, { status: 404 });
  const pausedFlows = await setFlowPaused({
    ...parsed.data,
    userId: guard.session.user.id,
    role: guard.session.user.originalRole,
  });
  return NextResponse.json({ data: { pausedFlows } });
}
