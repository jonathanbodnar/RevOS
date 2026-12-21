import { after, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import { mindbodySignatureOk, syncIntegrationAppointments } from "@/lib/crm/appointments-sync";

export const dynamic = "force-dynamic";

/**
 * Mindbody's webhooks (appointmentBooking.created / .updated / .cancelled),
 * from RevOS's Mindbody subscription (one for every site that approved
 * RevOS). Signed: X-Mindbody-Signature is "sha256=" + base64(HMAC-SHA256 of the
 * raw body with the subscription's messageSignatureKey), kept in
 * MINDBODY_WEBHOOK_SIGNATURE_KEY. A good event syncs that site's appointments
 * at once (after answering, Mindbody waits 10 seconds); the 10-minute sync
 * catches anything missed.
 */
export async function POST(req: Request) {
  const key = process.env.MINDBODY_WEBHOOK_SIGNATURE_KEY ?? "";
  const raw = await req.text();
  if (!mindbodySignatureOk(raw, req.headers.get("x-mindbody-signature"), key)) {
    return NextResponse.json({ error: "Bad signature" }, { status: 401 });
  }
  let event: { eventId?: unknown; eventData?: { siteId?: unknown } } = {};
  try {
    event = JSON.parse(raw);
  } catch {
    return NextResponse.json({ error: "Bad body" }, { status: 400 });
  }
  const siteId = event.eventData?.siteId != null ? String(event.eventData.siteId) : null;
  const eventId = typeof event.eventId === "string" ? event.eventId.slice(0, 80) : null;
  if (!siteId || !eventId?.startsWith("appointmentBooking.")) return NextResponse.json({ ok: true, ignored: true });
  const rows = await prisma.clinicIntegration.findMany({
    where: { provider: "mindbody", status: "connected", appointmentsSync: true, externalId: siteId },
    select: { id: true, clinicId: true },
  });
  for (const r of rows) {
    after(async () => {
      try {
        await syncIntegrationAppointments(r.id);
      } catch (e) {
        console.error("[mindbody webhook] sync failed", r.id, e instanceof Error ? e.message : e);
      }
    });
    await logAudit({ actorRole: "WEBHOOK", clinicId: r.clinicId, action: "crm.appointments.webhook", targetType: "ClinicIntegration", targetId: r.id, metadata: { provider: "mindbody", event: eventId } });
  }
  return NextResponse.json({ ok: true, integrations: rows.length });
}
