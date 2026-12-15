import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { authenticateClinicApi, pageParams } from "@/lib/clinic-api/keys";

export const dynamic = "force-dynamic";

/**
 * GET /api/v1/clinic/payouts?limit&cursor
 * What RevOS paid the clinic, newest first, with the payout run's period when
 * it came from one.
 */
export async function GET(req: Request) {
  const caller = await authenticateClinicApi(req, "payouts");
  if ("error" in caller) return caller.error;
  const { limit, cursor } = pageParams(new URL(req.url));
  const rows = await prisma.clinicPayout.findMany({
    where: { clinicId: caller.clinicId },
    orderBy: [{ paidOn: "desc" }, { id: "desc" }],
    take: limit + 1,
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    select: { id: true, amountCents: true, paidOn: true, payoutRun: { select: { id: true, periodStart: true, periodEnd: true } } },
  }).catch(() => null);
  if (!rows) return NextResponse.json({ error: "Unknown cursor." }, { status: 400 });
  const page = rows.slice(0, limit);
  return NextResponse.json({
    data: page.map((p) => ({
      id: p.id,
      amountCents: p.amountCents,
      paidOn: p.paidOn.toISOString().slice(0, 10),
      period: p.payoutRun ? { runId: p.payoutRun.id, from: p.payoutRun.periodStart.toISOString().slice(0, 10), to: p.payoutRun.periodEnd.toISOString().slice(0, 10) } : null,
    })),
    nextCursor: rows.length > limit ? page[page.length - 1].id : null,
  });
}
