import Link from "next/link";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import { decryptField } from "@/lib/encryption";
import { formatMoneyCents } from "@/lib/format";
import { dayInTz, formatDay } from "@/lib/call-center/time";
import { loadRules } from "@/lib/call-center/access";
import { requireFlashReportsPage } from "@/lib/flash/access";
import { filledByName } from "@/lib/flash/admin";
import { timeOfDayLabel } from "@/lib/flash/server";
import {
  CLOSE_TONE_CLASS,
  FLASH_METHOD_LABEL,
  FLASH_METHODS,
  FLASH_STATUS_LABEL,
  RMR_CENTS,
  closeTone,
  consultName,
  flashTotals,
  formatRatio,
  isFlashStatus,
  methodLabel,
  rmrStartDay,
  timeLabel,
} from "@/lib/flash/report";

export const dynamic = "force-dynamic";

/** One flash report, read-only. */
export default async function FlashReportPage({ params }: { params: Promise<{ id: string }> }) {
  const session = await requireFlashReportsPage();
  const { id } = await params;
  if (typeof id !== "string" || !id) notFound();
  const report = await prisma.flashReport.findUnique({
    where: { id },
    include: {
      clinic: { select: { id: true, name: true } },
      implementor: { select: { name: true } },
      user: { select: { name: true, email: true } },
      consults: { orderBy: { position: "asc" } },
    },
  });
  if (!report) notFound();
  const tz = (await loadRules(report.clinicId)).timezone;
  const totals = flashTotals(report.consults);
  const notes = decryptField(report.notes);
  const filledBy = filledByName(report);

  const h = await headers();
  if (!h.get("next-router-prefetch") && h.get("purpose") !== "prefetch") {
    await logAudit({
      actorId: session.user.id,
      actorRole: session.user.originalRole,
      clinicId: report.clinicId,
      action: "ui.admin_flash_reports.view",
      targetType: "FlashReport",
      targetId: report.id,
      metadata: { view: "report", day: report.day, consults: report.consults.length, submitted: !!report.submittedAt },
    });
  }

  return (
    <div className="space-y-6">
      <Link href="/admin/flash-reports" className="btn-link">← All flash reports</Link>

      <div className="card-pad grid gap-4 sm:grid-cols-4">
        <Field label="Clinic" value={report.clinic.name} />
        <Field label="Day" value={formatDay(report.day)} />
        <Field label="Implementor" value={report.implementor?.name ?? filledBy} />
        <Field
          label="Submitted"
          value={
            report.submittedAt
              ? `${formatDay(dayInTz(report.submittedAt, tz))} at ${timeOfDayLabel(report.submittedAt, tz)} by ${filledBy}`
              : `Draft (filled in by ${filledBy})`
          }
        />
      </div>

      <section className="card overflow-hidden">
        <div className="overflow-x-auto">
          <table className="table">
            <thead>
              <tr>
                <th>#</th>
                <th>Name</th>
                <th>Time</th>
                <th>Status</th>
                <th className="text-right">Down payment</th>
                <th>Date</th>
                <th>Method</th>
                <th>Signed RPA</th>
                <th>RMR start</th>
                <th>Source</th>
              </tr>
            </thead>
            <tbody>
              {report.consults.length === 0 && (
                <tr>
                  <td colSpan={10} className="text-ink-muted">No consults on this report.</td>
                </tr>
              )}
              {report.consults.map((c, i) => {
                const sold = c.status === "sold";
                const dpDay = c.downPaymentDay ?? report.day;
                return (
                  <tr key={c.id}>
                    <td className="tabular-nums text-ink-muted">{i + 1}</td>
                    <td className="font-medium">{consultName(c)}</td>
                    <td className="whitespace-nowrap">{timeLabel(c.time) || "—"}</td>
                    <td>{isFlashStatus(c.status) ? FLASH_STATUS_LABEL[c.status] : <span className="text-ink-subtle">No result</span>}</td>
                    <td className="text-right tabular-nums">{sold && c.downPaymentCents !== null ? formatMoneyCents(c.downPaymentCents) : "—"}</td>
                    <td className="whitespace-nowrap">{sold ? formatDay(dpDay) : "—"}</td>
                    <td>{sold ? methodLabel(c.method, c.methodOther) || "—" : "—"}</td>
                    <td>{sold ? (c.rpaFiled ? <span className="badge-green">Filed</span> : <span className="badge-yellow">Not yet</span>) : "—"}</td>
                    <td className="whitespace-nowrap">{sold ? `${formatDay(rmrStartDay(dpDay))} · ${formatMoneyCents(RMR_CENTS)}/mo` : "—"}</td>
                    <td className="text-xs text-ink-muted">
                      {c.leadId ? "Call center booking" : "Added"}
                      {c.customerId ? " · RevOS patient" : ""}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      <section className="card-pad space-y-3">
        <h3 className="section-title">Totals</h3>
        <div className="flex flex-wrap gap-x-6 gap-y-2 text-sm">
          <span>Consults <b className="tabular-nums">{totals.consults}</b></span>
          <span>Sold <b className="tabular-nums">{totals.sold}</b></span>
          <span>Not sold <b className="tabular-nums">{totals.notSold}</b></span>
          <span>NQ <b className="tabular-nums">{totals.nq}</b></span>
          <span>Push <b className="tabular-nums">{totals.push}</b></span>
          <span className={`rounded-full border px-2 font-medium ${CLOSE_TONE_CLASS[closeTone(totals.closeRatio)]}`}>
            Close ratio {formatRatio(totals.closeRatio)}
          </span>
        </div>
        {totals.sold > 0 && (
          <p className="text-sm text-ink">
            Down payments {formatMoneyCents(totals.downPaymentCents)}
            <span className="text-ink-muted">
              {" "}
              (
              {FLASH_METHODS.filter((m) => totals.byMethod[m] > 0)
                .map((m) => `${FLASH_METHOD_LABEL[m]} ${formatMoneyCents(totals.byMethod[m])}`)
                .join(" · ") || "no amounts"}
              )
            </span>
          </p>
        )}
        <p className="text-xs text-ink-subtle">RMR is always $250 a month, on a card in RevOS, starting 30 days after the down payment.</p>
      </section>

      <section className="card-pad space-y-2">
        <h3 className="section-title">Notes</h3>
        <p className="whitespace-pre-wrap text-sm text-ink">{notes?.trim() ? notes : <span className="text-ink-subtle">No notes.</span>}</p>
      </section>
    </div>
  );
}

function Field({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div className="label">{label}</div>
      <div className="text-sm font-medium text-ink">{value}</div>
    </div>
  );
}
