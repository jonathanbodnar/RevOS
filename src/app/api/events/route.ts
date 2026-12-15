import { NextResponse } from "next/server";
import { z } from "zod";
import { logAudit } from "@/lib/audit";
import { createRateLimiter } from "@/lib/rate-limit";
import { getSession } from "@/lib/session";

export const dynamic = "force-dynamic";

/** Signed-in taps, opens and errors (see `src/components/track.ts`). */
const ACTIONS = [
  "ui.assign_clinic.select",
  "ui.assign_clinic.error",
  "ui.customer_profile.tab",
  "ui.customer_notes.error",
  // The clinic switcher (src/components/clinic-switcher.tsx); the switch
  // itself is logged by the JWT callback as clinic_membership.switch.
  "ui.clinic_switcher.open",
  "ui.clinic_switcher.dismiss",
  "ui.clinic_switcher.error",
  // Admin → Users "Also works at" editor; saves are logged by its route.
  "ui.admin_user_clinics.open",
  "ui.admin_user_clinics.cancel",
  "ui.admin_user_clinics.error",
  // Patient profile → subscription "Swap card"; the swap itself is logged by
  // its route as subscription.swap_card (or .failed).
  "ui.swap_card.open",
  "ui.swap_card.cancel",
  "ui.swap_card.error",
  // Admin → Fortis move: each button (detail = action, ":dry" for a dry run) and its errors.
  "ui.admin_fortis_move.run",
  "ui.admin_fortis_move.error",
  // Payout runs, invoices and payroll (admin) and clinic earnings: dialogs
  // opened or cancelled (detail = which), CSV downloads (detail = which),
  // and errors shown. The actions themselves are logged by their routes.
  "ui.payouts.open",
  "ui.payouts.cancel",
  "ui.payouts.csv",
  "ui.payouts.error",
  // Admin → Payouts → Import: the workbook picked (detail = tabs found) and errors.
  "ui.payout_import.file",
  "ui.payout_import.error",
  // Clinic edit → Automations tier, and patient → Paid at clinic: errors shown.
  "ui.automations.error",
  "ui.outside_payment.error",
  // Clinic → API: a new key copied, and errors shown.
  "ui.clinic_api_key.copy",
  "ui.clinic_api.error",
  // Admin → open a patient from a link (anomaly queue): errors.
  "ui.open_patient.error",
] as const;

const Body = z.object({
  action: z.enum(ACTIONS),
  /** An id the event is about (a customer, clinic or tab). Not checked: a label only. */
  target: z.string().max(60).optional(),
  /** Short context, such as the error message shown. Never patient data. */
  detail: z.string().max(120).optional(),
});

const perUser = createRateLimiter(120, 60_000);

export async function POST(req: Request) {
  const session = await getSession();
  if (!session?.user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (perUser.hit(session.user.id) > perUser.limit) return new NextResponse(null, { status: 429 });
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Unknown event." }, { status: 400 });
  const { action, target, detail } = parsed.data;
  await logAudit({
    actorId: session.user.id,
    actorRole: session.user.originalRole,
    clinicId: session.user.effectiveClinicId ?? null,
    action,
    targetType: target ? "Label" : null,
    targetId: target ?? null,
    metadata: detail ? { detail } : {},
  });
  return new NextResponse(null, { status: 204 });
}
