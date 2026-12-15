import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { authenticateClinicApi, pageParams } from "@/lib/clinic-api/keys";
import { personName } from "@/lib/payouts/ledger";

export const dynamic = "force-dynamic";

/**
 * GET /api/v1/clinic/subscriptions?status=active|cancelled&limit&cursor
 * The clinic's plans: status, amount, how often, the next charge date and how
 * it ended. No cards and no payment details.
 */
export async function GET(req: Request) {
  const caller = await authenticateClinicApi(req, "subscriptions");
  if ("error" in caller) return caller.error;
  const url = new URL(req.url);
  const status = url.searchParams.get("status");
  if (status && status !== "active" && status !== "cancelled") {
    return NextResponse.json({ error: "status must be active or cancelled." }, { status: 400 });
  }
  const { limit, cursor } = pageParams(url);
  const rows = await prisma.subscription.findMany({
    where: { clinicId: caller.clinicId, ...(status ? { status } : {}) },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: limit + 1,
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    select: {
      id: true,
      status: true,
      amountCents: true,
      frequency: true,
      startOn: true,
      nextPaymentOn: true,
      cancelledAt: true,
      cancelReason: true,
      createdAt: true,
      customer: { select: { id: true, firstName: true, lastName: true } },
    },
  }).catch(() => null);
  if (!rows) return NextResponse.json({ error: "Unknown cursor." }, { status: 400 });
  const page = rows.slice(0, limit);
  return NextResponse.json({
    data: page.map((s) => ({
      id: s.id,
      patient: { id: s.customer.id, name: personName(s.customer) },
      status: s.status,
      amountCents: s.amountCents,
      frequency: s.frequency,
      startOn: s.startOn?.toISOString().slice(0, 10) ?? null,
      nextPaymentOn: s.status === "active" ? s.nextPaymentOn?.toISOString().slice(0, 10) ?? null : null,
      cancelledAt: s.cancelledAt?.toISOString() ?? null,
      cancelReason: s.cancelReason,
      createdAt: s.createdAt.toISOString(),
    })),
    nextCursor: rows.length > limit ? page[page.length - 1].id : null,
  });
}
