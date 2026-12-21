/**
 * The directors' morning report: the Team report for the last work day,
 * posted to Slack by the morning cron (`/api/cron/call-center-morning-report`).
 *
 * Slack gets counts and caller names only, never patient details. It goes to
 * `CALL_CENTER_REPORT_SLACK_WEBHOOK_URL` if set, else through the RevOS bot to
 * the call center channel set on Call center → Team. With neither nothing is
 * sent and the report is still on /call-center/team (with a Copy button).
 */
import { prisma } from "../prisma";
import { logAudit } from "../audit";
import { isWorkDay } from "./time";
import { buildTeamReport, teamReportText } from "./team-server";
import { postSlackMessage } from "../notify";
import { loadSlackChannels } from "../evening-reports";

export const MORNING_REPORT_ACTION = "call_center.morning_report.send";

export type MorningReportResult = {
  day: string;
  sent: boolean;
  skipped?: "day_off" | "no_activity" | "no_channel" | "already_sent";
  status?: number;
};

export async function runMorningReport(now: Date, opts: { force?: boolean } = {}): Promise<MorningReportResult> {
  const clinics = await prisma.clinic.findMany({
    where: { isActive: true },
    select: { id: true, name: true, state: true },
    orderBy: { name: "asc" },
  });
  const report = await buildTeamReport({ clinics, now });
  const base = { day: report.day, clinics: clinics.length, callers: report.callers.length };

  const skip = async (skipped: NonNullable<MorningReportResult["skipped"]>): Promise<MorningReportResult> => {
    await logAudit({
      actorRole: "CRON",
      action: MORNING_REPORT_ACTION,
      targetType: "CallCenterReport",
      targetId: report.day,
      metadata: { ...base, channel: null, sent: false, skipped },
    });
    return { day: report.day, sent: false, skipped };
  };

  // No calling today means nobody to brief (Monday's report covers Friday).
  if (!isWorkDay(report.today, report.workDays)) return skip("day_off");
  // Before the call center goes live there is nothing to say.
  const anything = report.callers.some((c) => c.month.dials > 0) || report.clinics.some((c) => c.booked.goal !== null);
  if (!anything) return skip("no_activity");
  if (!opts.force && (await alreadySent(report.day))) return { day: report.day, sent: false, skipped: "already_sent" };

  // A webhook if one is set, else the bot to the call center's channel (Call center → Team).
  const url = process.env.CALL_CENTER_REPORT_SLACK_WEBHOOK_URL;
  const botChannel = url ? null : (await loadSlackChannels()).callcenter;
  if (!url && !(botChannel && process.env.SLACK_BOT_TOKEN)) return skip("no_channel");

  let status = 0;
  let accepted = false;
  if (url) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: teamReportText(report) }),
        signal: AbortSignal.timeout(15_000),
      });
      status = res.status;
    } catch (e) {
      console.error("[morning-report] Slack post failed", e instanceof Error ? e.message : e);
    }
    accepted = status >= 200 && status < 300;
  } else {
    const d = await postSlackMessage(botChannel!, teamReportText(report), { timeoutMs: 20_000 });
    status = d?.status ?? 0;
    accepted = !!d?.accepted;
  }
  await logAudit({
    actorRole: "CRON",
    action: MORNING_REPORT_ACTION,
    targetType: "CallCenterReport",
    targetId: report.day,
    metadata: { ...base, channel: url ? "slack" : "slack_bot", slackChannel: botChannel, sent: accepted, accepted, status },
  });
  return { day: report.day, sent: accepted, status };
}

async function alreadySent(day: string): Promise<boolean> {
  const rows = await prisma.auditLog.findMany({
    where: { action: MORNING_REPORT_ACTION, targetId: day },
    select: { metadata: true },
  });
  return rows.some((r) => {
    try {
      return JSON.parse(r.metadata ?? "{}").sent === true;
    } catch {
      return false;
    }
  });
}
