import { NextResponse } from "next/server";
import { z } from "zod";
import { bad, clinicRoute, readJson } from "@/lib/call-center/route-helpers";
import { syncIntegrationAppointments } from "@/lib/crm/appointments-sync";
import { bookingSettingsView, crmErrorResponse, setAppointmentsSync } from "@/lib/crm/integrations";

export const dynamic = "force-dynamic";
export const maxDuration = 90;

const Body = z.strictObject({ on: z.boolean(), syncNow: z.boolean().optional() });

/**
 * Two-way with the clinic's CRM (super admins): turn it on (and sync now) or
 * off. Bookings made in the CRM then come into RevOS (src/lib/crm/appointments-sync.ts).
 */
export async function POST(req: Request, ctx: { params: Promise<{ clinicId: string }> }) {
  const r = await clinicRoute(ctx.params);
  if ("error" in r) return r.error;
  if (r.session.user.originalRole !== "SUPER_ADMIN") return bad("Only super admins can change this.", 403);
  const parsed = Body.safeParse(await readJson(req));
  if (!parsed.success) return bad("Invalid input");
  try {
    const actor = { id: r.session.user.id, role: r.session.user.originalRole };
    // "Sync now" leaves the switch alone; turning it on syncs at once.
    const id = await setAppointmentsSync({ clinicId: r.clinicId, on: parsed.data.on, actorId: actor.id, actorRole: actor.role, syncNow: parsed.data.syncNow });
    const counts = parsed.data.on ? await syncIntegrationAppointments(id, new Date(), actor) : null;
    // A sync already running holds it: the switch is saved, and that sync's result shows shortly.
    if (parsed.data.on && counts === null) return NextResponse.json({ data: { view: await bookingSettingsView(r.clinicId), counts: null, running: true } });
    return NextResponse.json({ data: { view: await bookingSettingsView(r.clinicId), counts } });
  } catch (e) {
    return crmErrorResponse(e);
  }
}
