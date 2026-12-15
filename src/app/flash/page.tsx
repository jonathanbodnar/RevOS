import { headers } from "next/headers";
import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import { flashClinics, requireFlashPage } from "@/lib/flash/access";
import { isLocked, loadFlashDay, timeOfDayLabel } from "@/lib/flash/server";
import { clinicCalendar, dayAllowed, earliestDay } from "@/lib/flash/route-helpers";
import { dayInTz, formatDay } from "@/lib/call-center/time";
import { DECRYPT_FAILED } from "@/lib/encryption";
import { SCHEDULE_TIMEZONE } from "@/lib/schedule/team";
import { clinicsForPersonOn, onDutyAt } from "@/lib/schedule/team-server";
import { FlashClient } from "./flash-client";

export const dynamic = "force-dynamic";

/**
 * The Daily Flash Report: pick the clinic and day, mark each consult, and
 * submit. Rows start from the call center's bookings for that day.
 */
export default async function FlashPage({ searchParams }: { searchParams: Promise<{ clinic?: string; day?: string }> }) {
  const { session, user } = await requireFlashPage();
  const sp = await searchParams;
  const role = session.user.originalRole;
  const clinics = await flashClinics(session);
  const h = await headers();
  const prefetch = !!h.get("next-router-prefetch") || h.get("purpose") === "prefetch";

  if (clinics.length === 0) {
    if (!prefetch) {
      await logAudit({ actorId: user.id, actorRole: role, action: "ui.flash.view", targetType: "FlashReport", metadata: { noClinics: true } });
    }
    return (
      <div className="card-pad text-base text-ink-muted">
        You haven&apos;t been given any clinics yet. Ask a RevOS admin to add you to the clinics you run consults at.
      </div>
    );
  }

  // The clinic asked for, else the one the team schedule has them at today,
  // else the one they last filed for, else the first.
  let clinic = clinics.find((c) => c.id === sp.clinic);
  if (!clinic) {
    const scheduled = await clinicsForPersonOn(user.id, user.implementorId, dayInTz(new Date(), SCHEDULE_TIMEZONE));
    clinic = clinics.find((c) => scheduled.includes(c.id));
  }
  if (!clinic) {
    const last = await prisma.flashReport.findFirst({
      where: { userId: user.id, clinicId: { in: clinics.map((c) => c.id) } },
      orderBy: { updatedAt: "desc" },
      select: { clinicId: true },
    });
    clinic = clinics.find((c) => c.id === last?.clinicId) ?? clinics[0];
  }
  const now = new Date();
  const cal = await clinicCalendar(clinic.id, now);
  const day = typeof sp.day === "string" && dayAllowed(sp.day, cal.today, role) ? sp.day : cal.today;
  const [data, duty] = await Promise.all([loadFlashDay({ clinicId: clinic.id, userId: user.id, day, tz: cal.tz }), onDutyAt(clinic.id, day)]);
  const submittedAt = data.report?.submittedAt ?? null;
  const locked = isLocked(submittedAt, now, cal.tz);
  const submittedDay = submittedAt ? dayInTz(submittedAt, cal.tz) : null;
  const submittedLabel = submittedAt
    ? submittedDay === cal.today
      ? timeOfDayLabel(submittedAt, cal.tz)
      : `${formatDay(submittedDay!)} at ${timeOfDayLabel(submittedAt, cal.tz)}`
    : null;

  if (!prefetch) {
    await logAudit({
      actorId: user.id,
      actorRole: role,
      clinicId: clinic.id,
      action: "ui.flash.view",
      targetType: "FlashReport",
      targetId: data.report?.id ?? null,
      metadata: {
        day,
        isToday: day === cal.today,
        clinics: clinics.length,
        saved: !!data.report,
        submitted: !!submittedAt,
        locked,
        rows: data.rows.length,
        fromCallCenter: data.rows.filter((r) => r.fromCallCenter).length,
        paidInRevos: data.rows.filter((r) => r.revos).length,
        suggestions: data.suggestions.length,
        onDuty: duty.names.length,
        scheduledHere: duty.userIds.includes(user.id),
      },
    });
  }

  return (
    <FlashClient
      key={`${clinic.id}|${day}`}
      clinics={clinics.map((c) => ({ id: c.id, name: c.name }))}
      clinicId={clinic.id}
      day={day}
      today={cal.today}
      minDay={earliestDay(cal.today, role)}
      implementorName={user.implementorName}
      signerName={user.name}
      submittedLabel={submittedLabel}
      locked={locked}
      rows={data.rows}
      suggestions={data.suggestions}
      notes={data.report?.notes === DECRYPT_FAILED ? null : (data.report?.notes ?? "")}
      onDuty={duty.names}
    />
  );
}
