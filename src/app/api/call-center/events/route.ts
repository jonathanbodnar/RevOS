import { NextResponse } from "next/server";
import { z } from "zod";
import { logAudit } from "@/lib/audit";
import { requireCallCenterUserApi } from "@/lib/call-center/access";
import { bad, readJson } from "@/lib/call-center/route-helpers";

export const dynamic = "force-dynamic";

/** Taps and errors that never reach a server route otherwise (desk, copy buttons, the sheet sync card, texting). */
const ACTIONS = [
  "ui.call_center_report.copy_flash",
  "ui.call_center_team.copy_report",
  "ui.call_desk.error",
  "ui.call_desk.copy_number",
  "ui.call_desk.open_from_search",
  "ui.call_desk.cancel_prompt",
  "ui.call_center_team.slack_test",
  "ui.call_center_team.error",
  "ui.call_desk.reason",
  // The clinic's call script on the desk (Admin → Flows sets it); detail = open/close.
  "ui.call_desk.script_toggle",
  "ui.call_center.error",
  "ui.sheet_sync.copy_script",
  "ui.sheet_sync.copy_key",
  "ui.sheet_sync.style_change",
  "ui.sheet_sync.error",
  "ui.desk.texts_script_open",
  "ui.desk.texts_consent_toggle",
  "ui.desk.texts_error",
  "ui.texting.error",
  "ui.texting.dismiss",
  // The account-texts switch tapped (reason = on/off); the change itself is sms_settings.update.
  "ui.texting.account_toggle",
  "ui.texting.desk_text_open",
  "ui.texting_offers.error",
] as const;

const Body = z.object({
  action: z.enum(ACTIONS),
  clinicId: z.string().min(1).max(40).optional(),
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  /** Short context: a code ("simple", "create_500") or the error message shown. Never patient data. */
  detail: z.string().max(120).optional(),
  /** Where the texting script was opened: the booking prompt or Update without a call. */
  from: z.enum(["book", "update"]).optional(),
  checked: z.boolean().optional(),
  /** A short error code (letters and underscores), never message text. */
  reason: z.string().regex(/^[a-z_]{1,40}$/).optional(),
}).refine((b) => !b.detail || !b.action.startsWith("ui.sheet_sync.") || /^[a-z0-9_]{1,40}$/.test(b.detail), {
  // The sheet sync card only ever sends short codes.
  path: ["detail"],
});

export async function POST(req: Request) {
  const r = await requireCallCenterUserApi();
  if ("error" in r) return r.error;
  const parsed = Body.safeParse(await readJson(req));
  if (!parsed.success) return bad("Unknown event.");
  const { action, clinicId, day, from, checked, reason } = parsed.data;
  // Error messages can quote a phone number; keep the words, drop long digit runs.
  const detail = parsed.data.detail?.replace(/\d{4,}/g, "#");
  await logAudit({
    actorId: r.session.user.id,
    actorRole: r.session.user.originalRole,
    // The clinic id isn't checked here, so it's kept as a label only.
    clinicId: null,
    action,
    targetType: clinicId ? "Clinic" : "CallCenter",
    targetId: clinicId ?? null,
    metadata: {
      day: day ?? null,
      ...(detail ? { detail } : {}),
      ...(from ? { from } : {}),
      ...(checked !== undefined ? { checked } : {}),
      ...(reason ? { reason } : {}),
    },
  });
  return NextResponse.json({ ok: true });
}
