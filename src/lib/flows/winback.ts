/**
 * Win-back: after a patient's last plan ends (cancelled on request, ended
 * after declined cards, or an installment plan finished), and they have no
 * plan left, the hourly flows cron enrols them once for that ending:
 *
 *   1. `winBackDays` after it ended (default 30): back on the call desk as a
 *      win-back lead (their lead in that clinic goes back to "new" with
 *      priority, or a new lead is made with source "win_back"), and, if they
 *      agreed to offers and texting and offers are on, a win-back offer text.
 *   2. `winBackSecondDays` later (default 30): a follow-up offer text, and
 *      back at the top of the list.
 *
 * It stops when they book, reply STOP, start a new plan, or are marked do
 * not call. A patient who disputed a charge with their bank (any dispute,
 * open or not: src/lib/disputes) is never won back: their enrolment is
 * recorded as stopped ("disputed") and nothing is sent. A lead with a call
 * back still ahead is left as it is (the offer
 * text still goes), and before any lead changes, what the desk had (stage,
 * call back, lost reason, appointment) goes into its history. Only endings in
 * the last WINBACK_LOOKBACK_DAYS are enrolled, so switching it on doesn't put
 * years of old patients on the desk at once. Pausing a clinic's win-back
 * holds its steps until it's resumed, without holding up other clinics.
 */
import { Prisma } from "@prisma/client";
import { prisma } from "../prisma";
import { logAudit } from "../audit";
import { parseScheduleItems } from "../billing";
import { encryptField } from "../encryption";
import { usMobile } from "../phone";
import { SUPPORT_PHONE } from "../sms-program";
import { loadRules } from "../call-center/access";
import { dayInTz } from "../call-center/time";
import { clinicTextInfo } from "../texting/appointments";
import { loadTextingSettings } from "../texting/send";
import { flowSettingsCache, notPausedWhere } from "./config";
import { winBackTimes, DAY_MS } from "./rules";
import { safely, sendFlowText } from "./send";
import { isPaused } from "./settings";
import { renderTemplate } from "./templates";
import { customersWithDisputes } from "../disputes/queries";

export const WINBACK_LOOKBACK_DAYS = 90;
/** At most this many new win-back enrolments per cron call (the rest wait for the next). */
export const WINBACK_ENROL_PER_RUN = 200;

type Ended = { customerId: string; clinicId: string | null; endedAt: Date; planId: string };

/**
 * When an installment plan really ended: its last item's date. A plan
 * cancelled before its last item ended when it was cancelled (its row's last
 * change), whichever is earlier.
 */
export function scheduleEndedAt(s: { paymentsJson: string | null; updatedAt: Date }): Date {
  const days = parseScheduleItems(s.paymentsJson)
    .map((it) => it.date)
    .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
    .sort();
  if (!days.length) return s.updatedAt;
  const last = new Date(`${days[days.length - 1]}T00:00:00Z`);
  return last < s.updatedAt ? last : s.updatedAt;
}

/** Patients whose last plan ended recently and who have no plan now (inactive patients included: they're the point). */
export async function endedPlans(now: Date): Promise<Ended[]> {
  const since = new Date(now.getTime() - WINBACK_LOOKBACK_DAYS * DAY_MS);
  const [subs, schedules] = await Promise.all([
    prisma.subscription.findMany({
      where: { status: "cancelled", cancelledAt: { gte: since, lte: now } },
      select: { id: true, customerId: true, clinicId: true, cancelledAt: true },
    }),
    // A plan's real end is never after its last change, so this finds them all.
    prisma.paymentSchedule.findMany({
      where: { status: { in: ["completed", "cancelled"] }, updatedAt: { gte: since } },
      select: { id: true, customerId: true, clinicId: true, updatedAt: true, paymentsJson: true },
    }),
  ]);
  const latest = new Map<string, Ended>();
  const note = (e: Ended) => {
    const cur = latest.get(e.customerId);
    if (!cur || e.endedAt > cur.endedAt) latest.set(e.customerId, e);
  };
  for (const s of subs) if (s.cancelledAt) note({ customerId: s.customerId, clinicId: s.clinicId, endedAt: s.cancelledAt, planId: s.id });
  for (const s of schedules) {
    const endedAt = scheduleEndedAt(s);
    if (endedAt >= since && endedAt <= now) note({ customerId: s.customerId, clinicId: s.clinicId, endedAt, planId: s.id });
  }
  if (!latest.size) return [];
  const ids = [...latest.keys()];
  const [activeSubs, activeSchedules] = await Promise.all([
    prisma.subscription.findMany({ where: { customerId: { in: ids }, status: "active" }, select: { customerId: true }, distinct: ["customerId"] }),
    prisma.paymentSchedule.findMany({ where: { customerId: { in: ids }, status: "active" }, select: { customerId: true }, distinct: ["customerId"] }),
  ]);
  const stillOn = new Set([...activeSubs, ...activeSchedules].map((r) => r.customerId));
  return [...latest.values()].filter((e) => !stillOn.has(e.customerId));
}

/** Why a win-back should stop now, or null. */
async function stopReason(en: { customerId: string; startedAt: Date; leadId: string | null }, phone: string | null): Promise<string | null> {
  if ((await customersWithDisputes([en.customerId])).size) return "disputed";
  const newPlan = await prisma.subscription.count({ where: { customerId: en.customerId, status: "active" } }) +
    (await prisma.paymentSchedule.count({ where: { customerId: en.customerId, status: "active" } }));
  if (newPlan) return "new_plan";
  if (en.leadId) {
    const lead = await prisma.lead.findUnique({ where: { id: en.leadId }, select: { stage: true } });
    if (lead?.stage === "booked" || lead?.stage === "showed") return "booked";
    if (lead?.stage === "dnc") return "do_not_call";
  }
  if (phone) {
    const consent = await prisma.smsConsent.findUnique({ where: { phone }, select: { optedOutAt: true } });
    if (consent?.optedOutAt) return "opted_out";
  }
  return null;
}

/**
 * Lead stages a dispute never takes off the desk: booked, rebooking or came
 * in, do not call / not qualified, already lost, or handed to the clinic.
 */
const DISPUTE_LEAVES = ["booked", "resched", "showed", "dnc", "dnq", "lost", "handed"];

/**
 * A patient who disputed a charge after win-back put them back on the desk:
 * their lead comes off it (lost, "Disputed a charge", no call back), so
 * nobody calls them about coming back. Only a lead win-back put there
 * (winBackAt) and still being worked (new, cycle, nurture); one booked, lost
 * or handed over stays as it is.
 */
export async function takeOffDesk(leadId: string, now: Date): Promise<boolean> {
  const lead = await prisma.lead.findUnique({ where: { id: leadId }, select: { clinicId: true, stage: true, winBackAt: true } });
  if (!lead || DISPUTE_LEAVES.includes(lead.stage) || !lead.winBackAt) return false;
  const rules = await loadRules(lead.clinicId);
  return prisma.$transaction(async (tx) => {
    const r = await tx.lead.updateMany({
      where: { id: leadId, stage: lead.stage, winBackAt: { not: null } },
      data: { stage: "lost", lostReason: "Disputed a charge", priority: false, nextDueDay: null, callbackAt: null, callbackReason: null, apptAt: null },
    });
    if (!r.count) return false;
    await tx.leadActivity.create({
      data: {
        leadId,
        clinicId: lead.clinicId,
        userId: null,
        day: dayInTz(now, rules.timezone),
        at: now,
        kind: "mark",
        outcome: "lost",
        note: encryptField("Win-back stopped: they disputed a charge with their bank. Don't call about coming back."),
      },
    });
    return true;
  });
}

/** Stages the win-back never resets: the desk has them booked, rebooking, or they came in. */
const NEVER_RESET = new Set(["booked", "resched", "showed"]);

/**
 * Put a former patient back on the desk in their clinic: their lead (the one
 * linked to them, else the one with their number) back to "new" with
 * priority, or a new lead. Returns the lead id, or a reason to stop (do not
 * call on any of their leads, or booked / came in).
 *
 * Left exactly as it is (`untouched`): a lead the desk is rebooking, or one
 * with a call back still ahead. Before a lead changes, its stage, call back,
 * lost reason, appointment and next due day go into its history, in the same
 * transaction as the change, and the change only applies to the lead as it
 * was read: a booking made meanwhile wins.
 */
async function backOnDesk(input: { clinicId: string; customerId: string; phone: string; now: Date; step: number }): Promise<
  { leadId: string; untouched?: boolean } | { stop: string }
> {
  const customer = await prisma.customer.findUnique({ where: { id: input.customerId }, select: { firstName: true, lastName: true, email: true } });
  // Do not call on any of their leads (any clinic, linked or by number) is final.
  const theirs = await prisma.lead.findMany({
    where: { OR: [{ customerId: input.customerId }, { phone: input.phone }] },
    select: { id: true, clinicId: true, customerId: true, stage: true },
  });
  if (theirs.some((l) => l.stage === "dnc")) return { stop: "do_not_call" };
  const linked = theirs.find((l) => l.clinicId === input.clinicId && l.customerId === input.customerId);
  const existing = linked
    ? await prisma.lead.findUnique({ where: { id: linked.id } })
    : await prisma.lead.findUnique({ where: { clinicId_phone: { clinicId: input.clinicId, phone: input.phone } } });
  const rules = await loadRules(input.clinicId);
  const day = dayInTz(input.now, rules.timezone);
  const outcome = input.step === 0 ? "winback" : "winback_followup";
  let leadId: string;
  if (existing) {
    if (existing.stage === "booked" || existing.stage === "showed") return { stop: "booked" };
    if (NEVER_RESET.has(existing.stage)) return { leadId: existing.id, untouched: true };
    if (existing.callbackAt && existing.callbackAt > input.now) return { leadId: existing.id, untouched: true };
    const before = [
      `was ${existing.stage}`,
      existing.lostReason && `lost reason: ${existing.lostReason}`,
      existing.callbackAt && `call back ${existing.callbackAt.toISOString()}${existing.callbackReason ? ` (${existing.callbackReason})` : ""}`,
      existing.apptAt && `appointment ${existing.apptAt.toISOString()}`,
      existing.nextDueDay && `next due ${existing.nextDueDay}`,
      existing.priority && "priority",
      existing.attempts && `${existing.attempts} tries`,
    ]
      .filter(Boolean)
      .join("; ");
    const changed = await prisma.$transaction(async (tx) => {
      // Only the lead as it was read: if the desk changed it meanwhile (a booking), that wins.
      const r = await tx.lead.updateMany({
        where: { id: existing.id, updatedAt: existing.updatedAt, stage: existing.stage },
        data: {
          stage: "new",
          priority: true,
          attempts: 0,
          nextDueDay: null,
          lostReason: null,
          callbackAt: null,
          callbackReason: null,
          apptAt: null,
          winBackAt: input.now,
          customerId: existing.customerId ?? input.customerId,
        },
      });
      if (!r.count) return false;
      await tx.leadActivity.create({
        data: {
          leadId: existing.id,
          clinicId: input.clinicId,
          userId: null,
          day,
          at: input.now,
          kind: "mark",
          outcome,
          scheduledAt: existing.apptAt ?? existing.callbackAt ?? null,
          note: encryptField(`Before win-back: ${before}.`),
        },
      });
      return true;
    });
    if (!changed) return { leadId: existing.id, untouched: true };
    leadId = existing.id;
  } else {
    const lead = await prisma.lead.create({
      data: {
        clinicId: input.clinicId,
        phone: input.phone,
        firstName: customer?.firstName ?? null,
        lastName: customer?.lastName ?? null,
        email: customer?.email ?? null,
        stage: "new",
        priority: true,
        source: "win_back",
        customerId: input.customerId,
        winBackAt: input.now,
      },
    });
    leadId = lead.id;
    await prisma.leadActivity.create({ data: { leadId, clinicId: input.clinicId, userId: null, day, at: input.now, kind: "mark", outcome } });
  }
  return { leadId };
}

/** The win-back step of the flows cron. Returns counts. */
export async function runWinBack(now: Date, outOfTime: () => boolean = () => false) {
  const counts = { ended: 0, enrolled: 0, onDesk: 0, texts: 0, stopped: 0, done: 0, offDesk: 0, more: false };
  const settingsFor = flowSettingsCache();
  const texting = await loadTextingSettings();

  const ended = await endedPlans(now);
  counts.ended = ended.length;
  const disputed = await customersWithDisputes(ended.map((e) => e.customerId));
  let enrolledThisRun = 0;
  for (const e of ended) {
    // Bounded: the rest are enrolled on the next call or run.
    if (outOfTime() || enrolledThisRun >= WINBACK_ENROL_PER_RUN) {
      counts.more = true;
      break;
    }
    const customer = await prisma.customer.findUnique({ where: { id: e.customerId }, select: { clinicId: true } });
    const clinicId = e.clinicId ?? customer?.clinicId ?? null;
    if (!clinicId) continue;
    const known = await prisma.flowEnrollment.findUnique({
      where: { flow_customerId_refKey: { flow: "winback", customerId: e.customerId, refKey: `ended:${e.planId}` } },
      select: { id: true },
    });
    if (known) continue;
    const settings = await settingsFor(clinicId);
    const [first] = winBackTimes(e.endedAt, settings.winBackDays, settings.winBackSecondDays);
    try {
      if (disputed.has(e.customerId)) {
        // Disputed a charge with their bank: recorded once, stopped, nothing sent.
        await prisma.flowEnrollment.create({
          data: { flow: "winback", clinicId, customerId: e.customerId, refKey: `ended:${e.planId}`, startedAt: e.endedAt, nextAt: null, status: "stopped", stopReason: "disputed" },
        });
        counts.stopped++;
        await logAudit({ actorRole: "SYSTEM", clinicId, action: "flow.winback.stopped", targetType: "Customer", targetId: e.customerId, metadata: { reason: "disputed", planId: e.planId } });
        continue;
      }
      await prisma.flowEnrollment.create({
        data: { flow: "winback", clinicId, customerId: e.customerId, refKey: `ended:${e.planId}`, startedAt: e.endedAt, nextAt: first },
      });
      counts.enrolled++;
      enrolledThisRun++;
      await logAudit({ actorRole: "SYSTEM", clinicId, action: "flow.winback.enrolled", targetType: "Customer", targetId: e.customerId, metadata: { planId: e.planId } });
    } catch (err) {
      if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002")) throw err;
    }
  }

  // A paused clinic's steps wait without taking the others' places in the batch.
  const due = await prisma.flowEnrollment.findMany({
    where: { flow: "winback", status: "active", nextAt: { lte: now }, ...(await notPausedWhere("winback")) },
    orderBy: { nextAt: "asc" },
    take: 200,
  });
  for (const en of due) {
    if (outOfTime()) {
      counts.more = true;
      break;
    }
    const stop = async (reason: string) => {
      const offDesk = reason === "disputed" && en.leadId ? !!(await safely("win-back take off desk", () => takeOffDesk(en.leadId!, now))) : false;
      await prisma.flowEnrollment.update({ where: { id: en.id }, data: { status: "stopped", stopReason: reason, nextAt: null } });
      await logAudit({ actorRole: "SYSTEM", clinicId: en.clinicId, action: "flow.winback.stopped", targetType: "Customer", targetId: en.customerId, metadata: { reason, ...(offDesk ? { leadOffDesk: true } : {}) } });
      counts.stopped++;
    };
    const settings = await settingsFor(en.clinicId);
    if (!en.clinicId || isPaused(settings, "winback")) continue;
    const customer = await prisma.customer.findUnique({ where: { id: en.customerId }, select: { firstName: true, phone: true } });
    const phone = customer?.phone ? usMobile(customer.phone) : null;
    if (!customer || !phone) {
      await stop("no_phone");
      continue;
    }
    const why = await stopReason(en, phone);
    if (why) {
      await stop(why);
      continue;
    }
    const desk = await backOnDesk({ clinicId: en.clinicId, customerId: en.customerId, phone, now, step: en.step });
    if ("stop" in desk) {
      await stop(desk.stop);
      continue;
    }
    if (!desk.untouched) counts.onDesk++;
    const info = await clinicTextInfo(en.clinicId);
    if (info && texting.smsEnabled) {
      const key = en.step === 0 ? "winback" : "winback_followup";
      const res = await safely("win-back text", () =>
        sendFlowText({
          flow: "winback",
          key: `winback:${en.id}:${en.step}`,
          clinicId: en.clinicId,
          customerId: en.customerId,
          leadId: desk.leadId,
          phone,
          kind: "winback",
          texting,
          body: renderTemplate(settings.templates[key], { firstName: customer.firstName ?? "", clinic: info.name, clinicPhone: info.phone ?? SUPPORT_PHONE ?? "" }),
        }),
      );
      if (res?.status === "sent" || res?.status === "queued") counts.texts++;
    }
    // The follow-up comes at least `winBackSecondDays` after this step: for a
    // plan that ended long ago its planned date has already passed, and it
    // mustn't follow the first step an hour later.
    const [, second] = winBackTimes(en.startedAt, settings.winBackDays, settings.winBackSecondDays);
    const followUpAt = new Date(Math.max(second.getTime(), now.getTime() + settings.winBackSecondDays * DAY_MS));
    const last = en.step >= 1;
    await prisma.flowEnrollment.update({
      where: { id: en.id },
      data: {
        step: en.step + 1,
        leadId: desk.leadId,
        lastTouchAt: now,
        nextAt: last ? null : followUpAt,
        ...(last ? { status: "done", stopReason: "all_sent" } : {}),
      },
    });
    await logAudit({
      actorRole: "SYSTEM",
      clinicId: en.clinicId,
      action: "flow.winback.desk",
      targetType: "Lead",
      targetId: desk.leadId,
      metadata: { step: en.step + 1, customerId: en.customerId, ...(desk.untouched ? { untouched: "callback_ahead" } : {}) },
    });
    if (last) counts.done++;
  }
  if (!outOfTime()) counts.offDesk = await disputedOffDesk(now);
  return { ...counts, texting: texting.smsEnabled ? ("on" as const) : ("off" as const) };
}

/** How far back the dispute sweep looks at win-backs (they keep a lead flagged on the desk for 90 days). */
const OFF_DESK_LOOKBACK_DAYS = 120;

/**
 * Every win-back lead (running, finished or stopped in the last 120 days) of
 * a patient who has disputed a charge comes off the desk, whenever the
 * dispute arrived: between steps, or after the last one. A lead already off
 * it (lost, booked, …) is left alone, so this is a no-op once done.
 */
export async function disputedOffDesk(now: Date): Promise<number> {
  const recent = await prisma.flowEnrollment.findMany({
    where: { flow: "winback", leadId: { not: null }, updatedAt: { gte: new Date(now.getTime() - OFF_DESK_LOOKBACK_DAYS * DAY_MS) } },
    select: { id: true, clinicId: true, customerId: true, leadId: true },
    take: 2000,
  });
  const disputed = await customersWithDisputes([...new Set(recent.map((e) => e.customerId))]);
  let n = 0;
  for (const en of recent) {
    if (!en.leadId || !disputed.has(en.customerId)) continue;
    if (await safely("win-back take off desk", () => takeOffDesk(en.leadId!, now))) {
      n++;
      await logAudit({ actorRole: "SYSTEM", clinicId: en.clinicId, action: "flow.winback.off_desk", targetType: "Lead", targetId: en.leadId, metadata: { reason: "disputed", customerId: en.customerId } });
    }
  }
  return n;
}
