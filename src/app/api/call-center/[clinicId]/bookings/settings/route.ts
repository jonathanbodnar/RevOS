import { NextResponse } from "next/server";
import { z } from "zod";
import { bad, clinicRoute, readJson } from "@/lib/call-center/route-helpers";
import { adapterFor } from "@/lib/crm";
import { bookingSettingsView, connectedCrm, crmErrorResponse, saveBookingSettings } from "@/lib/crm/integrations";
import { CRM_PROVIDERS } from "@/lib/crm/types";

export const dynamic = "force-dynamic";

/**
 * Booking settings for the clinic's CRM (super admins): the ids a booking
 * needs (with the CRM's own choices when it lists them) and the on switch.
 */
export async function GET(_req: Request, ctx: { params: Promise<{ clinicId: string }> }) {
  const r = await clinicRoute(ctx.params);
  if ("error" in r) return r.error;
  if (r.session.user.originalRole !== "SUPER_ADMIN") return bad("Only super admins can change booking settings.", 403);
  const view = await bookingSettingsView(r.clinicId);
  const crm = view.connected ? await connectedCrm(r.clinicId) : null;
  const adapter = crm ? adapterFor(crm.provider) : null;
  if (!crm || !adapter?.bookingFields) return NextResponse.json({ data: { view, fields: [] } });
  try {
    return NextResponse.json({ data: { view, fields: await adapter.bookingFields(crm.credentials) } });
  } catch (e) {
    return crmErrorResponse(e);
  }
}

const Body = z.strictObject({
  provider: z.enum(CRM_PROVIDERS),
  enabled: z.boolean(),
  config: z.record(z.string().regex(/^[A-Za-z]{1,40}$/), z.string().trim().max(100)).refine((c) => Object.keys(c).length <= 10),
});

export async function POST(req: Request, ctx: { params: Promise<{ clinicId: string }> }) {
  const r = await clinicRoute(ctx.params);
  if ("error" in r) return r.error;
  if (r.session.user.originalRole !== "SUPER_ADMIN") return bad("Only super admins can change booking settings.", 403);
  const parsed = Body.safeParse(await readJson(req));
  if (!parsed.success) return bad("Invalid input");
  try {
    const view = await saveBookingSettings({
      clinicId: r.clinicId,
      provider: parsed.data.provider,
      enabled: parsed.data.enabled,
      config: parsed.data.config,
      actorId: r.session.user.id,
      actorRole: r.session.user.originalRole,
    });
    return NextResponse.json({ data: { view } });
  } catch (e) {
    return crmErrorResponse(e);
  }
}
