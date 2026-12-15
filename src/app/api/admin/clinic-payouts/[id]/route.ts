import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getSession } from "@/lib/session";
import { logAudit } from "@/lib/audit";

export async function DELETE(
  _req: Request,
  ctx: { params: Promise<{ id: string }> },
) {
  const session = await getSession();
  if (session?.user?.originalRole !== "SUPER_ADMIN" && session?.user?.originalRole !== "BILLING_DEPT") {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  const { id } = await ctx.params;
  if (typeof id !== "string" || !id) return NextResponse.json({ error: "Invalid path parameter: id" }, { status: 400 });
  const payout = await prisma.clinicPayout.findUnique({ where: { id }, select: { id: true, payoutRun: { select: { id: true } } } });
  if (!payout) return NextResponse.json({ error: "Payout not found" }, { status: 404 });
  // A payout run's payout is undone by reopening the run (super admins).
  if (payout.payoutRun) {
    return NextResponse.json({ error: "This payout belongs to a payout run. Reopen the run instead." }, { status: 409 });
  }
  await prisma.clinicPayout.delete({ where: { id } });

  await logAudit({
    actorId: session.user.id,
    actorRole: "SUPER_ADMIN",
    clinicId: null,
    action: "clinic_payout.delete",
    targetType: "ClinicPayout",
    targetId: id,
  });

  return NextResponse.json({ ok: true });
}
