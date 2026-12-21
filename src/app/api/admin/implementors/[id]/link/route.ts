import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireSuperAdminApi } from "@/lib/api-guard";
import { logAudit } from "@/lib/audit";
import { createFlashLink, flashLinkUrl, revokeFlashLink } from "@/lib/implementors/flash-link";

export const dynamic = "force-dynamic";

/** Make (or replace) an implementor's public flash link. Super admins only. */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const g = await requireSuperAdminApi();
  if ("error" in g) return g.error;
  const { id } = await ctx.params;
  const imp = await prisma.implementor.findUnique({ where: { id }, select: { id: true, isActive: true, flashLinkHash: true } });
  if (!imp) return NextResponse.json({ error: "Not found" }, { status: 404 });
  if (!imp.isActive) return NextResponse.json({ error: "Activate the implementor first." }, { status: 409 });
  let token: string;
  try {
    token = await createFlashLink(id);
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : "Couldn't make the link." }, { status: 409 });
  }
  await logAudit({
    actorId: g.session.user.id,
    actorRole: g.session.user.originalRole,
    action: "implementor.flash_link.create",
    targetType: "Implementor",
    targetId: id,
    metadata: { replaced: !!imp.flashLinkHash },
  });
  return NextResponse.json({ data: { url: flashLinkUrl(token, new URL(req.url).origin) } });
}

/** Turn an implementor's link off. */
export async function DELETE(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const g = await requireSuperAdminApi();
  if ("error" in g) return g.error;
  const { id } = await ctx.params;
  const imp = await prisma.implementor.findUnique({ where: { id }, select: { id: true } });
  if (!imp) return NextResponse.json({ error: "Not found" }, { status: 404 });
  await revokeFlashLink(id);
  await logAudit({ actorId: g.session.user.id, actorRole: g.session.user.originalRole, action: "implementor.flash_link.revoke", targetType: "Implementor", targetId: id });
  return NextResponse.json({ ok: true });
}
