import { NextResponse } from "next/server";
import { logAudit } from "@/lib/audit";
import { FlashEvent } from "@/lib/flash/events";
import { bad, readJson } from "@/lib/flash/route-helpers";
import { requireFlashLinkApi } from "@/lib/implementors/flash-link";

export const dynamic = "force-dynamic";

/** Taps and errors on an implementor's public flash link (the same events as /flash). */
export async function POST(req: Request, ctx: { params: Promise<{ token: string }> }) {
  const g = await requireFlashLinkApi(req, ctx.params);
  if ("error" in g) return g.error;
  const parsed = FlashEvent.safeParse(await readJson(req));
  if (!parsed.success) return bad("Unknown event.");
  const { action, clinicId, ...metadata } = parsed.data;
  await logAudit({
    actorId: null,
    actorRole: "IMPLEMENTOR_LINK",
    clinicId: null,
    action,
    targetType: "Implementor",
    targetId: g.link.implementor.id,
    metadata: { ...metadata, clinicId: clinicId ?? null, via: "link" },
  });
  return NextResponse.json({ ok: true });
}
