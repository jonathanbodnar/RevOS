import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { requireClinicApi } from "@/lib/api-guard";
import { logAudit } from "@/lib/audit";
import { assignDefaultProvider } from "@/lib/default-provider";
import { storablePhone } from "@/lib/phone";
import { rematchInBodyTestsForCustomer } from "@/lib/inbody-ingest";

const Body = z.object({
  firstName: z.string().max(80).optional().default(""),
  lastName: z.string().max(80).optional().default(""),
  email: z.string().email().optional().or(z.literal("")).default(""),
  phone: z.string().max(40).optional().default(""),
  address: z.string().max(200).optional().default(""),
  city: z.string().max(80).optional().default(""),
  state: z.string().max(80).optional().default(""),
  zip: z.string().max(20).optional().default(""),
});

export async function POST(req: Request) {
  const guard = await requireClinicApi();
  if ("error" in guard) return guard.error;
  const { session, clinicId } = guard;

  const parsed = Body.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid input", details: parsed.error.flatten() },
      { status: 400 },
    );
  }
  const d = parsed.data;

  // One record per person per clinic: the same email in this clinic is the
  // same patient (cards are saved per record, so a duplicate would split them).
  if (d.email) {
    const existing = await prisma.customer.findFirst({
      where: { clinicId, email: { equals: d.email, mode: "insensitive" } },
      orderBy: { createdAt: "asc" },
      select: { id: true },
    });
    if (existing) {
      return NextResponse.json({ data: { id: existing.id } }, { status: 200 });
    }
  }

  const customer = await prisma.customer.create({
    data: {
      clinicId,
      firstName: d.firstName || null,
      lastName: d.lastName || null,
      email: d.email || null,
      phone: storablePhone(d.phone || null),
      address: d.address || null,
      city: d.city || null,
      state: d.state || null,
      zip: d.zip || null,
    },
  });

  await logAudit({
    actorId: session.user.id,
    actorRole: session.user.originalRole,
    clinicId,
    action: "customer.create",
    targetType: "Customer",
    targetId: customer.id,
  });

  await assignDefaultProvider(customer.id, clinicId);

  // The InBody scan usually lands at check-in, ~an hour before this record is
  // created at checkout, so pairing found nothing at ingest time. Claim those
  // stranded scans now. Fire-and-forget: never fail a customer create over it.
  rematchInBodyTestsForCustomer(customer.id).catch((err) => {
    // eslint-disable-next-line no-console
    console.error("[inbody] re-match after customer.create failed", err);
  });

  return NextResponse.json({ data: { id: customer.id } }, { status: 201 });
}
