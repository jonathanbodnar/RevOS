import Link from "next/link";
import { headers } from "next/headers";
import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import { formatMoneyCents } from "@/lib/format";
import { formatDay } from "@/lib/call-center/time";
import { formatMonth } from "@/lib/call-center/team";
import { requireFlashReportsPage } from "@/lib/flash/access";
import { buildFlashAdminView, filtersQuery, loadFlashReports, parseFlashFilters } from "@/lib/flash/admin";
import {
  CLOSE_TONE_CLASS,
  FLASH_METHOD_LABEL,
  FLASH_METHODS,
  closeTone,
  formatRatio,
  methodLabel,
  type FlashTotals,
  type SummaryRow,
} from "@/lib/flash/report";

export const dynamic = "force-dynamic";

/**
 * Implementors' daily flash reports, for super admins and billing: the
 * reports in a date range, monthly summaries, and the down payments clinics
 * collected outside RevOS.
 */
export default async function FlashReportsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const session = await requireFlashReportsPage();
  const f = parseFlashFilters(await searchParams, new Date());
  const [reports, clinics, implementors] = await Promise.all([
    loadFlashReports(f),
    prisma.clinic.findMany({ orderBy: { name: "asc" }, select: { id: true, name: true } }),
    prisma.implementor.findMany({ orderBy: [{ isActive: "desc" }, { name: "asc" }], select: { id: true, name: true } }),
  ]);
  const v = buildFlashAdminView(reports);
  const query = filtersQuery(f);

  const h = await headers();
  if (!h.get("next-router-prefetch") && h.get("purpose") !== "prefetch") {
    await logAudit({
      actorId: session.user.id,
      actorRole: session.user.originalRole,
      action: "ui.admin_flash_reports.view",
      targetType: "FlashReport",
      metadata: {
        view: "list",
        from: f.from,
        to: f.to,
        clinicId: f.clinicId,
        implementorId: f.implementorId,
        reports: v.submitted,
        drafts: v.drafts,
        outsidePayments: v.outside.length,
      },
    });
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold text-ink">Flash reports</h2>
          <p className="mt-0.5 text-sm text-ink-muted">
            The implementors&apos; daily flash reports (they fill them in at /flash). Drafts are listed but not counted until they&apos;re submitted.
          </p>
        </div>
        {session.user.originalRole === "SUPER_ADMIN" && (
          <Link href="/flash" className="btn-secondary">
            Fill in a report
          </Link>
        )}
      </div>

      <form method="get" className="card-pad flex flex-wrap items-end gap-3">
        <div>
          <label className="label" htmlFor="ff-from">From</label>
          <input id="ff-from" type="date" name="from" defaultValue={f.from} className="input" />
        </div>
        <div>
          <label className="label" htmlFor="ff-to">To</label>
          <input id="ff-to" type="date" name="to" defaultValue={f.to} className="input" />
        </div>
        <div>
          <label className="label" htmlFor="ff-clinic">Clinic</label>
          <select id="ff-clinic" name="clinicId" defaultValue={f.clinicId ?? ""} className="input">
            <option value="">All clinics</option>
            {clinics.map((c) => (
              <option key={c.id} value={c.id}>{c.name}</option>
            ))}
          </select>
        </div>
        <div>
          <label className="label" htmlFor="ff-imp">Implementor</label>
          <select id="ff-imp" name="implementorId" defaultValue={f.implementorId ?? ""} className="input">
            <option value="">All implementors</option>
            {implementors.map((i) => (
              <option key={i.id} value={i.id}>{i.name}</option>
            ))}
          </select>
        </div>
        <button type="submit" className="btn-primary">Show</button>
        <a href={`/api/admin/flash-reports/export?${query}`} className="btn-secondary">Export CSV</a>
      </form>

      <div className="grid grid-cols-2 gap-4 md:grid-cols-5">
        <Stat label="Reports" value={String(v.submitted)} sub={v.drafts ? `${v.drafts} draft${v.drafts === 1 ? "" : "s"} not counted` : undefined} />
        <Stat label="Consults" value={String(v.totals.consults)} />
        <Stat label="Sold" value={String(v.totals.sold)} />
        <div className={`rounded-2xl border p-5 ${CLOSE_TONE_CLASS[closeTone(v.totals.closeRatio)]}`}>
          <div className="text-2xl font-semibold tabular-nums">{formatRatio(v.totals.closeRatio)}</div>
          <div className="mt-1 text-[11px] font-medium uppercase tracking-wider">Close ratio (goal 75%+)</div>
        </div>
        <Stat label="Down payments" value={formatMoneyCents(v.totals.downPaymentCents)} />
      </div>

      <section className="card overflow-hidden">
        <div className="px-5 pt-5">
          <h3 className="section-title">Reports</h3>
          <p className="section-subtitle">{formatDay(f.from)} to {formatDay(f.to)}</p>
        </div>
        <div className="mt-3 overflow-x-auto">
          <table className="table">
            <thead>
              <tr>
                <th>Day</th>
                <th>Clinic</th>
                <th>Implementor</th>
                <th className="text-right">Consults</th>
                <th className="text-right">Sold</th>
                <th className="text-right">Not sold</th>
                <th className="text-right">NQ</th>
                <th className="text-right">Push</th>
                <th className="text-right">Close</th>
                <th className="text-right">Down payments</th>
                <th>Submitted</th>
              </tr>
            </thead>
            <tbody>
              {v.reports.length === 0 && (
                <tr>
                  <td colSpan={11} className="text-ink-muted">No flash reports in this range.</td>
                </tr>
              )}
              {v.reports.map(({ report, totals, implementorName }) => (
                <tr key={report.id}>
                  <td className="whitespace-nowrap">
                    <Link href={`/admin/flash-reports/${report.id}`} className="font-medium text-ink hover:underline">
                      {formatDay(report.day)}
                    </Link>
                  </td>
                  <td>{report.clinic.name}</td>
                  <td>{implementorName}</td>
                  <td className="text-right tabular-nums">{totals.consults}</td>
                  <td className="text-right tabular-nums">{totals.sold}</td>
                  <td className="text-right tabular-nums">{totals.notSold}</td>
                  <td className="text-right tabular-nums">{totals.nq}</td>
                  <td className="text-right tabular-nums">{totals.push}</td>
                  <td className="text-right"><Ratio totals={totals} /></td>
                  <td className="text-right tabular-nums">{formatMoneyCents(totals.downPaymentCents)}</td>
                  <td className="whitespace-nowrap">
                    {report.submittedAt ? (
                      <span className="badge-green">Submitted</span>
                    ) : (
                      <span className="badge-slate">Draft</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <Summary title="By implementor, per month" rows={v.byImplementor} />
      <Summary title="By clinic, per month" rows={v.byClinic} />

      <section className="card overflow-hidden">
        <div className="px-5 pt-5">
          <h3 className="section-title">Outside payments</h3>
          <p className="section-subtitle">
            Sold consults whose down payment wasn&apos;t taken in RevOS: the clinic collected it, and RevOS bills the clinic for its share.
          </p>
        </div>
        <div className="mt-3 overflow-x-auto">
          <table className="table">
            <thead>
              <tr>
                <th>Down payment date</th>
                <th>Clinic</th>
                <th>Implementor</th>
                <th>Method</th>
                <th className="text-right">Amount</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {v.outside.length === 0 && (
                <tr>
                  <td colSpan={6} className="text-ink-muted">None in this range.</td>
                </tr>
              )}
              {v.outside.map((o, i) => (
                <tr key={`${o.reportId}-${i}`}>
                  <td className="whitespace-nowrap">{formatDay(o.day)}</td>
                  <td>{o.clinicName}</td>
                  <td>{o.implementorName}</td>
                  <td>{methodLabel(o.method, o.methodOther)}</td>
                  <td className="text-right tabular-nums">{formatMoneyCents(o.amountCents)}</td>
                  <td className="text-right">
                    <Link href={`/admin/flash-reports/${o.reportId}`} className="text-xs text-ink-muted hover:underline">Report</Link>
                  </td>
                </tr>
              ))}
              {v.outside.length > 0 && (
                <tr>
                  <td colSpan={4} className="font-medium">Total</td>
                  <td className="text-right font-medium tabular-nums">
                    {formatMoneyCents(v.outside.reduce((s, o) => s + o.amountCents, 0))}
                  </td>
                  <td />
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}

function Stat({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="card p-5">
      <div className="text-2xl font-semibold tabular-nums text-ink">{value}</div>
      <div className="mt-1 text-[11px] font-medium uppercase tracking-wider text-ink-subtle">{label}</div>
      {sub && <div className="mt-1 text-xs text-ink-subtle">{sub}</div>}
    </div>
  );
}

function Ratio({ totals }: { totals: FlashTotals }) {
  return (
    <span className={`inline-flex rounded-full border px-2 py-0.5 text-xs font-medium tabular-nums ${CLOSE_TONE_CLASS[closeTone(totals.closeRatio)]}`}>
      {formatRatio(totals.closeRatio)}
    </span>
  );
}

function Summary({ title, rows }: { title: string; rows: SummaryRow[] }) {
  return (
    <section className="card overflow-hidden">
      <div className="px-5 pt-5">
        <h3 className="section-title">{title}</h3>
        <p className="section-subtitle">Submitted reports only. Down payments are split by how they were paid.</p>
      </div>
      <div className="mt-3 overflow-x-auto">
        <table className="table">
          <thead>
            <tr>
              <th>Month</th>
              <th>Name</th>
              <th className="text-right">Reports</th>
              <th className="text-right">Consults</th>
              <th className="text-right">Sold</th>
              <th className="text-right">Close</th>
              {FLASH_METHODS.map((m) => (
                <th key={m} className="text-right whitespace-nowrap">{FLASH_METHOD_LABEL[m]}</th>
              ))}
              <th className="text-right">Total</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && (
              <tr>
                <td colSpan={7 + FLASH_METHODS.length} className="text-ink-muted">Nothing submitted in this range.</td>
              </tr>
            )}
            {rows.map((r) => (
              <tr key={`${r.month}-${r.key}`}>
                <td className="whitespace-nowrap">{formatMonth(r.month)}</td>
                <td>{r.name}</td>
                <td className="text-right tabular-nums">{r.reports}</td>
                <td className="text-right tabular-nums">{r.totals.consults}</td>
                <td className="text-right tabular-nums">{r.totals.sold}</td>
                <td className="text-right"><Ratio totals={r.totals} /></td>
                {FLASH_METHODS.map((m) => (
                  <td key={m} className="text-right tabular-nums">
                    {r.totals.byMethod[m] ? formatMoneyCents(r.totals.byMethod[m]) : "—"}
                  </td>
                ))}
                <td className="text-right font-medium tabular-nums">{formatMoneyCents(r.totals.downPaymentCents)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
