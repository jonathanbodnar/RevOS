/**
 * The day's two Slack reports, posted automatically in the evening (Central):
 *   - 6 PM, implementors' channel: the daily flash consults. Each clinic's
 *     report (consults, sold, not sold, NQ, push, close ratio, down
 *     payments), anyone on the schedule at a clinic who hasn't filed yet, and
 *     the day's totals.
 *   - 7 PM, call center channel: the daily flash calls. The Team report for
 *     today (each caller's dials, people reached, booked; each clinic's booked
 *     against its goal).
 *
 * Counts, clinics and staff names only: never a patient's name. Channels are
 * set on Call center → Team (CallCenterSettings); the bot (SLACK_BOT_TOKEN)
 * must be invited to each. Run by .github/workflows/evening-slack-reports.yml
 * at 23:00, 00:00 and 01:00 UTC (which covers 6 and 7 PM in both CST and
 * CDT); each report goes once a day, from its hour on. Each attempt writes one
 * slack_report.<kind> audit row: sent or why not.
 */
import { prisma } from "./prisma";
import { logAudit } from "./audit";
import { postSlackMessage } from "./notify";
import { dayInTz, isWorkDay, zonedParts, type Day } from "./call-center/time";
import { TEAM_TIMEZONE, appUrl, buildTeamReport, teamReportText } from "./call-center/team-server";
import { flashTotals, formatRatio, type FlashTotals } from "./flash/report";

export const EVENING_REPORTS = {
  implementors: { hour: 18, action: "slack_report.implementors", label: "Daily flash consults (implementors)" },
  callcenter: { hour: 19, action: "slack_report.callcenter", label: "Daily flash calls (call center)" },
} as const;
export type EveningReportKind = keyof typeof EVENING_REPORTS;

export type EveningReportResult = {
  kind: EveningReportKind;
  day: Day;
  sent: boolean;
  skipped?: "too_early" | "already_sent" | "no_channel" | "no_token" | "day_off" | "nothing_today";
  slackError?: string;
};

/** Slack's three reserved characters. */
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const money = (cents: number) => `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const prettyDay = (day: Day) => {
  const d = new Date(`${day}T12:00:00Z`);
  return d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
};

export async function loadSlackChannels(): Promise<{ implementors: string | null; callcenter: string | null }> {
  const s = await prisma.callCenterSettings.findUnique({
    where: { id: "default" },
    select: { slackImplementorChannel: true, slackCallCenterChannel: true },
  });
  return { implementors: s?.slackImplementorChannel?.trim() || null, callcenter: s?.slackCallCenterChannel?.trim() || null };
}

async function alreadySent(action: string, day: Day): Promise<boolean> {
  const rows = await prisma.auditLog.findMany({ where: { action, targetId: day }, select: { metadata: true } });
  return rows.some((r) => {
    try {
      const m = JSON.parse(r.metadata ?? "{}");
      // A test post (the Team page's button) isn't the day's report.
      return m.sent === true && !m.test;
    } catch {
      return false;
    }
  });
}

type ImplementorDay = {
  text: string;
  reports: number;
  submitted: number;
  missing: number;
  totals: Pick<FlashTotals, "consults" | "sold" | "downPaymentCents">;
};

/** The 6 PM post: each clinic's flash report for the day, who hasn't filed, and the totals. */
export async function implementorDayText(day: Day): Promise<ImplementorDay> {
  const [reports, shifts] = await Promise.all([
    prisma.flashReport.findMany({
      where: { day },
      select: {
        clinicId: true,
        userId: true,
        implementorId: true,
        submittedAt: true,
        clinic: { select: { name: true } },
        implementor: { select: { name: true } },
        user: { select: { name: true, email: true } },
        consults: { select: { status: true, downPaymentCents: true, method: true, rpaFiled: true } },
      },
      orderBy: [{ clinic: { name: "asc" } }],
    }),
    prisma.teamShift.findMany({
      where: { day, kind: "on_site", clinicId: { not: null }, OR: [{ implementorId: { not: null } }, { user: { role: "IMPLEMENTOR" } }] },
      select: { clinicId: true, userId: true, implementorId: true, label: true, clinic: { select: { name: true } }, implementor: { select: { name: true } }, user: { select: { name: true } } },
    }),
  ]);

  const lines: string[] = [`*Daily flash consults · ${prettyDay(day)}*`];
  const all: Parameters<typeof flashTotals>[0] = [];
  for (const r of reports) {
    const t = flashTotals(r.consults);
    if (r.submittedAt) all.push(...r.consults);
    const who = r.implementor?.name ?? r.user.name ?? r.user.email ?? "Implementor";
    const money_ = t.sold ? ` · Down payments ${money(t.downPaymentCents)}` : "";
    lines.push(
      `• *${esc(r.clinic.name)}* · ${esc(who)}${r.submittedAt ? "" : " _(not submitted yet)_"}: ${t.consults} consults · Sold ${t.sold} · Not sold ${t.notSold} · NQ ${t.nq} · Push ${t.push} · Close ${formatRatio(t.closeRatio)}${money_}`,
    );
  }
  // Scheduled at a clinic today with no report from them there.
  const filed = new Set(reports.flatMap((r) => [`${r.clinicId}|u:${r.userId}`, ...(r.implementorId ? [`${r.clinicId}|i:${r.implementorId}`] : [])]));
  const missing = shifts.filter((s) => !(s.userId && filed.has(`${s.clinicId}|u:${s.userId}`)) && !(s.implementorId && filed.has(`${s.clinicId}|i:${s.implementorId}`)));
  const seen = new Set<string>();
  const missingNames = missing
    .map((s) => `${esc(s.implementor?.name ?? s.user?.name ?? s.label)} (${esc(s.clinic?.name ?? "")})`)
    .filter((n) => (seen.has(n) ? false : (seen.add(n), true)));
  if (!reports.length) lines.push("No flash reports filed today.");
  if (missingNames.length) lines.push(`No report yet: ${missingNames.join(", ")}`);
  const t = flashTotals(all);
  const submitted = reports.filter((r) => r.submittedAt).length;
  if (submitted) {
    lines.push(`*Total (submitted):* ${t.consults} consults · Sold ${t.sold} · Close ${formatRatio(t.closeRatio)} · Down payments ${money(t.downPaymentCents)}`);
  }
  lines.push(`<${appUrl()}/admin/flash-reports?from=${day}&to=${day}|Open the flash reports in RevOS>`);
  return {
    text: lines.join("\n"),
    reports: reports.length,
    submitted,
    missing: missingNames.length,
    totals: { consults: t.consults, sold: t.sold, downPaymentCents: t.downPaymentCents },
  };
}

/** The 7 PM post: today's Team report (the same numbers as Call center → Team). */
export async function callCenterDayText(now: Date, day: Day) {
  const clinics = await prisma.clinic.findMany({ where: { isActive: true }, select: { id: true, name: true, state: true }, orderBy: { name: "asc" } });
  const report = await buildTeamReport({ clinics, now, dayParam: day });
  const dials = report.callers.reduce((n, c) => n + c.day.dials, 0);
  const text = teamReportText(report).replace(/^\*[^*\n]*\*/, `*Daily flash calls · ${prettyDay(day)}*`);
  return { text, report, dials, workDay: isWorkDay(report.today, report.workDays) };
}

/**
 * Post one evening report if it's due: from its hour (Central), once a day.
 * `force` (the Test button) posts now, whatever the time, and doesn't count as
 * the day's report.
 */
export async function runEveningReport(kind: EveningReportKind, now: Date, opts: { force?: boolean; actorId?: string | null; actorRole?: string } = {}): Promise<EveningReportResult> {
  const cfg = EVENING_REPORTS[kind];
  const day = dayInTz(now, TEAM_TIMEZONE);
  const actor = { actorId: opts.actorId ?? null, actorRole: opts.actorRole ?? "CRON" };
  const record = (metadata: Record<string, unknown>) =>
    logAudit({ ...actor, action: cfg.action, targetType: "SlackReport", targetId: day, metadata: { kind, test: !!opts.force, ...metadata } });

  if (!opts.force) {
    if (zonedParts(now, TEAM_TIMEZONE).hour < cfg.hour) return { kind, day, sent: false, skipped: "too_early" };
    if (await alreadySent(cfg.action, day)) return { kind, day, sent: false, skipped: "already_sent" };
  }
  const channel = (await loadSlackChannels())[kind];
  const skip = async (skipped: NonNullable<EveningReportResult["skipped"]>, extra: Record<string, unknown> = {}) => {
    await record({ sent: false, skipped, channelSet: !!channel, ...extra });
    return { kind, day, sent: false, skipped };
  };
  if (!channel) return skip("no_channel");
  if (!process.env.SLACK_BOT_TOKEN) return skip("no_token");

  let text: string;
  let counts: Record<string, unknown>;
  if (kind === "implementors") {
    const r = await implementorDayText(day);
    if (!opts.force && !r.reports && !r.missing) return skip("nothing_today");
    text = r.text;
    counts = { reports: r.reports, submitted: r.submitted, missing: r.missing, consults: r.totals.consults, sold: r.totals.sold };
  } else {
    const r = await callCenterDayText(now, day);
    if (!opts.force && !r.workDay) return skip("day_off");
    text = r.text;
    counts = { dials: r.dials, callers: r.report.callers.length, booked: r.report.booked };
  }
  if (opts.force) text = `_Test post from RevOS. The real one goes at ${cfg.hour - 12} PM Central._\n${text}`;
  // A report waits longer than an alert for Slack, so a slow answer isn't taken as a failure (and posted again).
  const delivery = await postSlackMessage(channel, text, { timeoutMs: 20_000 });
  const sent = !!delivery?.accepted;
  await record({ sent, channelSet: true, channel, status: delivery?.status ?? 0, slackError: delivery?.slackError ?? null, ...counts });
  return { kind, day, sent, ...(delivery?.slackError ? { slackError: delivery.slackError } : {}) };
}
