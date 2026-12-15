import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { requireClinicAdminApi } from "@/lib/api-guard";
import { logAudit } from "@/lib/audit";
import { generateApiKey } from "@/lib/clinic-api/keys";

export const dynamic = "force-dynamic";

const Body = z.object({ name: z.string().trim().min(1, "Name the key.").max(60) });

/** At most this many live keys per clinic. */
const MAX_KEYS = 10;

/**
 * Make a read-only API key for the active clinic (clinic admins and super
 * admins; never providers). The key is in this response only; RevOS keeps a
 * hash of it.
 */
export async function POST(req: Request) {
  const guard = await requireClinicAdminApi();
  if ("error" in guard) return guard.error;
  const { session, clinicId } = guard;
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Invalid input" }, { status: 400 });
  const live = await prisma.clinicApiKey.count({ where: { clinicId, revokedAt: null } });
  if (live >= MAX_KEYS) return NextResponse.json({ error: `A clinic can have ${MAX_KEYS} keys. Revoke one first.` }, { status: 409 });
  const { key, prefix, keyHash } = generateApiKey();
  const row = await prisma.clinicApiKey.create({ data: { clinicId, name: parsed.data.name, prefix, keyHash, createdById: session.user.id } });
  await logAudit({
    actorId: session.user.id,
    actorRole: session.user.originalRole,
    clinicId,
    action: "clinic_api_key.create",
    targetType: "ClinicApiKey",
    targetId: row.id,
    metadata: { name: row.name, prefix },
  });
  return NextResponse.json({ data: { id: row.id, name: row.name, prefix, key } }, { status: 201 });
}
