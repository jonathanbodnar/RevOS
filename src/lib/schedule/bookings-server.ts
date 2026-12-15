/**
 * Server side of consult bookings (src/lib/schedule/bookings.ts has the rules):
 * record each desk booking, send it to the clinic's CRM when it can take
 * bookings, and keep the clinic's "Bookings to enter" list.
 *
 * Sending never blocks or fails the desk: the routes call bookingsAfterChange
 * after the result is saved, and the CRM call itself runs after the response
 * (next/server `after`). Every send records its result on the booking and in
 * the AuditLog (crm.booking.sent / .failed / .unknown / .to_enter).
 *
 * A booking that moves or is cancelled while it's being sent keeps its
 * "sending" status; the send's final write (conditional on still "sending"
 * and unchanged) then lands it as "cancel it in your CRM" or "new time:
 * change it in your CRM" instead of plain "sent".
 */
import { prisma } from "../prisma";
import { logAudit } from "../audit";
import { loadRules } from "../call-center/access";
import { dayInTz, localInputValue } from "../call-center/time";
import { adapterFor } from "../crm";
import { connectedCrm } from "../crm/integrations";
import { CrmError, type CrmBookingRequest } from "../crm/types";
import { bookingChange, canRetry, clinicAction, inCrm, startingStatus, type ClinicAction } from "./bookings";

/** Consults are booked as this long in the CRM. */
export const CONSULT_MINUTES = 60;
const NOTE = "Booked by the RevOS call center (Premier Wellness).";
/** The clinic's list starts this many days back. */
export const TO_ENTER_DAYS_BACK = 7;

type Change = {
  clinicId: string;
  leadId: string;
  userId: string | null;
  userRole?: string | null;
  apptBefore: Date | null | undefined;
  apptAfter: Date | null | undefined;
  /**
   * A cancel the clinic's CRM should hear about (the patient cancelled with
   * the call center). False for the desk's "no-show" and "clinic cancelled"
   * marks: the clinic already has those in its CRM.
   */
  crmCancel?: boolean;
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

type BookingRowDb = Awaited<ReturnType<typeof prisma.consultBooking.findMany>>[number];

/** The booking for an appointment that just moved or was cancelled: same time, else same day. Any source. */
async function bookingFor(clinicId: string, leadId: string, at: Date): Promise<BookingRowDb | null> {
  const rows = await prisma.consultBooking.findMany({
    where: { clinicId, leadId, cancelledAt: null },
    orderBy: { createdAt: "desc" },
    take: 50,
  });
  const exact = rows.find((r) => r.apptAt.getTime() === at.getTime());
  if (exact) return exact;
  const tz = (await loadRules(clinicId)).timezone;
  const day = dayInTz(at, tz);
  return rows.find((r) => dayInTz(r.apptAt, tz) === day) ?? null;
}

/**
 * Change a booking only if nobody (a send's final write, another desk result)
 * changed it since it was read: `decide` sees the row as it is now and
 * returns the fields to write (or null for nothing). Retried a few times.
 * Returns the row it acted on, or null.
 */
async function changeBooking(id: string, decide: (cur: BookingRowDb) => Record<string, unknown> | null): Promise<BookingRowDb | null> {
  for (let i = 0; i < 5; i++) {
    const cur = await prisma.consultBooking.findUnique({ where: { id } });
    if (!cur) return null;
    const data = decide(cur);
    if (!data) return cur;
    const r = await prisma.consultBooking.updateMany({ where: { id, crmStatus: cur.crmStatus, updatedAt: cur.updatedAt }, data });
    if (r.count === 1) return cur;
  }
  console.error("[bookings] couldn't record a desk change", id);
  return null;
}

/**
 * Record what a desk result did to a lead's appointment. Returns the booking
 * to send (only a brand-new booking, or a moved one still waiting for its
 * first send); the caller sends it after responding. Never throws.
 */
export async function bookingsAfterChange(input: Change): Promise<string | null> {
  try {
    const change = bookingChange(input.apptBefore, input.apptAfter);
    if (change.kind === "none") return null;
    const now = input.now ?? new Date();
    const audit = (action: string, targetId: string, metadata: Record<string, unknown>) =>
      logAudit({
        actorId: input.userId,
        actorRole: input.userRole ?? null,
        clinicId: input.clinicId,
        action,
        targetType: "ConsultBooking",
        targetId,
        metadata,
      });

    if (change.kind === "new") {
      const { crm, canSend } = await sendTarget(input.clinicId);
      const booking = await prisma.consultBooking.create({
        data: {
          clinicId: input.clinicId,
          leadId: input.leadId,
          apptAt: change.at,
          source: "desk",
          bookedById: input.userId,
          bookedAt: now,
          crmProvider: crm?.provider ?? null,
          crmStatus: startingStatus(canSend),
        },
        select: { id: true },
      });
      if (canSend) return booking.id;
      await audit("crm.booking.to_enter", booking.id, { provider: crm?.provider ?? null, reason: crm ? "bookings_off" : "no_crm" });
      return null;
    }

    const existing = await bookingFor(input.clinicId, input.leadId, change.from);
    const crmCancel = input.crmCancel !== false;

    if (change.kind === "cancelled") {
      if (!existing) {
        // Booked before RevOS kept bookings (or by the clinic): it's in their CRM.
        if (!crmCancel) return null;
        const row = await prisma.consultBooking.create({
          data: { clinicId: input.clinicId, leadId: input.leadId, apptAt: change.from, source: "desk", bookedAt: now, crmStatus: "cancel_in_crm", cancelledAt: now },
          select: { id: true },
        });
        await audit("crm.booking.cancelled", row.id, { inCrm: true, recorded: false });
        return null;
      }
      const acted = await changeBooking(existing.id, (cur) => {
        // Mid-send: never overwrite "sending"; the send's final write lands it.
        if (cur.crmStatus === "sending") return { cancelledAt: now, cancelNeedsCrm: crmCancel };
        const maybeInCrm = inCrm(cur.crmStatus) || cur.crmStatus === "unknown";
        return maybeInCrm && crmCancel
          ? { cancelledAt: now, cancelNeedsCrm: true, crmStatus: "cancel_in_crm" }
          : { cancelledAt: now, cancelNeedsCrm: crmCancel, crmStatus: "cancelled" };
      });
      if (acted) await audit("crm.booking.cancelled", existing.id, { status: acted.crmStatus, crmCancel });
      return null;
    }

    // Moved.
    if (!existing) {
      // A consult RevOS never recorded: it's in the clinic's CRM at the old
      // time. Never sent; the clinic moves it there.
      const row = await prisma.consultBooking.create({
        data: {
          clinicId: input.clinicId,
          leadId: input.leadId,
          apptAt: change.to,
          source: "desk",
          bookedAt: now,
          crmStatus: "entered",
          changedAt: now,
        },
        select: { id: true },
      });
      await audit("crm.booking.moved", row.id, { inCrm: true, recorded: false });
      return null;
    }
    const acted = await changeBooking(existing.id, (cur) => {
      // Not sent yet: it goes with the new time.
      if (cur.crmStatus === "pending") return { apptAt: change.to };
      // Mid-send or may be in the CRM: the clinic changes it there.
      if (cur.crmStatus === "sending" || cur.crmStatus === "unknown") return { apptAt: change.to, changedAt: now };
      if (inCrm(cur.crmStatus)) return { apptAt: change.to, changedAt: now, crmStatus: cur.crmStatus === "not_needed" ? "entered" : cur.crmStatus };
      return { apptAt: change.to }; // to_enter / failed: the clinic enters it at the new time
    });
    if (!acted) return null;
    if (acted.crmStatus === "pending") return acted.id;
    await audit("crm.booking.moved", acted.id, { inCrm: inCrm(acted.crmStatus), status: acted.crmStatus });
    return null;
  } catch (e) {
    console.error("[bookings] recording a booking failed", e);
    return null;
  }
}

/** How a send ended, before what happened meanwhile (a cancel or move) is applied. */
type Outcome =
  | { kind: "sent"; externalId: string; found: boolean }
  | { kind: "failed"; error: string; errorKind: string }
  | { kind: "unknown"; error: string }
  | { kind: "to_enter"; reason: string };

/** The final fields for an outcome, given the booking as it is now. */
export function finalFields(
  outcome: Outcome,
  cur: { apptAt: Date; cancelledAt: Date | null; changedAt: Date | null; cancelNeedsCrm?: boolean | null },
  sentAt: Date,
  now: Date,
) {
  const moved = cur.apptAt.getTime() !== sentAt.getTime();
  // Cancelled while it was being sent: the clinic cancels it in its CRM,
  // unless it was a no-show or a cancel the clinic itself reported.
  const cancelled = cur.cancelledAt ? (cur.cancelNeedsCrm === false ? "cancelled" : "cancel_in_crm") : null;
  switch (outcome.kind) {
    case "sent":
      return {
        crmStatus: cancelled ?? "sent",
        crmExternalId: outcome.externalId.slice(0, 120),
        crmSentAt: now,
        crmError: null,
        changedAt: moved && !cur.cancelledAt ? (cur.changedAt ?? now) : null,
      };
    case "unknown":
      // It may be in the CRM: the clinic checks (or cancels it if it's there).
      return { crmStatus: cancelled ?? "unknown", crmError: outcome.error.slice(0, 300) };
    case "failed":
      return { crmStatus: cur.cancelledAt ? "cancelled" : "failed", crmError: outcome.error.slice(0, 300), changedAt: null };
    case "to_enter":
      return { crmStatus: cur.cancelledAt ? "cancelled" : "to_enter", crmError: null, changedAt: null };
  }
}

const AUDIT_ACTION: Record<Outcome["kind"], string> = {
  sent: "crm.booking.sent",
  failed: "crm.booking.failed",
  unknown: "crm.booking.unknown",
  to_enter: "crm.booking.to_enter",
};

/**
 * Send one booking to the clinic's CRM: its first send ("pending"), or
 * `retry` after a send the CRM refused ("failed"), which first checks the
 * CRM for an appointment at that time. Claims the booking first (→
 * "sending") so two sends never race; the final write is conditional too.
 */
export async function sendBooking(
  bookingId: string,
  actor: { id: string | null; role: string | null } = { id: null, role: "SYSTEM" },
  now = new Date(),
  opts: { retry?: boolean } = {},
) {
  const booking = await prisma.consultBooking.findUnique({ where: { id: bookingId } });
  const allowed = booking && (opts.retry ? canRetry(booking) : booking.crmStatus === "pending" && !booking.cancelledAt);
  if (!booking || !allowed) return { ok: false as const, error: "This booking can't be sent now." };
  const claimed = await prisma.consultBooking.updateMany({
    where: { id: booking.id, crmStatus: booking.crmStatus, updatedAt: booking.updatedAt },
    data: { crmStatus: "sending" },
  });
  if (claimed.count !== 1) return { ok: false as const, error: "It's already being sent, or it changed. Refresh and look again." };
  const sentAt = booking.apptAt;

  /** Write the outcome only while the booking is still "sending" and unchanged since it was read. */
  const finish = async (outcome: Outcome, provider: string | null, attempted: boolean) => {
    for (let i = 0; i < 5; i++) {
      const cur = await prisma.consultBooking.findUnique({ where: { id: booking.id } });
      if (!cur || cur.crmStatus !== "sending") return;
      const r = await prisma.consultBooking.updateMany({
        where: { id: booking.id, crmStatus: "sending", updatedAt: cur.updatedAt },
        data: { ...finalFields(outcome, cur, sentAt, new Date()), crmProvider: provider, ...(attempted ? { crmAttempts: { increment: 1 } } : {}) },
      });
      if (r.count === 1) {
        await logAudit({
          actorId: actor.id,
          actorRole: actor.role,
          clinicId: booking.clinicId,
          action: AUDIT_ACTION[outcome.kind],
          targetType: "ConsultBooking",
          targetId: booking.id,
          metadata: {
            provider,
            retry: !!opts.retry,
            cancelledMeanwhile: !!cur.cancelledAt,
            movedMeanwhile: cur.apptAt.getTime() !== sentAt.getTime(),
            ...(outcome.kind === "failed" ? { kind: outcome.errorKind } : {}),
            ...(outcome.kind === "sent" ? { foundExisting: outcome.found } : {}),
            ...(outcome.kind === "to_enter" ? { reason: outcome.reason } : {}),
          },
        });
        return;
      }
    }
    console.error("[bookings] couldn't record a send's result", booking.id);
  };

  const { crm, canSend } = await sendTarget(booking.clinicId);
  if (!crm || !canSend) {
    await finish({ kind: "to_enter", reason: crm ? "bookings_off" : "no_crm" }, crm?.provider ?? null, false);
    return { ok: false as const, error: "Bookings aren't turned on for this clinic's CRM. It's on the clinic's list to enter." };
  }
  const lead = await prisma.lead.findFirst({
    where: { id: booking.leadId, clinicId: booking.clinicId },
    select: { firstName: true, lastName: true, phone: true, email: true, externalId: true, source: true },
  });
  if (!lead) {
    await finish({ kind: "failed", error: "The lead isn't in RevOS any more.", errorKind: "no_lead" }, crm.provider, false);
    return { ok: false as const, error: "The lead isn't in RevOS any more." };
  }
  const tz = (await loadRules(booking.clinicId)).timezone;
  const adapter = adapterFor(crm.provider);
  const req: CrmBookingRequest = {
    externalId: lead.source === crm.provider ? lead.externalId : null,
    firstName: lead.firstName,
    lastName: lead.lastName,
    phone: lead.phone,
    email: lead.email,
    startLocal: localInputValue(sentAt, tz),
    durationMinutes: CONSULT_MINUTES,
    notes: NOTE,
  };

  if (opts.retry) {
    // Never book twice: look for it in the CRM first.
    if (!adapter.findAppointment) {
      await finish({ kind: "failed", error: `${adapter.label} can't be checked first, so RevOS won't send it again. Enter it by hand.`, errorKind: "no_check" }, crm.provider, false);
      return { ok: false as const, error: "This CRM can't be checked first. Enter it by hand." };
    }
    try {
      const found = await adapter.findAppointment(crm.credentials, crm.bookingConfig, req);
      if (found) {
        await finish({ kind: "sent", externalId: found, found: true }, crm.provider, false);
        return { ok: true as const };
      }
    } catch (e) {
      const message = e instanceof CrmError ? e.message : "Couldn't check the CRM first.";
      await finish({ kind: "failed", error: `Couldn't check ${adapter.label} first: ${message}`, errorKind: "check_failed" }, crm.provider, false);
      return { ok: false as const, error: `Couldn't check ${adapter.label} first, so it wasn't sent again. Try later or enter it by hand.` };
    }
  }

  try {
    const res = await adapter.bookAppointment!(crm.credentials, crm.bookingConfig, req);
    await finish({ kind: "sent", externalId: res.externalId, found: false }, crm.provider, true);
    return { ok: true as const };
  } catch (e) {
    if (!(e instanceof CrmError)) console.error("[bookings] send failed", crm.provider, e);
    if (e instanceof CrmError && !e.maybeBooked) {
      await finish({ kind: "failed", error: e.message, errorKind: e.kind }, crm.provider, true);
      return { ok: false as const, error: e.message };
    }
    // No clear answer: it may be in the CRM. Never sent again; the clinic checks.
    const message = e instanceof CrmError ? e.message : "The CRM didn't answer clearly. Check it before booking again.";
    await finish({ kind: "unknown", error: message }, crm.provider, true);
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
  /** The call center may press "Send again". */
  canRetry: boolean;
  /** The lead, for the clinic to enter it (its own data). */
  firstName: string | null;
  lastName: string | null;
  phone: string | null;
  email: string | null;
};

async function withLeads(rows: BookingRowDb[], clinicId: string, now: Date): Promise<BookingRow[]> {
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
      action: clinicAction(r, now),
      canRetry: canRetry(r),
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
  return withLeads(rows, clinicId, now);
}

/**
 * The clinic's list: bookings someone at the clinic still has to put in (or
 * change in) their CRM, from a week back on. Upcoming first (soonest first),
 * then the past week (most recent first).
 */
export async function bookingsToEnter(clinicId: string, now = new Date()): Promise<BookingRow[]> {
  const rows = await prisma.consultBooking.findMany({
    where: {
      clinicId,
      apptAt: { gte: new Date(now.getTime() - TO_ENTER_DAYS_BACK * 86_400_000) },
      OR: [
        { crmStatus: { in: ["to_enter", "failed", "unknown", "cancel_in_crm", "sending", "pending"] } },
        { crmStatus: { in: ["sent", "entered", "not_needed"] }, changedAt: { not: null }, cancelledAt: null },
      ],
    },
    orderBy: { apptAt: "asc" },
    take: 500,
  });
  const due = rows.filter((r) => clinicAction(r, now));
  const t = now.getTime();
  due.sort((a, b) => {
    const au = a.apptAt.getTime() >= t;
    const bu = b.apptAt.getTime() >= t;
    if (au !== bu) return au ? -1 : 1;
    return au ? a.apptAt.getTime() - b.apptAt.getTime() : b.apptAt.getTime() - a.apptAt.getTime();
  });
  return withLeads(due, clinicId, now);
}

/** "Entered in CRM" / "It's in our CRM" / "Changed in CRM" / "Cancelled in CRM" on the clinic's list. */
export async function markDone(clinicId: string, bookingId: string, actor: { id: string; role: string }, now = new Date()) {
  const b = await prisma.consultBooking.findFirst({ where: { id: bookingId, clinicId } });
  if (!b) return { ok: false as const, status: 404, error: "That booking wasn't found." };
  const action = clinicAction(b, now);
  if (!action) return { ok: false as const, status: 409, error: "Nothing left to do for this one." };
  const data =
    action === "cancel"
      ? { crmStatus: "cancelled" }
      : action === "update"
        ? { changedAt: null, ...(b.crmStatus === "not_needed" ? { crmStatus: "entered" } : {}) }
        : action === "check"
          ? // "It's in our CRM": if the time moved meanwhile, it still needs changing there.
            { crmStatus: "entered", enteredAt: now, enteredById: actor.id, crmError: null }
          : { crmStatus: "entered", enteredAt: now, enteredById: actor.id, crmError: null, changedAt: null };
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
