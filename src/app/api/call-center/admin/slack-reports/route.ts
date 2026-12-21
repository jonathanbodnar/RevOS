import { NextResponse } from "next/server";
import { z } from "zod";
import { logAudit } from "@/lib/audit";
import { prisma } from "@/lib/prisma";
import { requireCallCenterAdminApi } from "@/lib/call-center/access";
import { bad, readJson } from "@/lib/call-center/route-helpers";
import { EVENING_REPORTS, loadSlackChannels, runEveningReport } from "@/lib/evening-reports";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** "#name" or a channel id (C…/G…). */
const Channel = z
  .string()
  .trim()
  .max(80)
  .regex(/^(#[a-z0-9][a-z0-9._-]{0,79}|[CG][A-Z0-9]{6,20})$/, "Use #channel-name or a channel id like C0123ABCD.")
  .nullable();

const Save = z.object({ implementors: Channel.optional(), callcenter: Channel.optional() });
const Test = z.object({ kind: z.enum(Object.keys(EVENING_REPORTS) as [keyof typeof EVENING_REPORTS, ...(keyof typeof EVENING_REPORTS)[]]) });

/** Super admin: the evening reports' Slack channels (Call center → Team). */
export async function PUT(req: Request) {
  const g = await requireCallCenterAdminApi();
  if ("error" in g) return g.error;
  const parsed = Save.safeParse(await readJson(req));
  if (!parsed.success) return bad(parsed.error.issues[0]?.message ?? "Invalid input");
  const data: Record<string, string | null> = {};
  if (parsed.data.implementors !== undefined) data.slackImplementorChannel = parsed.data.implementors || null;
  if (parsed.data.callcenter !== undefined) data.slackCallCenterChannel = parsed.data.callcenter || null;
  await prisma.callCenterSettings.upsert({ where: { id: "default" }, create: { id: "default", ...data }, update: data });
  const channels = await loadSlackChannels();
  await logAudit({
    actorId: g.session.user.id,
    actorRole: g.session.user.originalRole,
    action: "slack_report.channels_update",
    targetType: "CallCenterSettings",
    targetId: "default",
    metadata: { changed: Object.keys(data), implementors: channels.implementors, callcenter: channels.callcenter },
  });
  return NextResponse.json({ data: channels });
}

/** Super admin: post a report now as a test (it doesn't count as the day's). */
export async function POST(req: Request) {
  const g = await requireCallCenterAdminApi();
  if ("error" in g) return g.error;
  const parsed = Test.safeParse(await readJson(req));
  if (!parsed.success) return bad("Invalid input");
  const r = await runEveningReport(parsed.data.kind, new Date(), { force: true, actorId: g.session.user.id, actorRole: g.session.user.originalRole ?? undefined });
  if (!r.sent) {
    const why =
      r.skipped === "no_channel"
        ? "Set the channel first."
        : r.skipped === "no_token"
          ? "The Slack bot isn't set up on the server (SLACK_BOT_TOKEN)."
          : r.slackError === "not_in_channel" || r.slackError === "channel_not_found"
            ? "Slack refused: invite the RevOS bot to that channel (/invite @revos_alerts) and try again."
            : `Slack refused (${r.slackError ?? "no answer"}).`;
    return NextResponse.json({ error: why, result: r }, { status: 409 });
  }
  return NextResponse.json({ data: r });
}
