import { NextResponse } from "next/server";
import { logAudit } from "@/lib/audit";
import { requireFlashUserApi } from "@/lib/flash/access";
import { FlashEvent } from "@/lib/flash/events";
import { bad, readJson } from "@/lib/flash/route-helpers";

export const dynamic = "force-dynamic";

/** Taps and errors on /flash that no other route records (src/lib/flash/events.ts). */
export async function POST(req: Request) {
  const r = await requireFlashUserApi();
  if ("error" in r) return r.error;
  const parsed = FlashEvent.safeParse(await readJson(req));
  if (!parsed.success) return bad("Unknown event.");
  const { action, clinicId, ...metadata } = parsed.data;
  await logAudit({
    actorId: r.session.user.id,
    actorRole: r.session.user.originalRole,
    // The clinic id isn't checked here, so it's kept as a label only.
    clinicId: null,
    action,
    targetType: clinicId ? "Clinic" : "FlashReport",
    targetId: clinicId ?? null,
    metadata,
  });
  return NextResponse.json({ ok: true });
}
