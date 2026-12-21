import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { requireSuperAdminApi } from "@/lib/api-guard";
import { logAudit } from "@/lib/audit";
import { DAY_RE } from "@/lib/schedule/team";
import { grantFlashAccess, setImplementorDays } from "@/lib/implementors/assignments";

export const dynamic = "force-dynamic";

const Body = z.object({
  from: z.string().regex(DAY_RE),
  to: z.string().regex(DAY_RE),
  /** A clinic id, "off", or "default" (back to their usual clinic). */
  set: z.string().min(1).max(40),
  hours: z.string().max(40).nullable().optional(),
});

/**
 * Where an implementor is for a range of days (Admin → Implementors → their
 * calendar): a clinic, off, or back to their usual clinic. Super admins only.
 */
export async function PUT(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const g = await requireSuperAdminApi();
  if ("error" in g) return g.error;
  const { id } = await ctx.params;
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Invalid input" }, { status: 400 });
  const { from, to, set, hours } = parsed.data;
  if (from > to) return NextResponse.json({ error: "The first day must come before the last." }, { status: 400 });
  if (set !== "off" && set !== "default") {
    const clinic = await prisma.clinic.findUnique({ where: { id: set }, select: { isActive: true } });
    if (!clinic?.isActive) return NextResponse.json({ error: "That clinic isn't active." }, { status: 400 });
  }
  try {
    const r = await setImplementorDays({ implementorId: id, from, to, to_: set, hours, actorId: g.session.user.id });
    if (set !== "off" && set !== "default") await grantFlashAccess(id, [set]);
    await logAudit({
      actorId: g.session.user.id,
      actorRole: g.session.user.originalRole,
      action: "implementor.days.set",
      targetType: "Implementor",
      targetId: id,
      metadata: { from, to, set: set === "off" || set === "default" ? set : "clinic", clinicId: set === "off" || set === "default" ? null : set, ...r },
    });
    return NextResponse.json({ data: r });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : "Couldn't save." }, { status: 400 });
  }
}
