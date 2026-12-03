import { NextResponse } from "next/server";
import { z } from "zod";
import { logAudit } from "@/lib/audit";
import { requireCallCenterUserApi } from "@/lib/call-center/access";
import { bad, readJson } from "@/lib/call-center/route-helpers";

export const dynamic = "force-dynamic";

/** Taps that never reach a server route otherwise (copy buttons, the texting script, page errors). */
const ACTIONS = [
  "ui.call_center_report.copy_flash",
  "ui.call_center_team.copy_report",
  "ui.desk.texts_script_open",
  "ui.desk.texts_consent_toggle",
  "ui.desk.texts_error",
  "ui.texting.error",
  "ui.texting.dismiss",
  "ui.texting_offers.error",
] as const;

const Body = z.object({
  action: z.enum(ACTIONS),
  clinicId: z.string().min(1).max(40).optional(),
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  /** Where the texting script was opened: the booking prompt or Update without a call. */
  from: z.enum(["book", "update"]).optional(),
  checked: z.boolean().optional(),
  /** A short error code (letters and underscores), never message text. */
  reason: z.string().regex(/^[a-z_]{1,40}$/).optional(),
});

export async function POST(req: Request) {
  const r = await requireCallCenterUserApi();
  if ("error" in r) return r.error;
  const parsed = Body.safeParse(await readJson(req));
  if (!parsed.success) return bad("Unknown event.");
  const { action, clinicId, day, from, checked, reason } = parsed.data;
  await logAudit({
    actorId: r.session.user.id,
    actorRole: r.session.user.originalRole,
    // The clinic id isn't checked here, so it's kept as a label only.
    clinicId: null,
    action,
    targetType: clinicId ? "Clinic" : "CallCenter",
    targetId: clinicId ?? null,
    metadata: { day: day ?? null, ...(from ? { from } : {}), ...(checked !== undefined ? { checked } : {}), ...(reason ? { reason } : {}) },
  });
  return NextResponse.json({ ok: true });
}
