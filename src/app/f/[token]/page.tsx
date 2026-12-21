import Image from "next/image";
import type { Metadata } from "next";
import { headers } from "next/headers";
import { logAudit } from "@/lib/audit";
import { addDays, dayInTz, formatDay } from "@/lib/call-center/time";
import { DECRYPT_FAILED } from "@/lib/encryption";
import { clinicCalendar } from "@/lib/flash/route-helpers";
import { isLocked, loadFlashDay, timeOfDayLabel } from "@/lib/flash/server";
import { assignmentOn } from "@/lib/implementors/assignments";
import { findFlashLink, linkClinics, linkDayAllowed, linkUser, LINK_GONE } from "@/lib/implementors/flash-link";
import { SCHEDULE_TIMEZONE } from "@/lib/schedule/team";
import { onDutyAt } from "@/lib/schedule/team-server";
import { FlashClient } from "@/app/flash/flash-client";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Daily flash report", robots: { index: false, follow: false } };

function Shell({ children, name }: { children: React.ReactNode; name?: string }) {
  return (
    <div className="min-h-screen bg-surface-base">
      <header className="sticky top-0 z-30 border-b border-line bg-white/95 backdrop-blur">
        <div className="mx-auto flex h-14 max-w-4xl items-center justify-between gap-2 px-4 sm:px-6">
          <div className="flex min-w-0 items-center gap-3">
            <Image src="/logogrey.png" alt="RevOS" width={84} height={28} className="h-7 w-auto" priority />
            <span className="truncate text-sm font-medium text-ink">Daily flash report{name ? ` · ${name}` : ""}</span>
          </div>
        </div>
      </header>
      <main className="mx-auto max-w-4xl px-4 pb-40 pt-5 sm:px-6">{children}</main>
    </div>
  );
}

/**
 * An implementor's own link: today's flash report (consults and program
 * revenue in one form) for the clinic they're assigned to, pre-filled with
 * that clinic's bookings for the day and the sales RevOS took. No login
 * (src/lib/implementors/flash-link.ts).
 */
export default async function FlashLinkPage({ params, searchParams }: { params: Promise<{ token: string }>; searchParams: Promise<{ clinic?: string; day?: string }> }) {
  const { token } = await params;
  const sp = await searchParams;
  const h = await headers();
  const prefetch = !!h.get("next-router-prefetch") || h.get("purpose") === "prefetch";
  const link = await findFlashLink(token);
  if (!link) {
    if (!prefetch) await logAudit({ actorRole: "PUBLIC", action: "ui.flash_link.view", targetType: "Implementor", metadata: { valid: false } });
    return (
      <Shell>
        <div className="card-pad text-base text-ink-muted">{LINK_GONE}</div>
      </Shell>
    );
  }
  const imp = link.implementor;
  const user = await linkUser(imp.id);
  const now = new Date();
  const centralToday = dayInTz(now, SCHEDULE_TIMEZONE);
  const [clinics, assignment] = await Promise.all([linkClinics(imp.id, [user.id], centralToday), assignmentOn(imp.id, centralToday)]);

  if (!clinics.length) {
    if (!prefetch) await logAudit({ actorRole: "IMPLEMENTOR_LINK", action: "ui.flash_link.view", targetType: "Implementor", targetId: imp.id, metadata: { valid: true, noClinics: true } });
    return (
      <Shell name={imp.name}>
        <div className="card-pad text-base text-ink-muted">You aren&apos;t assigned to a clinic yet. Ask your RevOS contact to set your clinic.</div>
      </Shell>
    );
  }

  const clinic = clinics.find((c) => c.id === sp.clinic) ?? clinics.find((c) => c.id === assignment?.clinicId) ?? clinics[0];
  const cal = await clinicCalendar(clinic.id, now);
  const day = typeof sp.day === "string" && linkDayAllowed(sp.day, cal.today) ? sp.day : cal.today;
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
      actorId: null,
      actorRole: "IMPLEMENTOR_LINK",
      clinicId: clinic.id,
      action: "ui.flash_link.view",
      targetType: "Implementor",
      targetId: imp.id,
      metadata: {
        valid: true,
        day,
        isToday: day === cal.today,
        assignedHere: assignment?.clinicId === clinic.id,
        assignment: assignment?.source ?? null,
        clinics: clinics.length,
        saved: !!data.report,
        submitted: !!submittedAt,
        locked,
        rows: data.rows.length,
        fromCallCenter: data.rows.filter((r) => r.fromCallCenter).length,
        paidInRevos: data.rows.filter((r) => r.revos).length,
      },
    });
  }

  const base = `/api/public/flash/${encodeURIComponent(token)}`;
  return (
    <Shell name={imp.name}>
      {assignment && assignment.clinicId !== clinic.id && (
        <div className="mb-4 rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          {assignment.clinicName ? `Today you're scheduled at ${assignment.clinicName}.` : "You're not scheduled at a clinic today."} This report is for {clinic.name}.
        </div>
      )}
      <FlashClient
        key={`${clinic.id}|${day}`}
        clinics={clinics.map((c) => ({ id: c.id, name: c.name }))}
        clinicId={clinic.id}
        day={day}
        today={cal.today}
        minDay={addDays(cal.today, -1)}
        implementorName={imp.name}
        signerName={imp.name}
        submittedLabel={submittedLabel}
        locked={locked}
        rows={data.rows}
        suggestions={data.suggestions}
        notes={data.report?.notes === DECRYPT_FAILED ? null : (data.report?.notes ?? "")}
        onDuty={duty.names}
        api={{ report: `${base}/report`, submit: `${base}/report/submit`, events: `${base}/events`, page: `/f/${encodeURIComponent(token)}`, print: false }}
      />
    </Shell>
  );
}
