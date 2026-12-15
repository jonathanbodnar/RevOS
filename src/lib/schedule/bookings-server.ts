/**
 * Server side of consult bookings (src/lib/schedule/bookings.ts has the rules):
 * record each desk booking, send it to the clinic's CRM when it can take
 * bookings, and keep the clinic's "Bookings to enter" list.
 *
 * Sending never blocks or fails the desk: the routes call bookingsAfterChange
 * after the result is saved, and the CRM call itself runs after the response
 * (next/server `after`). Every send records its result on the booking and in
 * the AuditLog (crm.booking.sent / crm.booking.failed / crm.booking.to_enter).
 */
import { prisma } from "../prisma";
import { logAudit } from "../audit";
import { loadRules } from "../call-center/access";
import { localInputValue } from "../call-center/time";
import { adapterFor } from "../crm";
import { connectedCrm } from "../crm/integrations";
import { CrmError } from "../crm/types";
import { bookingChange, canRetry, clinicAction, inCrm, startingStatus, type ClinicAction } from "./bookings";

/** Consults are booked as this long in the CRM. */
export const CONSULT_MINUTES = 60;
const NOTE = "Booked by the RevOS call center (Premier Wellness).";

type Change = {
  clinicId: string;
  leadId: string;
  userId: string | null;
  userRole?: string | null;
  apptBefore: Date | null | undefined;
  apptAfter: Date | null | undefined;
  now?: Date;
};

/** Can this clinic's CRM take a booking from RevOS right now? */
async function sendTarget(clinicId: string) {
  const crm = await connectedCrm(clinicId);
  if (!crm) return { crm: null, canSend: false };
  const adapter = adapterFor(crm.provider);
  const canSend = !!adapter.bookAppointment && crm.bookingsEnabled && !adapter.unavailableReason();
  return { crm, canSend };
}

/**
 * Record what a desk result did to a lead's appointment. Returns the booking
 * to send (if any); the caller sends it after responding. Never throws.
 */
export async function bookingsAfterChange(input: Change): Promise<string | null> {
  try {
    const change = bookingChange(input.apptBefore, input.apptAfter);
    if (change.kind === "none") return null;
    const now = input.now ?? new Date();
    const active = await prisma.consultBooking.findFirst({
      where: { clinicId: input.clinicId, leadId: input.leadId, cancelledAt: null, source: "desk" },
      orderBy: { createdAt: "desc" },
    });

    if (change.kind === "cancelled") {
      if (!active) return null;
      await prisma.consultBooking.update({
        where: { id: active.id },
        data: inCrm(active.crmStatus)
          ? { cancelledAt: now, crmStatus: "cancel_in_crm" }
          : { cancelledAt: now, crmStatus: "cancelled" },
      });
      await logAudit({
        actorId: input.userId,
        actorRole: input.userRole ?? null,
        clinicId: input.clinicId,
        action: "crm.booking.cancelled",
        targetType: "ConsultBooking",
        targetId: active.id,
        metadata: { inCrm: inCrm(active.crmStatus) },
      });
      return null;
    }

    if (change.kind === "moved" && active) {
      if (inCrm(active.crmStatus)) {
        // Already in the CRM: the clinic moves it there too.
        await prisma.consultBooking.update({ where: { id: active.id }, data: { apptAt: change.to, changedAt: now } });
        await logAudit({
          actorId: input.userId,
          actorRole: input.userRole ?? null,
          clinicId: input.clinicId,
          action: "crm.booking.moved",
          targetType: "ConsultBooking",
          targetId: active.id,
          metadata: { inCrm: true },
        });
        return null;
      }
      await prisma.consultBooking.update({ where: { id: active.id }, data: { apptAt: change.to } });
      return active.crmStatus === "pending" || active.crmStatus === "failed" ? active.id : null;
    }

    const at = change.kind === "new" ? change.at : change.to;
    const { crm, canSend } = await sendTarget(input.clinicId);
    const booking = await prisma.consultBooking.create({
      data: {
        clinicId: input.clinicId,
        leadId: input.leadId,
        apptAt: at,
        source: "desk",
        bookedById: input.userId,
        bookedAt: now,
        crmProvider: crm?.provider ?? null,
        crmStatus: startingStatus(canSend),
      },
      select: { id: true, crmStatus: true },
    });
    if (!canSend) {
      await logAudit({
        actorId: input.userId,
        actorRole: input.userRole ?? null,
        clinicId: input.clinicId,
        action: "crm.booking.to_enter",
        targetType: "ConsultBooking",
        targetId: booking.id,
        metadata: { provider: crm?.provider ?? null, reason: crm ? "bookings_off" : "no_crm" },
      });
      return null;
    }
    return booking.id;
  } catch (e) {
    console.error("[bookings] recording a booking failed", e);
    return null;
  }
}

/**
 * Send one booking to the clinic's CRM. Claims it first (pending/failed →
 * sending) so two sends never race; records the result either way.
 */
export async function sendBooking(bookingId: string, actor: { id: string | null; role: string | null } = { id: null, role: "SYSTEM" }, now = new Date()) {
  const booking = await prisma.consultBooking.findUnique({ where: { id: bookingId } });
  if (!booking || !canRetry(booking, now)) return { ok: false as const, error: "This booking can't be sent now." };
  const claimed = await prisma.consultBooking.updateMany({
    where: { id: booking.id, crmStatus: booking.crmStatus, updatedAt: booking.updatedAt },
    data: { crmStatus: "sending" },
  });
  if (claimed.count !== 1) return { ok: false as const, error: "It's already being sent." };

  const finish = async (data: Record<string, unknown>, action: string, metadata: Record<string, unknown>) => {
    await prisma.consultBooking.update({ where: { id: booking.id }, data: { ...data, crmAttempts: { increment: 1 } } });
    await logAudit({
      actorId: actor.id,
      actorRole: actor.role,
      clinicId: booking.clinicId,
      action,
      targetType: "ConsultBooking",
      targetId: booking.id,
      metadata,
    });
  };

  const { crm, canSend } = await sendTarget(booking.clinicId);
  if (!crm || !canSend) {
    await finish({ crmStatus: "to_enter", crmProvider: crm?.provider ?? null, crmError: null }, "crm.booking.to_enter", {
      provider: crm?.provider ?? null,
      reason: crm ? "bookings_off" : "no_crm",
    });
    return { ok: false as const, error: "Bookings aren't turned on for this clinic's CRM. It's on the clinic's list to enter." };
  }
  const lead = await prisma.lead.findFirst({
    where: { id: booking.leadId, clinicId: booking.clinicId },
    select: { firstName: true, lastName: true, phone: true, email: true, externalId: true, source: true },
  });
  if (!lead) {
    await finish({ crmStatus: "failed", crmError: "The lead isn't in RevOS any more." }, "crm.booking.failed", { provider: crm.provider, kind: "no_lead" });
    return { ok: false as const, error: "The lead isn't in RevOS any more." };
  }
  const tz = (await loadRules(booking.clinicId)).timezone;
  try {
    const res = await adapterFor(crm.provider).bookAppointment!(crm.credentials, crm.bookingConfig, {
      externalId: lead.source === crm.provider ? lead.externalId : null,
      firstName: lead.firstName,
      lastName: lead.lastName,
      phone: lead.phone,
      email: lead.email,
      startLocal: localInputValue(booking.apptAt, tz),
      durationMinutes: CONSULT_MINUTES,
      notes: NOTE,
    });
    await finish(
      { crmStatus: "sent", crmProvider: crm.provider, crmExternalId: res.externalId.slice(0, 120), crmSentAt: new Date(), crmError: null, changedAt: null },
      "crm.booking.sent",
      { provider: crm.provider },
    );
    return { ok: true as const };
  } catch (e) {
    const message = e instanceof CrmError ? e.message : "The CRM didn't take it. Try again, or enter it by hand.";
    if (!(e instanceof CrmError)) console.error("[bookings] send failed", crm.provider, e);
    await finish({ crmStatus: "failed", crmProvider: crm.provider, crmError: message.slice(0, 300) }, "crm.booking.failed", {
      provider: crm.provider,
      kind: e instanceof CrmError ? e.kind : "unexpected",
    });
    return { ok: false as const, error: message };
  }
}

// ── Lists ────────────────────────────────────────────────────────────────────

export type BookingRow = {
  id: string;
  leadId: string;
  apptAt: string;
  source: string;
  crmProvider: string | null;
  crmStatus: string;
  crmError: string | null;
  crmAttempts: number;
  bookedByName: string | null;
  bookedAt: string;
  changedAt: string | null;
  cancelledAt: string | null;
  action: ClinicAction | null;
  /** The lead, for the clinic to enter it (its own data). */
  firstName: string | null;
  lastName: string | null;
  phone: string | null;
  email: string | null;
};

async function withLeads(rows: Awaited<ReturnType<typeof prisma.consultBooking.findMany>>, clinicId: string): Promise<BookingRow[]> {
  const leadIds = Array.from(new Set(rows.map((r) => r.leadId)));
  const userIds = Array.from(new Set(rows.map((r) => r.bookedById).filter((x): x is string => !!x)));
  const [leads, users] = await Promise.all([
    leadIds.length
      ? prisma.lead.findMany({ where: { id: { in: leadIds }, clinicId }, select: { id: true, firstName: true, lastName: true, phone: true, email: true } })
      : [],
    userIds.length ? prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true, email: true } }) : [],
  ]);
  const leadOf = new Map(leads.map((l) => [l.id, l]));
  const nameOf = new Map(users.map((u) => [u.id, u.name?.trim() || u.email.split("@")[0]]));
  return rows.map((r) => {
    const l = leadOf.get(r.leadId);
    return {
      id: r.id,
      leadId: r.leadId,
      apptAt: r.apptAt.toISOString(),
      source: r.source,
      crmProvider: r.crmProvider,
      crmStatus: r.crmStatus,
      crmError: r.crmError,
      crmAttempts: r.crmAttempts,
      bookedByName: r.bookedByName ?? (r.bookedById ? (nameOf.get(r.bookedById) ?? null) : null),
      bookedAt: r.bookedAt.toISOString(),
      changedAt: r.changedAt?.toISOString() ?? null,
      cancelledAt: r.cancelledAt?.toISOString() ?? null,
      action: clinicAction(r),
      firstName: l?.firstName ?? null,
      lastName: l?.lastName ?? null,
      phone: l?.phone ?? null,
      email: l?.email ?? null,
    };
  });
}

/** The call center's view: recent desk bookings for a clinic, with their CRM status. */
export async function recentBookings(clinicId: string, now = new Date()): Promise<BookingRow[]> {
  const rows = await prisma.consultBooking.findMany({
    where: { clinicId, source: "desk", createdAt: { gte: new Date(now.getTime() - 60 * 86_400_000) } },
    orderBy: { createdAt: "desc" },
    take: 300,
  });
  return withLeads(rows, clinicId);
}

/** The clinic's list: bookings someone at the clinic still has to put in (or change in) their CRM. */
export async function bookingsToEnter(clinicId: string): Promise<BookingRow[]> {
  const rows = await prisma.consultBooking.findMany({
    where: {
      clinicId,
      source: "desk",
      OR: [
        { crmStatus: { in: ["to_enter", "failed", "cancel_in_crm"] } },
        { crmStatus: { in: ["sent", "entered"] }, changedAt: { not: null }, cancelledAt: null },
      ],
    },
    orderBy: { apptAt: "asc" },
    take: 500,
  });
  return withLeads(rows.filter((r) => clinicAction(r)), clinicId);
}

/** "Entered in CRM" / "Changed in CRM" / "Cancelled in CRM" on the clinic's list. */
export async function markDone(clinicId: string, bookingId: string, actor: { id: string; role: string }) {
  const b = await prisma.consultBooking.findFirst({ where: { id: bookingId, clinicId } });
  if (!b) return { ok: false as const, status: 404, error: "That booking wasn't found." };
  const action = clinicAction(b);
  if (!action) return { ok: false as const, status: 409, error: "Nothing left to do for this one." };
  const now = new Date();
  const data =
    action === "cancel"
      ? { crmStatus: "cancelled" }
      : action === "update"
        ? { changedAt: null }
        : { crmStatus: "entered", enteredAt: now, enteredById: actor.id, crmError: null };
  // Only if nobody changed it meanwhile.
  const r = await prisma.consultBooking.updateMany({ where: { id: b.id, updatedAt: b.updatedAt }, data });
  if (r.count !== 1) return { ok: false as const, status: 409, error: "It changed while you were looking. Refresh and try again." };
  await logAudit({
    actorId: actor.id,
    actorRole: actor.role,
    clinicId,
    action: "crm.booking.entered",
    targetType: "ConsultBooking",
    targetId: b.id,
    metadata: { action },
  });
  return { ok: true as const, action };
}
