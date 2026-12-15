/**
 * Push: a sold patient with no card on file. "Sold" means a daily flash
 * report marked their consult Sold or Push, or they have an active plan; "no
 * card" means no active card at all. Lisa's Push list (Admin → Flows) and the
 * card requests both read `pushList`.
 *
 * Card requests (flow "card_request"): each Push patient sold in the last
 * `cardRequestLookbackDays` (default 60) is enrolled once per sale (refKey
 * push:<sold day>) and texted a save-card link on the clinic's schedule
 * (default: days 0, 2, 5 and 10 after enrolment), at most one text per run,
 * until a card arrives, they reply STOP, or the schedule ends.
 */
import { Prisma } from "@prisma/client";
import { prisma } from "../prisma";
import { logAudit } from "../audit";
import { usMobile } from "../phone";
import { SUPPORT_PHONE } from "../sms-program";
import { dayKey } from "../billing";
import { clinicTextInfo } from "../texting/appointments";
import { loadTextingSettings } from "../texting/send";
import { flowSettingsCache, notPausedWhere } from "./config";
import { dueStep, DAY_MS } from "./rules";
import { accountTextsOn, saveCardLinkFor, safely, sendFlowText } from "./send";
import { isPaused } from "./settings";
import { renderTemplate } from "./templates";

export type PushRow = {
  customerId: string;
  clinicId: string | null;
  name: string;
  phone: string | null;
  /** When they were sold (the flash report's day, or when their plan was made). */
  soldAt: Date;
  /** What made them "sold". */
  via: "flash" | "plan";
  daysWaiting: number;
};

function fullName(c: { firstName: string | null; lastName: string | null }) {
  return [c.firstName, c.lastName].filter(Boolean).join(" ").trim() || "(no name)";
}

/** Everyone in Push now, longest-waiting first. */
export async function pushList(opts: { clinicId?: string | null; now?: Date } = {}): Promise<PushRow[]> {
  const now = opts.now ?? new Date();
  const clinicFilter = opts.clinicId ? { clinicId: opts.clinicId } : {};
  const [consults, subs, schedules] = await Promise.all([
    prisma.flashConsult.findMany({
      where: { status: { in: ["sold", "push"] }, customerId: { not: null } },
      select: { customerId: true, reportId: true },
    }),
    prisma.subscription.findMany({ where: { status: "active", ...clinicFilter }, select: { customerId: true, clinicId: true, createdAt: true } }),
    prisma.paymentSchedule.findMany({ where: { status: "active", ...clinicFilter }, select: { customerId: true, clinicId: true, createdAt: true } }),
  ]);
  const reports = consults.length
    ? await prisma.flashReport.findMany({ where: { id: { in: [...new Set(consults.map((c) => c.reportId))] } }, select: { id: true, day: true, clinicId: true } })
    : [];
  const reportById = new Map(reports.map((r) => [r.id, r]));
  const sold = new Map<string, { soldAt: Date; via: "flash" | "plan"; clinicId: string | null }>();
  const note = (customerId: string, at: Date, via: "flash" | "plan", clinicId: string | null) => {
    const cur = sold.get(customerId);
    if (!cur || at < cur.soldAt) sold.set(customerId, { soldAt: at, via, clinicId: clinicId ?? cur?.clinicId ?? null });
  };
  for (const c of consults) {
    const report = reportById.get(c.reportId);
    if (!c.customerId || !report || (opts.clinicId && report.clinicId !== opts.clinicId)) continue;
    // A flash day is a clinic-local calendar day: noon UTC keeps it on that day.
    note(c.customerId, new Date(`${report.day}T12:00:00Z`), "flash", report.clinicId);
  }
  for (const s of [...subs, ...schedules]) note(s.customerId, s.createdAt, "plan", s.clinicId);
  if (!sold.size) return [];

  const ids = [...sold.keys()];
  const [withCard, customers] = await Promise.all([
    prisma.paymentMethod.findMany({ where: { customerId: { in: ids }, isActive: true }, select: { customerId: true }, distinct: ["customerId"] }),
    prisma.customer.findMany({ where: { id: { in: ids }, isActive: true }, select: { id: true, firstName: true, lastName: true, phone: true, clinicId: true } }),
  ]);
  const hasCard = new Set(withCard.map((p) => p.customerId));
  const rows: PushRow[] = [];
  for (const c of customers) {
    if (hasCard.has(c.id)) continue;
    const s = sold.get(c.id)!;
    rows.push({
      customerId: c.id,
      clinicId: c.clinicId ?? s.clinicId,
      name: fullName(c),
      phone: c.phone,
      soldAt: s.soldAt,
      via: s.via,
      daysWaiting: Math.max(0, Math.floor((now.getTime() - s.soldAt.getTime()) / DAY_MS)),
    });
  }
  return rows.sort((a, b) => a.soldAt.getTime() - b.soldAt.getTime());
}

/**
 * The card-request step of the flows cron: enrol new Push patients, then
 * text the ones that are due. Returns counts.
 */
export async function runCardRequests(now: Date, outOfTime: () => boolean = () => false) {
  const counts = { push: 0, enrolled: 0, sent: 0, skipped: 0, done: 0, stopped: 0, more: false };
  const texting = await loadTextingSettings();
  // Card requests are account texts: nothing is enrolled until they can go.
  if (!accountTextsOn(texting)) return { ...counts, texting: "off" as const };
  const settingsFor = flowSettingsCache();
  const push = await pushList({ now });
  counts.push = push.length;
  const inPush = new Set(push.map((p) => p.customerId));

  for (const p of push) {
    if (outOfTime()) {
      counts.more = true;
      break;
    }
    const settings = await settingsFor(p.clinicId);
    if (isPaused(settings, "card_request")) continue;
    // Only recent sales: turning this on doesn't text everyone ever sold.
    if (p.soldAt.getTime() < now.getTime() - settings.cardRequestLookbackDays * DAY_MS) continue;
    const refKey = `push:${dayKey(p.soldAt)}`;
    const known = await prisma.flowEnrollment.findUnique({
      where: { flow_customerId_refKey: { flow: "card_request", customerId: p.customerId, refKey } },
      select: { id: true },
    });
    if (known) continue;
    try {
      await prisma.flowEnrollment.create({
        data: {
          flow: "card_request",
          clinicId: p.clinicId,
          customerId: p.customerId,
          refKey,
          startedAt: now,
          nextAt: new Date(now.getTime() + settings.cardRequestDays[0] * DAY_MS),
        },
      });
      counts.enrolled++;
      await logAudit({ actorRole: "SYSTEM", clinicId: p.clinicId, action: "flow.card_request.enrolled", targetType: "Customer", targetId: p.customerId });
    } catch (e) {
      if (!(e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002")) throw e;
    }
  }

  // A paused clinic's requests wait without taking the others' places in the batch.
  const due = await prisma.flowEnrollment.findMany({
    where: { flow: "card_request", status: "active", nextAt: { lte: now }, ...(await notPausedWhere("card_request")) },
    orderBy: { nextAt: "asc" },
    take: 300,
  });
  for (const en of due) {
    if (outOfTime()) {
      counts.more = true;
      break;
    }
    const stop = async (status: "done" | "stopped", reason: string) => {
      await prisma.flowEnrollment.update({ where: { id: en.id }, data: { status, stopReason: reason, nextAt: null } });
      await logAudit({ actorRole: "SYSTEM", clinicId: en.clinicId, action: `flow.card_request.${status}`, targetType: "Customer", targetId: en.customerId, metadata: { reason } });
      if (status === "done") counts.done++;
      else counts.stopped++;
    };
    // A card arrived (or they're no longer sold, or inactive): nothing left to ask.
    if (!inPush.has(en.customerId)) {
      await stop("done", "card_added");
      continue;
    }
    const settings = await settingsFor(en.clinicId);
    if (isPaused(settings, "card_request")) continue;
    const customer = await prisma.customer.findUnique({ where: { id: en.customerId }, select: { firstName: true, phone: true, clinicId: true } });
    const clinicId = en.clinicId ?? customer?.clinicId ?? null;
    if (!customer || !clinicId) {
      await stop("stopped", "no_clinic");
      continue;
    }
    const phone = customer.phone ? usMobile(customer.phone) : null;
    const consent = phone ? await prisma.smsConsent.findUnique({ where: { phone } }) : null;
    if (consent?.optedOutAt) {
      await stop("stopped", "opted_out");
      continue;
    }
    const step = dueStep({ startedAt: en.startedAt, days: settings.cardRequestDays, step: en.step, now });
    if (step.send) {
      const info = await clinicTextInfo(clinicId);
      const link = info ? await saveCardLinkFor({ customerId: en.customerId, clinicId, flow: "card_request" }) : null;
      const res = info && link
        ? await safely("card request", () =>
            sendFlowText({
              flow: "card_request",
              key: `card_request:${en.id}:${step.nextStep}`,
              clinicId,
              customerId: en.customerId,
              phone: customer.phone,
              kind: "card_request",
              texting,
              body: renderTemplate(settings.templates.card_request, {
                firstName: customer.firstName ?? "",
                clinic: info.name,
                link,
                supportPhone: SUPPORT_PHONE ?? "",
              }),
            }),
          )
        : { status: "skipped", reason: link ? "no_clinic" : "no_https_app_url" };
      if (res?.status === "sent" || res?.status === "queued") counts.sent++;
      else counts.skipped++;
    }
    await prisma.flowEnrollment.update({
      where: { id: en.id },
      data: {
        step: step.nextStep,
        nextAt: step.nextAt,
        ...(step.send ? { lastTouchAt: now } : {}),
        ...(step.nextAt ? {} : { status: "done", stopReason: "all_sent" }),
      },
    });
    if (!step.nextAt) counts.done++;
  }
  return { ...counts, texting: "on" as const };
}
