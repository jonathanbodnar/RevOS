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
 * not call. Only endings in the last WINBACK_LOOKBACK_DAYS are enrolled, so
 * switching it on doesn't put years of old patients on the desk at once.
 * Pausing a clinic's win-back holds its steps until it's resumed.
 */
import { Prisma } from "@prisma/client";
import { prisma } from "../prisma";
import { logAudit } from "../audit";
import { usMobile } from "../phone";
import { SUPPORT_PHONE } from "../sms-program";
import { loadRules } from "../call-center/access";
import { dayInTz } from "../call-center/time";
import { clinicTextInfo } from "../texting/appointments";
import { loadTextingSettings } from "../texting/send";
import { flowSettingsCache } from "./config";
import { winBackTimes, DAY_MS } from "./rules";
import { safely, sendFlowText } from "./send";
import { isPaused } from "./settings";
import { renderTemplate } from "./templates";

export const WINBACK_LOOKBACK_DAYS = 90;

type Ended = { customerId: string; clinicId: string | null; endedAt: Date; planId: string };

/** Patients whose last plan ended recently and who have no plan now. */
export async function endedPlans(now: Date): Promise<Ended[]> {
  const since = new Date(now.getTime() - WINBACK_LOOKBACK_DAYS * DAY_MS);
  const [subs, schedules] = await Promise.all([
    prisma.subscription.findMany({
      where: { status: "cancelled", cancelledAt: { gte: since, lte: now } },
      select: { id: true, customerId: true, clinicId: true, cancelledAt: true },
    }),
    prisma.paymentSchedule.findMany({
      where: { status: { in: ["completed", "cancelled"] }, updatedAt: { gte: since, lte: now } },
      select: { id: true, customerId: true, clinicId: true, updatedAt: true },
    }),
  ]);
  const latest = new Map<string, Ended>();
  const note = (e: Ended) => {
    const cur = latest.get(e.customerId);
    if (!cur || e.endedAt > cur.endedAt) latest.set(e.customerId, e);
  };
  for (const s of subs) if (s.cancelledAt) note({ customerId: s.customerId, clinicId: s.clinicId, endedAt: s.cancelledAt, planId: s.id });
  for (const s of schedules) note({ customerId: s.customerId, clinicId: s.clinicId, endedAt: s.updatedAt, planId: s.id });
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
 * Put a former patient back on the desk in their clinic: their lead (by
 * phone) back to "new" with priority, or a new lead. Returns the lead id, or
 * a reason it can't (booked already, or do not call).
 */
async function backOnDesk(input: { clinicId: string; customerId: string; phone: string; now: Date; step: number }): Promise<{ leadId: string } | { stop: string }> {
  const customer = await prisma.customer.findUnique({ where: { id: input.customerId }, select: { firstName: true, lastName: true, email: true } });
  const existing = await prisma.lead.findUnique({ where: { clinicId_phone: { clinicId: input.clinicId, phone: input.phone } } });
  const rules = await loadRules(input.clinicId);
  const day = dayInTz(input.now, rules.timezone);
  let leadId: string;
  if (existing) {
    if (existing.stage === "dnc") return { stop: "do_not_call" };
    if (existing.stage === "booked" && existing.apptAt && existing.apptAt > input.now) return { stop: "booked" };
    await prisma.lead.update({
      where: { id: existing.id },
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
  }
  await prisma.leadActivity.create({
    data: { leadId, clinicId: input.clinicId, userId: null, day, at: input.now, kind: "mark", outcome: input.step === 0 ? "winback" : "winback_followup" },
  });
  return { leadId };
}

/** The win-back step of the flows cron. Returns counts. */
export async function runWinBack(now: Date, outOfTime: () => boolean = () => false) {
  const counts = { ended: 0, enrolled: 0, onDesk: 0, texts: 0, stopped: 0, done: 0, more: false };
  const settingsFor = flowSettingsCache();
  const texting = await loadTextingSettings();

  const ended = await endedPlans(now);
  counts.ended = ended.length;
  for (const e of ended) {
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
      await prisma.flowEnrollment.create({
        data: { flow: "winback", clinicId, customerId: e.customerId, refKey: `ended:${e.planId}`, startedAt: e.endedAt, nextAt: first },
      });
      counts.enrolled++;
      await logAudit({ actorRole: "SYSTEM", clinicId, action: "flow.winback.enrolled", targetType: "Customer", targetId: e.customerId, metadata: { planId: e.planId } });
    } catch (err) {
      if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002")) throw err;
    }
  }

  const due = await prisma.flowEnrollment.findMany({
    where: { flow: "winback", status: "active", nextAt: { lte: now } },
    orderBy: { nextAt: "asc" },
    take: 200,
  });
  for (const en of due) {
    if (outOfTime()) {
      counts.more = true;
      break;
    }
    const stop = async (reason: string) => {
      await prisma.flowEnrollment.update({ where: { id: en.id }, data: { status: "stopped", stopReason: reason, nextAt: null } });
      await logAudit({ actorRole: "SYSTEM", clinicId: en.clinicId, action: "flow.winback.stopped", targetType: "Customer", targetId: en.customerId, metadata: { reason } });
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
    counts.onDesk++;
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
    const [, second] = winBackTimes(en.startedAt, settings.winBackDays, settings.winBackSecondDays);
    const last = en.step >= 1;
    await prisma.flowEnrollment.update({
      where: { id: en.id },
      data: {
        step: en.step + 1,
        leadId: desk.leadId,
        lastTouchAt: now,
        nextAt: last ? null : second,
        ...(last ? { status: "done", stopReason: "all_sent" } : {}),
      },
    });
    await logAudit({ actorRole: "SYSTEM", clinicId: en.clinicId, action: "flow.winback.desk", targetType: "Lead", targetId: desk.leadId, metadata: { step: en.step + 1, customerId: en.customerId } });
    if (last) counts.done++;
  }
  return { ...counts, texting: texting.smsEnabled ? ("on" as const) : ("off" as const) };
}
