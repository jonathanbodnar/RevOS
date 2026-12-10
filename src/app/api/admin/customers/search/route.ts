import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { requireSuperAdminApi } from "@/lib/api-guard";
import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import { cardLastFour, cardMatchLabel, customersByCard, type CardMatch } from "@/lib/card-search";

export const dynamic = "force-dynamic";

/** Lightweight customer search (name / email / phone / card last 4) across all clinics. */
export async function GET(req: NextRequest) {
  const guard = await requireSuperAdminApi();
  if ("error" in guard) return guard.error;

  const q = (req.nextUrl.searchParams.get("q") || "").trim();
  if (q.length < 2) return NextResponse.json({ results: [] });
  const last4 = cardLastFour(q);

  // Cross-clinic PII search is a PHI access — log it (query term, not results).
  await logAudit({
    actorId: guard.session.user.id,
    actorRole: guard.session.user.originalRole,
    clinicId: null,
    action: "customer.search",
    targetType: "Customer",
    targetId: null,
    metadata: { queryLength: q.length, byCard: !!last4 },
  });

  const includeInactive =
    req.nextUrl.searchParams.get("includeInactive") === "1";
  const digits = q.replace(/\D+/g, "");
  const phoneMatches =
    digits.length >= 3
      ? await prisma.$queryRaw<{ id: string }[]>(Prisma.sql`
          SELECT id
          FROM "Customer"
          WHERE regexp_replace(coalesce(phone, ''), '\\D', '', 'g') LIKE ${`%${digits}%`}
          LIMIT 40
        `)
      : [];
  const phoneMatchIds = phoneMatches.map((customer) => customer.id);
  // Saved cards (current or removed) ending in those four digits.
  const cardMatches = last4 ? await customersByCard(last4) : new Map<string, CardMatch>();
  const cardMatchIds = [...cardMatches.keys()];

  const select = {
    id: true,
    firstName: true,
    lastName: true,
    email: true,
    phone: true,
    isActive: true,
    clinicId: true,
    clinic: { select: { name: true } },
  } satisfies Prisma.CustomerSelect;
  const byText = await prisma.customer.findMany({
    where: {
      ...(includeInactive ? {} : { isActive: true }),
      OR: [
        { firstName: { contains: q, mode: "insensitive" } },
        { lastName: { contains: q, mode: "insensitive" } },
        { email: { contains: q, mode: "insensitive" } },
        ...(phoneMatchIds.length > 0 ? [{ id: { in: phoneMatchIds } }] : []),
      ],
    },
    orderBy: [{ lastName: "asc" }, { firstName: "asc" }],
    select,
    take: 40,
  });
  // Card matches are looked up on their own and listed first, so phone numbers
  // that happen to contain the same four digits can't push them off the list.
  const byCard = cardMatchIds.length
    ? await prisma.customer.findMany({
        where: { id: { in: cardMatchIds }, ...(includeInactive ? {} : { isActive: true }) },
        orderBy: [{ lastName: "asc" }, { firstName: "asc" }],
        select,
      })
    : [];
  const customers = [...byCard, ...byText.filter((c) => !cardMatches.has(c.id))].slice(0, 40);

  return NextResponse.json({
    results: customers.map((c) => ({
      id: c.id,
      label:
        [c.firstName, c.lastName].filter(Boolean).join(" ").trim() ||
        c.email ||
        c.id,
      email: c.email,
      phone: c.phone,
      clinic: c.clinic?.name ?? null,
      clinicId: c.clinicId,
      isActive: c.isActive,
      card: cardMatches.has(c.id) ? cardMatchLabel(cardMatches.get(c.id)!) : null,
    })),
  });
}
