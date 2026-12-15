import Link from "next/link";
import { headers } from "next/headers";
import { prisma } from "@/lib/prisma";
import { addDays, dayInTz, type Day } from "@/lib/call-center/time";
import { logCallCenterView } from "@/lib/call-center/views";
import { canEditSchedule, requireSchedulePage } from "@/lib/schedule/access";
import { currentFeed } from "@/lib/schedule/feeds-server";
import { loadScheduleSettings } from "@/lib/schedule/settings";
import { DAY_RE, SCHEDULE_TIMEZONE, monthDays, weekStart } from "@/lib/schedule/team";
import { loadPeople, loadShifts } from "@/lib/schedule/team-server";
import { CalendarLinkCard } from "@/components/schedule/calendar-link-card";
import { ScheduleClient } from "@/components/schedule/schedule-client";
import { ScheduleSettingsCard } from "@/components/schedule/schedule-settings-card";

export const dynamic = "force-dynamic";

/**
 * The team schedule: who's at which clinic each day, who's out, and the day's
 * notes. Super admins and the call center see it; super admins change it and
 * import the team's sheet. Everyone can add their own days to Google Calendar.
 */
export default async function TeamSchedulePage({ searchParams }: { searchParams: Promise<{ view?: string; day?: string }> }) {
  const session = await requireSchedulePage();
  const sp = await searchParams;
  const canEdit = canEditSchedule(session.user.originalRole);
  const today = dayInTz(new Date(), SCHEDULE_TIMEZONE);
  const view = sp.view === "month" ? "month" : "week";
  const anchor: Day = typeof sp.day === "string" && DAY_RE.test(sp.day) ? sp.day : today;

  const days = view === "week" ? Array.from({ length: 7 }, (_, i) => addDays(weekStart(anchor), i)) : monthDays(anchor.slice(0, 7));
  const prev = view === "week" ? addDays(anchor, -7) : `${monthShift(anchor, -1)}-01`;
  const next = view === "week" ? addDays(anchor, 7) : `${monthShift(anchor, 1)}-01`;

  const h = await headers();
  const host = h.get("x-forwarded-host") ?? h.get("host");
  const origin = host ? `${h.get("x-forwarded-proto") ?? "https"}://${host}` : null;
  const [shifts, clinics, people, feed, settings] = await Promise.all([
    loadShifts(days[0], days[days.length - 1]),
    prisma.clinic.findMany({ where: { isActive: true }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
    canEdit ? loadPeople() : Promise.resolve([]),
    currentFeed({ kind: "user", userId: session.user.id }, origin),
    canEdit ? loadScheduleSettings() : Promise.resolve(null),
  ]);

  await logCallCenterView(session, "ui.team_schedule.view", null, {
    view,
    isCurrent: days.includes(today),
    lines: shifts.length,
    canEdit,
    hasCalendarLink: !!feed,
  });

  return (
    <div className="space-y-8 max-w-7xl">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold text-ink">Team schedule</h2>
          <p className="text-sm text-ink-muted mt-0.5">
            Who&apos;s at which clinic each day. The Daily Flash report shows who&apos;s on duty from here.
            {canEdit ? " Click a cell to add someone, or a name to change it." : ""}
          </p>
        </div>
        {canEdit && (
          <Link href="/call-center/schedule/import" className="btn-secondary">
            Import the team&apos;s sheet
          </Link>
        )}
      </div>

      <ScheduleClient
        view={view}
        anchor={anchor}
        days={days}
        today={today}
        shifts={shifts}
        clinics={clinics}
        people={people.map((p) => ({ key: p.key, name: p.name }))}
        canEdit={canEdit}
        prev={prev}
        next={next}
      />

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <CalendarLinkCard
          kind="user"
          initial={feed}
          title="Your days in Google Calendar"
          description="A private link with your days on this schedule, the consults at the clinics you're working those days, and the consults you booked. Patients show as first name and last initial."
        />
        {settings && <ScheduleSettingsCard initial={settings} />}
      </div>
    </div>
  );
}

/** "2026-12" moved by n months. */
function monthShift(day: Day, n: number): string {
  const d = new Date(`${day.slice(0, 7)}-01T12:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + n);
  return d.toISOString().slice(0, 7);
}
