import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { getSession } from "@/lib/session";
import { logAudit } from "@/lib/audit";
import { parseMoneyInputToCents } from "@/lib/format";
import { centralDay, dayOf, dayToDate, isDay } from "@/lib/payouts/rules";

export const dynamic = "force-dynamic";

async function guard() {
  const session = await getSession();
  if (session?.user?.originalRole !== "SUPER_ADMIN" && session?.user?.originalRole !== "BILLING_DEPT") return null;
  return session;
}

const PostBody = z.object({
  clinicId: z.string().min(1),
  amount: z.string().min(1),
  paidOn: z.string().optional(), // YYYY-MM-DD
  note: z.string().max(300).optional(),
});

export async function POST(req: Request) {
  const session = await guard();
  if (!session) return NextResponse.json({ error: "Forbidden" }, { status: 403 });

  const parsed = PostBody.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid input" }, { status: 400 });
  }
  const cents = parseMoneyInputToCents(parsed.data.amount);
  if (cents === null || cents <= 0) {
    return NextResponse.json({ error: "Invalid amount" }, { status: 400 });
  }
  if (parsed.data.paidOn && !isDay(parsed.data.paidOn)) {
    return NextResponse.json({ error: "Invalid date" }, { status: 400 });
  }
  const paidOnDay = parsed.data.paidOn ?? centralDay(new Date());

  // Once payout runs pay a clinic, a payout recorded by hand would be paid
  // again by a run (runs don't subtract it). Only days before its runs start.
  const firstRun = await prisma.payoutRun.findFirst({
    where: { clinicId: parsed.data.clinicId },
    orderBy: { periodStart: "asc" },
    select: { periodStart: true },
  });
  if (firstRun && paidOnDay >= dayOf(firstRun.periodStart)) {
    return NextResponse.json(
      {
        error: `Payout runs pay this clinic from ${dayOf(firstRun.periodStart)} on, so record this by settling its run on the Payouts page. A payout from before then can still be recorded here.`,
        code: "covered_by_payout_runs",
      },
      { status: 409 },
    );
  }

  const created = await prisma.clinicPayout.create({
    data: {
      clinicId: parsed.data.clinicId,
      amountCents: cents,
      paidOn: parsed.data.paidOn ? dayToDate(parsed.data.paidOn) : new Date(),
      note: parsed.data.note?.trim() || null,
      createdById: session.user.id,
    },
  });

  await logAudit({
    actorId: session.user.id,
    actorRole: "SUPER_ADMIN",
    clinicId: parsed.data.clinicId,
    action: "clinic_payout.create",
    targetType: "ClinicPayout",
    targetId: created.id,
    metadata: { amountCents: cents },
  });

  return NextResponse.json({ data: { id: created.id } }, { status: 201 });
}
