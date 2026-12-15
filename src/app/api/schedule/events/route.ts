import { NextResponse } from "next/server";
import { z } from "zod";
import { logAudit } from "@/lib/audit";
import { createRateLimiter } from "@/lib/rate-limit";
import { requireSignedInApi } from "@/lib/schedule/access";
import { SCHEDULE_EVENTS } from "@/lib/schedule/events";

export const dynamic = "force-dynamic";

/**
 * Taps, opens and errors on the schedule, booking, sheet import, clinic notes
 * and print pages that no server route sees (src/components/schedule/track.ts).
 */
const Body = z.strictObject({
  action: z.enum(SCHEDULE_EVENTS),
  /** An id or short label the event is about (a clinic, a booking, "week"). Not checked: a label only. */
  target: z.string().max(60).optional(),
  /** Short context, such as the error message shown. Never patient data. */
  detail: z.string().max(120).optional(),
});

const perUser = createRateLimiter(120, 60_000);

export async function POST(req: Request) {
  const r = await requireSignedInApi();
  if ("error" in r) return r.error;
  if (perUser.hit(r.session.user.id) > perUser.limit) return new NextResponse(null, { status: 429 });
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Unknown event." }, { status: 400 });
  const { action, target } = parsed.data;
  // Error messages can quote a phone number; keep the words, drop long digit runs.
  const detail = parsed.data.detail?.replace(/\d{4,}/g, "#");
  await logAudit({
    actorId: r.session.user.id,
    actorRole: r.session.user.originalRole,
    clinicId: r.session.user.effectiveClinicId ?? null,
    action,
    targetType: target ? "Label" : null,
    targetId: target ?? null,
    metadata: detail ? { detail } : {},
  });
  return new NextResponse(null, { status: 204 });
}
