/**
 * Cancel requests, run by Premiere Wellness (the RevOS team).
 *
 *  1. A clinic forwards the request from the patient page (or Premiere
 *     Wellness logs it, or it comes from the workbook's Cancelled tab).
 *     Clinics never cancel or pause plans themselves; they see the outcome.
 *  2. Optionally a save attempt: the patient goes on the call desk as a
 *     priority call back, so someone offers a pause first.
 *  3. A super admin decides it: keep (closed), or cancel the plans picked
 *     (the same billing stop as the cancel buttons, src/lib/deactivate-billing)
 *     with a refund decision. Refunds themselves go through the refund route
 *     on the patient page; the request waits as "decided" until it's closed.
 *  4. When the last plan ends the patient goes inactive (src/lib/churn/inactive).
 */
import { prisma } from "../prisma";
import { logAudit } from "../audit";
import { assertReadable, decryptField, encryptField, isDecryptFailure } from "../encryption";
import { normalizePhone } from "../phone";
import { cancelScheduleBilling, cancelSubscriptionBilling } from "../deactivate-billing";
import { loadRules } from "../call-center/access";
import { dayInTz } from "../call-center/time";
import { mmdd } from "../call-center/outcomes";
import { markInactiveIfPlansEnded, type InactiveOutcome } from "./inactive";
import {
  UNDECIDED,
  parsePlanRef,
  planRef,
  type CancelChannel,
  type CancelReason,
  type Outcome,
  type PlanRef,
  type RefundDecision,
  type RequestStatus,
} from "./vocab";

export type Actor = { id: string; role: string };
type Failure = { ok: false; status: number; error: string; requestId?: string };
type Ok<T> = { ok: true } & T;

/** Waiting for a decision and nobody is deciding it. */
const AWAITING = ["open", "save_attempt"];
/** A "deciding" claim this old was abandoned (a crash mid-decision): it can be claimed again. */
export const DECIDING_STALE_MS = 10 * 60_000;
const staleBefore = (now: Date) => new Date(now.getTime() - DECIDING_STALE_MS);
function claimable(req: { status: string; decidedAt: Date | null }, now: Date): boolean {
  if (AWAITING.includes(req.status)) return true;
  return req.status === "deciding" && !!req.decidedAt && req.decidedAt < staleBefore(now);
}
const claimableWhere = (id: string, now: Date) => ({
  id,
  OR: [{ status: { in: AWAITING } }, { status: "deciding", decidedAt: { lt: staleBefore(now) } }],
});
const LOST_RACE: Failure = { ok: false, status: 409, error: "Someone else decided this request just now. Reload to see it." };
const BEING_DECIDED: Failure = { ok: false, status: 409, error: "Someone is deciding this request right now. Reload in a minute." };

/** One dated line for the notes ("12/15: …"), appended to what's there. */
function appendNote(stored: string | null, line: string, day: string): string | null {
  const before = assertReadable(decryptField(stored), "cancel request notes");
  const text = `${mmdd(day)}: ${line.trim()}`;
  return encryptField(before ? `${before}\n${text}` : text);
}

export async function createCancelRequest(input: {
  customerId: string;
  clinicId: string | null;
  reason: CancelReason;
  channel: CancelChannel;
  writtenNoticeOn: Date | null;
  notes: string | null;
  source: "clinic" | "staff";
  actor: Actor;
  now: Date;
}): Promise<Ok<{ id: string }> | Failure> {
  const open = await prisma.cancellationRequest.findFirst({
    where: { customerId: input.customerId, status: { in: [...UNDECIDED] } },
    select: { id: true },
  });
  if (open) {
    return { ok: false, status: 409, error: "A cancel request for this patient is already open.", requestId: open.id };
  }
  const [subs, schedules] = await Promise.all([
    prisma.subscription.findMany({ where: { customerId: input.customerId, status: "active" }, select: { id: true } }),
    prisma.paymentSchedule.findMany({ where: { customerId: input.customerId, status: "active" }, select: { id: true } }),
  ]);
  const notes = input.notes?.trim();
  const row = await prisma.cancellationRequest.create({
    data: {
      clinicId: input.clinicId,
      customerId: input.customerId,
      subscriptionIds: subs.map((s) => s.id),
      scheduleIds: schedules.map((s) => s.id),
      reason: input.reason,
      channel: input.channel,
      writtenNoticeOn: input.writtenNoticeOn,
      receivedAt: input.now,
      notes: notes ? encryptField(notes) : null,
      status: "open",
      cancelledPlans: [],
      source: input.source,
      requestedById: input.actor.id,
    },
    select: { id: true },
  });
  await logAudit({
    actorId: input.actor.id,
    actorRole: input.actor.role,
    clinicId: input.clinicId,
    action: "cancel_request.create",
    targetType: "CancellationRequest",
    targetId: row.id,
    metadata: {
      customerId: input.customerId,
      reason: input.reason,
      channel: input.channel,
      source: input.source,
      plans: subs.length + schedules.length,
      writtenNotice: !!input.writtenNoticeOn,
    },
  });
  return { ok: true, id: row.id };
}

export async function updateCancelRequest(
  id: string,
  patch: { reason?: CancelReason; channel?: CancelChannel; writtenNoticeOn?: Date | null; notes?: string | null },
  actor: Actor,
): Promise<Ok<object> | Failure> {
  const req = await prisma.cancellationRequest.findUnique({ where: { id } });
  if (!req) return { ok: false, status: 404, error: "Cancel request not found." };
  if (patch.notes !== undefined && isDecryptFailure(decryptField(req.notes))) {
    return { ok: false, status: 409, error: "These notes can't be read right now, so they can't be edited." };
  }
  const notes = patch.notes?.trim();
  await prisma.cancellationRequest.update({
    where: { id },
    data: {
      ...(patch.reason ? { reason: patch.reason } : {}),
      ...(patch.channel ? { channel: patch.channel } : {}),
      ...(patch.writtenNoticeOn !== undefined ? { writtenNoticeOn: patch.writtenNoticeOn } : {}),
      ...(patch.notes !== undefined ? { notes: notes ? encryptField(notes) : null } : {}),
    },
  });
  await logAudit({
    actorId: actor.id,
    actorRole: actor.role,
    clinicId: req.clinicId,
    action: "cancel_request.update",
    targetType: "CancellationRequest",
    targetId: id,
    metadata: { changed: Object.keys(patch).filter((k) => patch[k as keyof typeof patch] !== undefined) },
  });
  return { ok: true };
}

/**
 * Put the patient on the clinic's call desk as a priority call back due now,
 * with a note to offer a pause first. Uses their lead (same clinic and phone)
 * or makes one.
 */
export async function startSaveAttempt(id: string, actor: Actor, now: Date): Promise<Ok<{ leadId: string }> | Failure> {
  const req = await prisma.cancellationRequest.findUnique({ where: { id } });
  if (!req) return { ok: false, status: 404, error: "Cancel request not found." };
  if (!AWAITING.includes(req.status)) {
    return { ok: false, status: 409, error: req.status === "deciding" ? BEING_DECIDED.error : "This request is already decided." };
  }
  if (!req.clinicId) return { ok: false, status: 409, error: "This patient has no clinic, so there's no call desk to put them on." };
  const customer = await prisma.customer.findUnique({
    where: { id: req.customerId },
    select: { id: true, firstName: true, lastName: true, email: true, phone: true },
  });
  if (!customer) return { ok: false, status: 404, error: "Patient not found." };
  const phone = normalizePhone(customer.phone);
  if (!phone || phone.length !== 10) {
    return { ok: false, status: 409, error: "There's no 10-digit phone number on file for this patient." };
  }

  const rules = await loadRules(req.clinicId);
  const day = dayInTz(now, rules.timezone);
  const text = "Wants to cancel. Offer a pause first (save attempt for Premiere Wellness).";
  const lastNote = encryptField(`${mmdd(day)}: ${text}`);
  const callBack = {
    stage: "nurture",
    callbackAt: now,
    callbackReason: "Call back",
    priority: true,
    skippedAt: null,
    lastNote,
  };
  const existing = await prisma.lead.findUnique({
    where: { clinicId_phone: { clinicId: req.clinicId, phone } },
    select: { id: true, stage: true, customerId: true },
  });
  if (existing?.stage === "dnc") {
    return { ok: false, status: 409, error: "This number is marked Do not call on the call desk." };
  }
  const lead = existing
    ? await prisma.lead.update({
        where: { id: existing.id },
        data: { ...callBack, customerId: existing.customerId ?? customer.id },
        select: { id: true },
      })
    : await prisma.lead.create({
        data: {
          ...callBack,
          clinicId: req.clinicId,
          firstName: customer.firstName,
          lastName: customer.lastName,
          phone,
          email: customer.email,
          source: "manual",
          customerId: customer.id,
        },
        select: { id: true },
      });
  await prisma.leadActivity.create({
    data: {
      leadId: lead.id,
      clinicId: req.clinicId,
      userId: actor.id,
      at: now,
      day,
      kind: "manual",
      outcome: "note",
      note: encryptField(text),
    },
  });
  await prisma.cancellationRequest.update({
    where: { id },
    data: { status: "save_attempt", saveAttemptAt: now, saveLeadId: lead.id },
  });
  await logAudit({
    actorId: actor.id,
    actorRole: actor.role,
    clinicId: req.clinicId,
    action: "cancel_request.save_attempt",
    targetType: "CancellationRequest",
    targetId: id,
    metadata: { leadId: lead.id, newLead: !existing },
  });
  return { ok: true, leadId: lead.id };
}

export type DecideInput = {
  outcome: Outcome;
  /** Plans to cancel, as "subscription:<id>" / "schedule:<id>" (only this patient's active ones count). */
  plans: string[];
  refundDecision: RefundDecision | null;
  refundCents: number | null;
  writtenNoticeOn?: Date | null;
  note?: string | null;
};

export async function decideCancelRequest(
  id: string,
  input: DecideInput,
  actor: Actor,
  now: Date,
): Promise<Ok<{ status: RequestStatus; inactive: InactiveOutcome | null; cancelled: number }> | Failure> {
  const req = await prisma.cancellationRequest.findUnique({ where: { id } });
  if (!req) return { ok: false, status: 404, error: "Cancel request not found." };
  if (!claimable(req, now)) {
    return req.status === "deciding" ? BEING_DECIDED : { ok: false, status: 409, error: "This request is already decided." };
  }
  const day = now.toISOString().slice(0, 10);
  let notes = req.notes;
  try {
    if (input.note?.trim()) notes = appendNote(req.notes, input.note, day);
  } catch {
    return { ok: false, status: 409, error: "The notes can't be read right now, so nothing was changed." };
  }
  const notice = input.writtenNoticeOn !== undefined ? { writtenNoticeOn: input.writtenNoticeOn } : {};

  // Check the input before claiming, so a refused decision changes nothing.
  let picked: { ref: PlanRef; plan: { id: string; processor: string } }[] = [];
  if (input.outcome === "cancelled") {
    if (!input.refundDecision) return { ok: false, status: 400, error: "Pick a refund decision." };
    if (input.refundDecision === "partial" && !(input.refundCents && input.refundCents > 0)) {
      return { ok: false, status: 400, error: "Enter the partial refund amount." };
    }
    const [subs, schedules] = await Promise.all([
      prisma.subscription.findMany({ where: { customerId: req.customerId, status: "active" }, select: { id: true, processor: true } }),
      prisma.paymentSchedule.findMany({ where: { customerId: req.customerId, status: "active" }, select: { id: true, processor: true } }),
    ]);
    // Only this patient's plans that are still active count.
    picked = [...new Set(input.plans)]
      .map(parsePlanRef)
      .filter((p): p is NonNullable<typeof p> => !!p)
      .map((p) => ({ ref: p, plan: (p.kind === "subscription" ? subs : schedules).find((x) => x.id === p.id) }))
      .filter((x): x is { ref: PlanRef; plan: { id: string; processor: string } } => !!x.plan);
    if (!picked.length && subs.length + schedules.length > 0) {
      return { ok: false, status: 400, error: "Pick the plans to stop. To leave billing running, choose Keep." };
    }
  }

  // Claim it before touching billing: only the claimer stops plans, so the
  // record can never say "kept" while someone else stopped billing.
  const claim = { status: "deciding", decidedById: actor.id, decidedAt: now };
  const claimed = await prisma.cancellationRequest.updateMany({ where: claimableWhere(id, now), data: claim });
  if (claimed.count === 0) return LOST_RACE;
  /** Later writes land only while this claim still holds. */
  const ours = { id, ...claim };

  if (input.outcome === "kept") {
    const kept = await prisma.cancellationRequest.updateMany({
      where: ours,
      data: {
        ...notice,
        notes,
        status: "closed",
        outcome: "kept",
        refundDecision: "none",
        refundCents: null,
        decidedById: actor.id,
        decidedAt: now,
        closedAt: now,
      },
    });
    if (kept.count === 0) return LOST_RACE;
    await logAudit({
      actorId: actor.id,
      actorRole: actor.role,
      clinicId: req.clinicId,
      action: "cancel_request.decide",
      targetType: "CancellationRequest",
      targetId: id,
      metadata: { outcome: "kept" },
    });
    return { ok: true, status: "closed", inactive: null, cancelled: 0 };
  }

  const done: string[] = [];
  const errors: string[] = [];
  for (const { ref: p, plan } of picked) {
    try {
      if (p.kind === "subscription") await cancelSubscriptionBilling(plan);
      else await cancelScheduleBilling(plan);
      done.push(planRef(p));
      await logAudit({
        actorId: actor.id,
        actorRole: actor.role,
        clinicId: req.clinicId,
        action: p.kind === "subscription" ? "subscription.cancel" : "installment_schedule.cancel",
        targetType: p.kind === "subscription" ? "Subscription" : "PaymentSchedule",
        targetId: p.id,
        metadata: { processor: plan.processor, via: "cancel_request", requestId: id },
      });
    } catch (e) {
      errors.push(e instanceof Error ? e.message : String(e));
    }
  }
  const cancelledPlans = [...new Set([...req.cancelledPlans, ...done])];

  if (errors.length) {
    // Give the claim back so the request can be decided again.
    await prisma.cancellationRequest.updateMany({
      where: ours,
      data: {
        status: req.saveAttemptAt ? "save_attempt" : "open",
        decidedById: null,
        decidedAt: null,
        cancelledPlans,
        notes,
        ...notice,
      },
    });
    await logAudit({
      actorId: actor.id,
      actorRole: actor.role,
      clinicId: req.clinicId,
      action: "cancel_request.decide_failed",
      targetType: "CancellationRequest",
      targetId: id,
      metadata: { cancelled: done.length, failed: errors.length },
    });
    return {
      ok: false,
      status: 502,
      error: `Billing didn't stop for every plan: ${errors.join(" ")} The request is still open; try again.`,
    };
  }

  const status: RequestStatus = input.refundDecision === "none" ? "closed" : "decided";
  const saved = await prisma.cancellationRequest.updateMany({
    where: ours,
    data: {
      ...notice,
      notes,
      cancelledPlans,
      status,
      outcome: "cancelled",
      refundDecision: input.refundDecision,
      refundCents: input.refundDecision === "partial" ? input.refundCents : null,
      decidedById: actor.id,
      decidedAt: now,
      closedAt: status === "closed" ? now : null,
    },
  });
  if (saved.count === 0) return LOST_RACE;
  // Billing has stopped; a failure here is left to the nightly pass.
  let inactive: InactiveOutcome | null = null;
  try {
    inactive = await markInactiveIfPlansEnded(req.customerId, {
      trigger: "cancel_request",
      now,
      actor,
      evenWithoutPlans: true,
    });
  } catch (e) {
    console.error("[churn] marking inactive after a decision failed", e);
  }
  await logAudit({
    actorId: actor.id,
    actorRole: actor.role,
    clinicId: req.clinicId,
    action: "cancel_request.decide",
    targetType: "CancellationRequest",
    targetId: id,
    metadata: {
      outcome: "cancelled",
      refundDecision: input.refundDecision,
      refundCents: input.refundDecision === "partial" ? input.refundCents : null,
      plansCancelled: done.length,
      inactive,
    },
  });
  return { ok: true, status, inactive, cancelled: done.length };
}

/** The refund is handled (or wasn't needed): the request is done. */
export async function closeCancelRequest(id: string, actor: Actor, now: Date): Promise<Ok<object> | Failure> {
  const req = await prisma.cancellationRequest.findUnique({ where: { id } });
  if (!req) return { ok: false, status: 404, error: "Cancel request not found." };
  if (req.status !== "decided") return { ok: false, status: 409, error: "Only a decided request can be closed." };
  const closed = await prisma.cancellationRequest.updateMany({
    where: { id, status: "decided" },
    data: { status: "closed", closedAt: now },
  });
  if (closed.count === 0) return { ok: false, status: 409, error: "Someone else closed this request just now." };
  await logAudit({
    actorId: actor.id,
    actorRole: actor.role,
    clinicId: req.clinicId,
    action: "cancel_request.close",
    targetType: "CancellationRequest",
    targetId: id,
    metadata: { refundDecision: req.refundDecision },
  });
  return { ok: true };
}
