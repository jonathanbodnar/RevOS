import Link from "next/link";
import { logAudit } from "@/lib/audit";
import { accessibleClinics, requireCallDirectorPage } from "@/lib/call-center/access";
import { bookRate, contactRate, formatMonth, pct, talkLabel } from "@/lib/call-center/team";
import { buildTeamReport, teamReportText } from "@/lib/call-center/team-server";
import { formatDay } from "@/lib/call-center/time";
import { PaceBadge, PaceCard, paceDetail } from "@/components/call-center/pace";
import { TrackedCopyButton } from "@/components/call-center/tracked-copy-button";
import { prisma } from "@/lib/prisma";
import { formatDateTime } from "@/lib/call-center/time";
import { EVENING_REPORTS, loadSlackChannels, type EveningReportKind } from "@/lib/evening-reports";
import { SlackReportsCard } from "./slack-reports-card";

export const dynamic = "force-dynamic";

/**
 * Directors' view of the whole call center: the month against its goals,
 * and how each caller did on the selected day (the morning report).
 */
export default async function TeamPage({ searchParams }: { searchParams: Promise<{ day?: string }> }) {
  const session = await requireCallDirectorPage();
  const { day } = await searchParams;
  const clinics = await accessibleClinics(session);
  const r = await buildTeamReport({ clinics, now: new Date(), dayParam: typeof day === "string" ? day : null });
  const text = teamReportText(r);
  const isDefault = r.day === r.defaultDay;
  const goals = r.callerGoals;
  const superAdmin = session.user.originalRole === "SUPER_ADMIN";
  // The evening reports' channels and how each last went (super admins set them).
  const slack = superAdmin ? await slackReportsState() : null;

  await logAudit({
    actorId: session.user.id,
    actorRole: session.user.originalRole,
    action: "ui.call_center_team.view",
    targetType: "CallCenterReport",
    targetId: r.day,
    metadata: {
      day: r.day,
      isDefaultDay: isDefault,
      clinics: r.clinics.length,
      callers: r.callers.length,
      bookedStatus: r.booked.status,
      clinicsWithoutGoal: r.noGoal.length,
      slackChannelsSet: slack ? Object.values(slack.channels).filter(Boolean).length : null,
    },
  });

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <div className="text-base font-semibold text-ink">
            {isDefault ? "Morning report" : r.day === r.today ? "Today so far" : "Day report"} · {formatDay(r.day)}
          </div>
          <div className="text-xs text-ink-subtle">
            {formatMonth(r.month)} goals for {r.clinics.length} clinic{r.clinics.length === 1 ? "" : "s"}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Link className="btn-secondary !py-1.5" href={`/call-center/team?day=${r.prevDay}`}>
            ← {formatDay(r.prevDay)}
          </Link>
          {r.nextDay && (
            <Link className="btn-secondary !py-1.5" href={`/call-center/team?day=${r.nextDay}`}>
              {formatDay(r.nextDay)} →
            </Link>
          )}
          {!isDefault && (
            <Link className="btn-ghost !py-1.5" href="/call-center/team">
              Morning report
            </Link>
          )}
          <TrackedCopyButton value={text} label="Copy for Slack" action="ui.call_center_team.copy_report" day={r.day} />
          <Link className="btn-primary" href={`/call-center/team/goals?month=${r.month}`}>
            Set goals
          </Link>
        </div>
      </div>

      {r.noGoal.length > 0 && (
        <div className="card-pad border-amber-200 bg-amber-50/60 text-sm text-amber-900">
          No {formatMonth(r.month)} goal yet for {r.noGoal.join(", ")}.{" "}
          <Link className="underline font-medium" href={`/call-center/team/goals?month=${r.month}`}>
            Set goals
          </Link>{" "}
          to see whether {r.noGoal.length === 1 ? "it's" : "they're"} on pace.
        </div>
      )}

      <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
        <PaceCard title={`Consults booked · ${formatMonth(r.month)}`} pace={r.booked} noun="booked" />
        <PaceCard title={`Shows · ${formatMonth(r.month)}`} pace={r.showed} noun="showed" />
      </div>

      <div className="card overflow-x-auto">
        <div className="px-6 pt-5 pb-3 section-title">By clinic</div>
        <table className="table">
          <thead>
            <tr>
              <th>Clinic</th>
              <th className="!text-right">Booked this month</th>
              <th>Pace</th>
              <th className="!text-right">Showed</th>
              <th className="!text-right">Dials {formatDay(r.day)}</th>
              <th className="!text-right">Booked {formatDay(r.day)}</th>
            </tr>
          </thead>
          <tbody>
            {r.clinics.map((c) => (
              <tr key={c.id}>
                <td className="font-medium">
                  <Link className="hover:underline" href={`/call-center/${c.id}/report?day=${r.day}`}>
                    {c.name}
                  </Link>
                </td>
                <td className="text-right tabular-nums whitespace-nowrap">
                  {c.booked.actual}
                  {c.booked.goal !== null && <span className="text-ink-subtle"> / {c.booked.goal}</span>}
                </td>
                <td>
                  <div className="flex items-center gap-2">
                    <PaceBadge pace={c.booked} />
                    <span className="text-xs text-ink-muted">{c.booked.goal !== null ? paceDetail(c.booked) : ""}</span>
                  </div>
                </td>
                <td className="text-right tabular-nums whitespace-nowrap">
                  {c.showed.actual}
                  {c.showed.goal !== null && <span className="text-ink-subtle"> / {c.showed.goal}</span>}
                </td>
                <td className="text-right tabular-nums">{c.dayTally.dials}</td>
                <td className="text-right tabular-nums">{c.dayTally.booked}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="card overflow-x-auto">
        <div className="px-6 pt-5 pb-1 section-title">By caller · {formatDay(r.day)}</div>
        <div className="px-6 pb-3 text-sm text-ink-muted">
          {goals.dials || goals.booked
            ? `Daily goal per caller: ${[goals.dials ? `${goals.dials} dials` : null, goals.booked ? `${goals.booked} booked` : null].filter(Boolean).join(", ")}.`
            : "No daily goal per caller yet."}{" "}
          Notes compare each caller with the team that day.
        </div>
        <table className="table">
          <thead>
            <tr>
              <th>Caller</th>
              <th className="!text-right">Dials</th>
              <th className="!text-right">Talked to</th>
              <th className="!text-right">Booked</th>
              <th className="!text-right">Reached</th>
              <th className="!text-right">Booked per talk</th>
              <th className="!text-right">Talk time</th>
              <th className="!text-right">Month: booked · showed</th>
              <th>To talk about</th>
            </tr>
          </thead>
          <tbody>
            {r.callers.length === 0 && (
              <tr>
                <td colSpan={9} className="text-ink-muted">
                  No callers yet. Add call center users in Admin → Users.
                </td>
              </tr>
            )}
            {r.callers.map((c) => (
              <tr key={c.userId}>
                <td className="font-medium whitespace-nowrap">{c.name}</td>
                <td className="text-right tabular-nums">{c.day.dials}</td>
                <td className="text-right tabular-nums">{c.day.talked}</td>
                <td className="text-right tabular-nums text-emerald-700 font-medium">{c.day.booked}</td>
                <td className="text-right tabular-nums">{pct(contactRate(c.day))}</td>
                <td className="text-right tabular-nums">{pct(bookRate(c.day))}</td>
                <td className="text-right tabular-nums whitespace-nowrap">{talkLabel(c.day.talkSeconds)}</td>
                <td className="text-right tabular-nums whitespace-nowrap">
                  {c.month.booked} · {c.monthShowed}
                  <span className="text-ink-subtle text-xs"> in {c.daysWorked}d</span>
                </td>
                <td>
                  {c.notes.length === 0 ? (
                    <span className="text-xs text-emerald-700">On track</span>
                  ) : (
                    <div className="flex flex-wrap gap-1">
                      {c.notes.map((n) => (
                        <span key={n} className="badge-yellow">
                          {n}
                        </span>
                      ))}
                    </div>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
          {r.callers.length > 0 && (
            <tbody>
              <tr className="font-semibold bg-surface-base/60">
                <td>Team</td>
                <td className="text-right tabular-nums">{r.team.dials}</td>
                <td className="text-right tabular-nums">{r.team.talked}</td>
                <td className="text-right tabular-nums">{r.team.booked}</td>
                <td className="text-right tabular-nums">{pct(contactRate(r.team))}</td>
                <td className="text-right tabular-nums">{pct(bookRate(r.team))}</td>
                <td className="text-right tabular-nums whitespace-nowrap">{talkLabel(r.team.talkSeconds)}</td>
                <td colSpan={2} />
              </tr>
            </tbody>
          )}
        </table>
      </div>

      {slack && <SlackReportsCard channels={slack.channels} last={slack.last} />}

      <p className="text-xs text-ink-subtle">
        The morning report covers the last work day and goes to Slack at 6–7 AM Central when a Slack channel is connected.
        Today&apos;s numbers go at 7 PM Central. Callers see their own numbers on each clinic&apos;s Report tab.
      </p>
    </div>
  );
}

async function slackReportsState() {
  const channels = await loadSlackChannels();
  const kinds = Object.keys(EVENING_REPORTS) as EveningReportKind[];
  const rows = await prisma.auditLog.findMany({
    where: { action: { in: kinds.map((k) => EVENING_REPORTS[k].action) } },
    orderBy: { createdAt: "desc" },
    take: 20,
    select: { action: true, createdAt: true, metadata: true },
  });
  const last = Object.fromEntries(
    kinds.map((k) => {
      const row = rows.find((x) => x.action === EVENING_REPORTS[k].action);
      if (!row) return [k, null];
      let m: { sent?: boolean; skipped?: string; slackError?: string } = {};
      try {
        m = JSON.parse(row.metadata ?? "{}");
      } catch {
        // not JSON
      }
      return [k, { at: formatDateTime(row.createdAt.toISOString(), "America/Chicago"), sent: !!m.sent, why: m.skipped ?? m.slackError ?? null }];
    }),
  ) as Record<EveningReportKind, { at: string; sent: boolean; why: string | null } | null>;
  return { channels, last };
}
