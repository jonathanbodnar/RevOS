import Link from "next/link";
import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import { accessibleClinics, isCallDirector, requireCallCenterClinicPage } from "@/lib/call-center/access";
import { buildReport } from "@/lib/call-center/desk-server";
import { bookRate, contactRate, formatMonth, pct, talkLabel } from "@/lib/call-center/team";
import { buildTeamReport } from "@/lib/call-center/team-server";
import { formatDateTime, formatDay } from "@/lib/call-center/time";
import { formatPhone } from "@/lib/phone";
import { PaceBadge, PaceBar, paceDetail } from "@/components/call-center/pace";
import { TrackedCopyButton } from "@/components/call-center/tracked-copy-button";

export const dynamic = "force-dynamic";

/** The day's flash numbers (what used to go on the paper form) and the week so far. */
export default async function ReportPage({
  params,
  searchParams,
}: {
  params: Promise<{ clinicId: string }>;
  searchParams: Promise<{ day?: string }>;
}) {
  const { clinicId } = await params;
  const { day } = await searchParams;
  const { session, clinic } = await requireCallCenterClinicPage(clinicId);
  const now = new Date();
  const r = await buildReport(clinic.id, now, typeof day === "string" ? day : null);
  const s = r.stats;
  // The caller's own numbers, this clinic's month, and the team rates the
  // notes compare against: the whole call center, so a caller and the
  // director's Team page say the same thing (only totals leave other clinics).
  const [director, myClinics, team] = await Promise.all([
    isCallDirector(session),
    accessibleClinics(session),
    prisma.clinic
      .findMany({ where: { isActive: true }, select: { id: true, name: true, state: true }, orderBy: { name: "asc" } })
      .then((clinics) => buildTeamReport({ clinics, now, dayParam: r.day })),
  ]);
  const me = team.callers.find((c) => c.userId === session.user.id) ?? null;
  const showMe = !!me && (me.isAgent || me.month.dials > 0);
  const clinicMonth = team.clinics.find((c) => c.id === clinic.id) ?? null;
  const goals = team.callerGoals;
  const clinicCallers = director
    ? team.callers.map((c) => ({ ...c, here: c.dayByClinic[clinic.id] })).filter((c) => c.here && c.here.dials + c.here.talked > 0)
    : [];

  await logAudit({
    actorId: session.user.id,
    actorRole: session.user.originalRole,
    action: "ui.call_center_report.view",
    targetType: "Clinic",
    targetId: clinic.id,
    metadata: { day: r.day, isToday: r.day === r.today, director, ownNumbers: showMe, callers: clinicCallers.length },
  });
  const flash = [
    `Daily flash · ${clinic.name} · ${formatDay(r.day)}`,
    `# of people called: ${s.people}`,
    `# of people talked to: ${s.talked}`,
    `# of consults booked: ${s.booked}${s.confirms ? ` + ${s.confirms} appt confirmations` : ""}`,
    `Total dials: ${s.dials} · Callbacks set: ${s.callbacks}`,
  ].join("\n");

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-3">
        <Link className="btn-secondary !py-1.5" href={`/call-center/${clinic.id}/report?day=${r.prevDay}`}>
          ← {formatDay(r.prevDay)}
        </Link>
        <div className="text-base font-semibold text-ink">{formatDay(r.day)}</div>
        {r.day !== r.today && (
          <Link className="btn-ghost !py-1.5" href={`/call-center/${clinic.id}/report`}>
            Today
          </Link>
        )}
      </div>

      <div className="grid grid-cols-2 md:grid-cols-4 xl:grid-cols-7 gap-3">
        {[
          ["Dials", s.dials],
          ["People called", s.people],
          ["Talked to", s.talked],
          ["Booked", s.booked],
          ["Confirmations", s.confirms],
          ["Callbacks set", s.callbacks],
          ["Talk time", `${r.talkMinutes} min`],
        ].map(([l, v]) => (
          <div key={l as string} className="card-pad !p-4">
            <div className={`text-2xl font-semibold tabular-nums ${l === "Booked" ? "text-emerald-700" : "text-ink"}`}>{v}</div>
            <div className="text-[11px] uppercase tracking-wider text-ink-subtle mt-1">{l}</div>
          </div>
        ))}
      </div>

      {showMe && me && (
        <div className="card-pad space-y-4">
          <div className="section-header !mb-0 flex-wrap gap-2">
            <div className="min-w-0">
              <div className="section-title">Your numbers · {formatDay(r.day)}</div>
              <div className="section-subtitle">
                All your clinics{myClinics.length > 1 ? `; ${me.dayByClinic[clinic.id]?.dials ?? 0} of the dials were for ${clinic.name}` : ""}.
              </div>
            </div>
            {me.notes.length === 0 ? (
              <span className="badge-green">On track</span>
            ) : (
              <div className="flex flex-wrap gap-1 justify-end">
                {me.notes.map((n) => (
                  <span key={n} className="badge-yellow">
                    {n}
                  </span>
                ))}
              </div>
            )}
          </div>
          <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
            {[
              ["Dials", me.day.dials, goals.dials],
              ["Talked to", me.day.talked, null],
              ["Booked", me.day.booked, goals.booked],
              ["Reached", pct(contactRate(me.day)), null],
              ["Talk time", talkLabel(me.day.talkSeconds), null],
            ].map(([l, v, g]) => (
              <div key={l as string} className="rounded-lg bg-surface-base p-3">
                <div className={`text-xl font-semibold tabular-nums ${l === "Booked" ? "text-emerald-700" : "text-ink"}`}>
                  {v}
                  {g ? <span className="text-sm font-normal text-ink-subtle"> / {g}</span> : null}
                </div>
                <div className="text-[11px] uppercase tracking-wider text-ink-subtle mt-1">{l}</div>
              </div>
            ))}
          </div>
          <div className="text-sm text-ink-muted">
            {formatMonth(team.month)} so far: {me.month.booked} booked · {me.monthShowed} showed · {me.month.dials} dials over{" "}
            {me.daysWorked} day{me.daysWorked === 1 ? "" : "s"}
            {me.daysWorked > 0 ? ` (${(me.month.booked / me.daysWorked).toFixed(1)} booked a day${goals.booked ? `, goal ${goals.booked}` : ""})` : ""}.
          </div>
        </div>
      )}

      {clinicMonth && (
        <div className="card-pad space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-sm text-ink">
              <span className="font-semibold">{clinic.name}, {formatMonth(team.month)}:</span> {clinicMonth.booked.actual}
              {clinicMonth.booked.goal !== null ? ` of ${clinicMonth.booked.goal}` : ""} booked · {clinicMonth.showed.actual}
              {clinicMonth.showed.goal !== null ? ` of ${clinicMonth.showed.goal}` : ""} showed
            </div>
            <div className="flex items-center gap-2">
              <span className="text-xs text-ink-muted">{paceDetail(clinicMonth.booked)}</span>
              <PaceBadge pace={clinicMonth.booked} />
            </div>
          </div>
          <PaceBar pace={clinicMonth.booked} />
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        <div className="card-pad">
          <div className="section-header !mb-3">
            <div>
              <div className="section-title">Daily flash</div>
              <div className="section-subtitle">Copy this into Slack instead of the paper form.</div>
            </div>
            <TrackedCopyButton value={flash} action="ui.call_center_report.copy_flash" clinicId={clinic.id} day={r.day} />
          </div>
          <pre className="text-sm whitespace-pre-wrap bg-surface-base rounded-lg p-4 text-ink">{flash}</pre>
        </div>
        <div className="card overflow-hidden">
          <div className="px-6 pt-5 pb-3 section-title">Booked {r.day === r.today ? "today" : "this day"}</div>
          <table className="table">
            <thead>
              <tr>
                <th>Name</th>
                <th>Phone</th>
                <th>Appointment</th>
              </tr>
            </thead>
            <tbody>
              {r.booked.length === 0 && (
                <tr>
                  <td colSpan={3} className="text-ink-muted">
                    No consults booked yet.
                  </td>
                </tr>
              )}
              {r.booked.map((b) => (
                <tr key={b.leadId + b.at}>
                  <td className="font-medium">{b.name}</td>
                  <td className="tabular-nums text-ink-muted">{formatPhone(b.phone)}</td>
                  <td>{formatDateTime(b.apptAt, r.timezone)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {director && (
        <div className="card overflow-x-auto">
          <div className="px-6 pt-5 pb-3 section-title flex items-center justify-between gap-3">
            <span>By caller · {formatDay(r.day)}</span>
            <Link className="text-sm font-normal text-ink-muted hover:underline" href={`/call-center/team?day=${r.day}`}>
              Whole team →
            </Link>
          </div>
          <table className="table">
            <thead>
              <tr>
                <th>Caller</th>
                <th className="!text-right">Dials</th>
                <th className="!text-right">Talked to</th>
                <th className="!text-right">Booked</th>
                <th className="!text-right">Booked per talk</th>
                <th className="!text-right">Talk time</th>
              </tr>
            </thead>
            <tbody>
              {clinicCallers.length === 0 && (
                <tr>
                  <td colSpan={6} className="text-ink-muted">
                    Nobody called for {clinic.name} this day.
                  </td>
                </tr>
              )}
              {clinicCallers.map((c) => (
                <tr key={c.userId}>
                  <td className="font-medium whitespace-nowrap">{c.name}</td>
                  <td className="text-right tabular-nums">{c.here.dials}</td>
                  <td className="text-right tabular-nums">{c.here.talked}</td>
                  <td className="text-right tabular-nums">{c.here.booked}</td>
                  <td className="text-right tabular-nums">{pct(bookRate(c.here))}</td>
                  <td className="text-right tabular-nums whitespace-nowrap">{talkLabel(c.here.talkSeconds)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="card overflow-hidden">
        <div className="px-6 pt-5 pb-3 section-title">This week</div>
        <table className="table">
          <thead>
            <tr>
              <th>Day</th>
              <th className="!text-right">Dials</th>
              <th className="!text-right">People called</th>
              <th className="!text-right">Talked to</th>
              <th className="!text-right">Booked</th>
              <th className="!text-right">Confirmations</th>
            </tr>
          </thead>
          <tbody>
            {r.week.map((w) => (
              <tr key={w.day}>
                <td>{formatDay(w.day)}</td>
                <td className="text-right tabular-nums">{w.dials}</td>
                <td className="text-right tabular-nums">{w.people}</td>
                <td className="text-right tabular-nums">{w.talked}</td>
                <td className="text-right tabular-nums">{w.booked}</td>
                <td className="text-right tabular-nums">{w.confirms}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="px-6 py-4 text-sm text-ink-muted border-t border-line">
          Week so far: {r.weekMarks.booked} booked · {r.weekMarks.confirmed} confirmed · {r.weekMarks.showed} showed ·{" "}
          {r.weekMarks.cancelled} cancelled · {r.weekMarks.noshow} no-shows
        </div>
      </div>
    </div>
  );
}
