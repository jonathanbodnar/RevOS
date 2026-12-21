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
/** Mindbody checks the address with a HEAD request when the subscription is made. */
export async function HEAD() {
  return new NextResponse(null, { status: 200 });
}

let lastBadLog = 0;

export async function POST(req: Request) {
  const key = process.env.MINDBODY_WEBHOOK_SIGNATURE_KEY ?? "";
  const raw = await req.text();
  if (!mindbodySignatureOk(raw, req.headers.get("x-mindbody-signature"), key)) {
    // Recorded at most once a minute (an attacker can't fill the log).
    if (Date.now() - lastBadLog > 60_000) {
      lastBadLog = Date.now();
      await logAudit({ actorRole: "WEBHOOK", action: "crm.appointments.webhook_refused", targetType: "ClinicIntegration", metadata: { provider: "mindbody", keySet: !!key } });
    }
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
    select: { id: true, clinicId: true, lastAppointmentsAt: true },
  });
  const now = Date.now();
  for (const r of rows) {
    // A burst of events is one sync: skipped when one ran in the last minute (the 10-minute sync catches up).
    const recent = !!r.lastAppointmentsAt && now - r.lastAppointmentsAt.getTime() < 60_000;
    if (!recent) {
      after(async () => {
        try {
          await syncIntegrationAppointments(r.id, new Date(), { role: "WEBHOOK" });
        } catch (e) {
          console.error("[mindbody webhook] sync failed", r.id, e instanceof Error ? e.message : e);
        }
      });
    }
    await logAudit({ actorRole: "WEBHOOK", clinicId: r.clinicId, action: "crm.appointments.webhook", targetType: "ClinicIntegration", targetId: r.id, metadata: { provider: "mindbody", event: eventId, synced: !recent } });
  }
  if (!rows.length) await logAudit({ actorRole: "WEBHOOK", action: "crm.appointments.webhook", targetType: "ClinicIntegration", metadata: { provider: "mindbody", event: eventId, matched: 0 } });
  return NextResponse.json({ ok: true, integrations: rows.length });
}
