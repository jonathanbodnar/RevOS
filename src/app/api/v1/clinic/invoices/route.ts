import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { authenticateClinicApi, pageParams } from "@/lib/clinic-api/keys";

export const dynamic = "force-dynamic";

const STATUSES = ["open", "paid", "void"];

/**
 * GET /api/v1/clinic/invoices?status=open|paid|void&limit&cursor
 * What the clinic owes RevOS for money it collected itself: amount, paid,
 * remaining and status, newest first.
 */
export async function GET(req: Request) {
  const caller = await authenticateClinicApi(req, "invoices");
  if ("error" in caller) return caller.error;
  const url = new URL(req.url);
  const status = url.searchParams.get("status");
  if (status && !STATUSES.includes(status)) return NextResponse.json({ error: "status must be open, paid or void." }, { status: 400 });
  const { limit, cursor } = pageParams(url);
  const rows = await prisma.clinicInvoice.findMany({
    where: { clinicId: caller.clinicId, ...(status ? { status } : {}) },
    orderBy: [{ issuedOn: "desc" }, { id: "desc" }],
    take: limit + 1,
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    select: { id: true, number: true, issuedOn: true, dueOn: true, amountCents: true, paidCents: true, status: true, kind: true },
  }).catch(() => null);
  if (!rows) return NextResponse.json({ error: "Unknown cursor." }, { status: 400 });
  const page = rows.slice(0, limit);
  return NextResponse.json({
    data: page.map((i) => ({
      id: i.id,
      number: i.number,
      issuedOn: i.issuedOn.toISOString().slice(0, 10),
      dueOn: i.dueOn?.toISOString().slice(0, 10) ?? null,
      amountCents: i.amountCents,
      paidCents: i.paidCents,
      remainingCents: i.status === "void" ? 0 : Math.max(0, i.amountCents - i.paidCents),
      status: i.status,
      kind: i.kind,
    })),
    nextCursor: rows.length > limit ? page[page.length - 1].id : null,
  });
}
