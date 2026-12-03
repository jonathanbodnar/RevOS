import { NextResponse } from "next/server";
import { z } from "zod";
import { logAudit } from "@/lib/audit";
import { requireFlashUserApi } from "@/lib/flash/access";
import { DAY_RE, FLASH_METHODS, FLASH_STATUSES } from "@/lib/flash/report";
import { bad, readJson } from "@/lib/flash/route-helpers";

export const dynamic = "force-dynamic";

const where = {
  clinicId: z.string().min(1).max(40).optional(),
  day: z.string().regex(DAY_RE).optional(),
};

/**
 * Taps and errors on /flash that no other route records. Only these shapes
 * are accepted, and none carries a name or a note. Saves and submits are
 * logged by their own routes.
 */
const Event = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("ui.flash.error"),
    reason: z.enum(["save_failed", "submit_failed", "submit_blocked", "locked", "network"]),
    status: z.number().int().min(0).max(599).optional(),
    ...where,
  }),
  z.object({ action: z.literal("ui.flash.add_consult"), source: z.enum(["walk_in", "booked"]), ...where }),
  z.object({ action: z.literal("ui.flash.remove_consult"), fromCallCenter: z.boolean(), hadResult: z.boolean(), ...where }),
  z.object({
    action: z.literal("ui.flash.set_status"),
    status: z.enum(FLASH_STATUSES).nullable(),
    fromCallCenter: z.boolean(),
    paidInRevos: z.boolean(),
    ...where,
  }),
  z.object({ action: z.literal("ui.flash.set_method"), method: z.enum(FLASH_METHODS), prefilled: z.boolean(), ...where }),
  z.object({ action: z.literal("ui.flash.rpa_toggle"), checked: z.boolean(), ...where }),
]);

export async function POST(req: Request) {
  const r = await requireFlashUserApi();
  if ("error" in r) return r.error;
  const parsed = Event.safeParse(await readJson(req));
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
