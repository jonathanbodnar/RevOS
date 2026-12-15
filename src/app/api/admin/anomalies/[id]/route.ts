import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { requireSuperAdminApi } from "@/lib/api-guard";
import { requireStringParams } from "@/lib/route-params";
import { logAudit } from "@/lib/audit";
import { encryptField } from "@/lib/encryption";

export const dynamic = "force-dynamic";

const Body = z.object({
  action: z.enum(["resolve", "snooze", "reopen", "note"]),
  note: z.string().max(1000).nullable().optional(),
  snoozeDays: z.number().int().min(1).max(90).optional(),
});

/**
 * Work an anomaly: resolve it (it stays resolved until its facts change),
 * snooze it for some days, reopen it, or just keep a note on it.
 */
export async function PATCH(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const guard = await requireSuperAdminApi();
  if ("error" in guard) return guard.error;
  const params = await requireStringParams(ctx.params, ["id"] as const);
  if (!params.ok) return params.response;
  const parsed = Body.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) return NextResponse.json({ error: "Invalid input" }, { status: 400 });
  const { action, note, snoozeDays } = parsed.data;
  const { session } = guard;

  const row = await prisma.anomaly.findUnique({ where: { id: params.value.id }, select: { id: true, kind: true, clinicId: true, status: true } });
  if (!row) return NextResponse.json({ error: "Not found" }, { status: 404 });
  const now = new Date();
  const notePatch = note !== undefined ? { note: note?.trim() ? encryptField(note.trim()) : null } : {};
  const data =
    action === "resolve"
      ? { status: "resolved", resolvedAt: now, resolvedById: session.user.id, snoozedUntil: null, ...notePatch }
      : action === "snooze"
        ? { status: "snoozed", snoozedUntil: new Date(now.getTime() + (snoozeDays ?? 7) * 86_400_000), ...notePatch }
        : action === "reopen"
          ? { status: "open", resolvedAt: null, resolvedById: null, snoozedUntil: null, ...notePatch }
          : notePatch;
  await prisma.anomaly.update({ where: { id: row.id }, data });
  await logAudit({
    actorId: session.user.id,
    actorRole: session.user.originalRole,
    clinicId: row.clinicId,
    action: `anomaly.${action}`,
    targetType: "Anomaly",
    targetId: row.id,
    metadata: { kind: row.kind, from: row.status, ...(action === "snooze" ? { days: snoozeDays ?? 7 } : {}), hasNote: !!note?.trim() },
  });
  return NextResponse.json({ ok: true });
}
