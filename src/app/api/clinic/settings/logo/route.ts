import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { requireClinicAdminApi } from "@/lib/api-guard";

const Body = z.object({
  logo: z.string().min(1),
});

// Clinic admins (and impersonating super admins) only; never providers.
export async function POST(req: Request) {
  const guard = await requireClinicAdminApi();
  if ("error" in guard) return guard.error;
  const { clinicId } = guard;

  const parsed = Body.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid input" }, { status: 400 });
  }

  const clinic = await prisma.clinic.update({
    where: { id: clinicId },
    data: { logoUrl: parsed.data.logo },
    select: { id: true, logoUrl: true },
  });

  return NextResponse.json(clinic);
}

export async function DELETE() {
  const guard = await requireClinicAdminApi();
  if ("error" in guard) return guard.error;
  const { clinicId } = guard;

  const clinic = await prisma.clinic.update({
    where: { id: clinicId },
    data: { logoUrl: null },
    select: { id: true, logoUrl: true },
  });

  return NextResponse.json(clinic);
}
