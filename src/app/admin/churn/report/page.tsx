import Link from "next/link";
import { requireSuperAdmin } from "@/lib/session";
import { logPageView } from "@/lib/page-view";
import { formatMoneyCents } from "@/lib/format";
import { toCsv, csvMoney } from "@/lib/csv";
import { CHURN_REASONS, CHURN_REASON_LABEL } from "@/lib/churn/vocab";
import { computeChurn, lastMonths, loadChurnInput, monthOf, monthRange, type ChurnRow } from "@/lib/churn/report";
import { TrackedCsvButton } from "./tracked-csv-button";

export const dynamic = "force-dynamic";

const monthLabel = (m: string) =>
  monthRange(m)!.start.toLocaleDateString("en-US", { timeZone: "UTC", month: "long", year: "numeric" });

/**
 * Admin → Cancellations → Churn report: who left each month, by clinic and
 * reason (src/lib/churn/report.ts), plus the last 12 months for all clinics.
 */
export default async function ChurnReportPage({ searchParams }: { searchParams: Promise<{ month?: string }> }) {
  const session = await requireSuperAdmin();
  const { month: raw } = await searchParams;
  const thisMonth = monthOf(new Date());
  const month = raw && monthRange(raw) && raw <= thisMonth ? raw : thisMonth;

  const input = await loadChurnInput();
  const report = computeChurn(input, month);
  const months = lastMonths(month, 12);
  const trend = months.map((m) => ({ month: m, total: computeChurn(input, m).total }));
  const reasons = CHURN_REASONS.filter((r) => report.total.byReason[r] > 0 || trend.some((t) => t.total.byReason[r] > 0));
  const shown = reasons.length ? reasons : CHURN_REASONS.slice(0, 3);

  const csv = toCsv(
    ["Month", "Clinic", ...CHURN_REASONS.map((r) => CHURN_REASON_LABEL[r]), "Patients lost", "On a plan at start", "Churn %", "Monthly revenue lost"],
    [...report.rows, report.total].map((r) => [
      month,
      r.clinicName,
      ...CHURN_REASONS.map((x) => r.byReason[x]),
      r.churned,
      r.activeAtStart,
      r.ratePct ?? "",
      csvMoney(r.lostMonthlyCents),
    ]),
  );

  await logPageView(session, "ui.admin_churn_report.view", null, {
    month,
    clinics: report.rows.length,
    churned: report.total.churned,
  });

  const prev = lastMonths(month, 2)[0];
  const following = monthOf(monthRange(month)!.end);
  const next = following <= thisMonth ? following : null;

  const cells = (r: ChurnRow, bold = false) => (
    <>
      {shown.map((x) => (
        <td key={x} className={`text-right ${bold ? "font-semibold" : ""}`}>
          {r.byReason[x] || <span className="text-slate-300">0</span>}
        </td>
      ))}
      <td className={`text-right ${bold ? "font-semibold" : "font-medium"}`}>{r.churned}</td>
      <td className="text-right text-slate-600">{r.activeAtStart}</td>
      <td className="text-right text-slate-600">{r.ratePct === null ? "—" : `${r.ratePct}%`}</td>
      <td className="text-right text-slate-600">{formatMoneyCents(r.lostMonthlyCents)}</td>
    </>
  );

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-4">
        <div>
          <Link href="/admin/churn" className="text-xs text-slate-500 hover:underline">
            ← Cancellations
          </Link>
          <h2 className="text-xl font-semibold text-slate-900 mt-1">Churn report</h2>
          <p className="text-sm text-slate-500 mt-0.5">
            Patients who left in {monthLabel(month)}, by clinic and reason. A decided cancel request counts under its
            reason; a plan that ended without one counts as &quot;Failed card&quot; when billing ended it after declines.
          </p>
        </div>
        <TrackedCsvButton csv={csv} filename={`churn-${month}.csv`} month={month} />
      </div>

      <div className="flex items-center gap-2 text-sm">
        <Link href={`/admin/churn/report?month=${prev}`} className="btn-ghost px-3 py-1">
          ← {monthLabel(prev)}
        </Link>
        <span className="font-medium text-slate-800">{monthLabel(month)}</span>
        {next && (
          <Link href={`/admin/churn/report?month=${next}`} className="btn-ghost px-3 py-1">
            {monthLabel(next)} →
          </Link>
        )}
      </div>

      <div className="card overflow-x-auto">
        <table className="table">
          <thead>
            <tr>
              <th>Clinic</th>
              {shown.map((r) => (
                <th key={r} className="text-right">
                  {CHURN_REASON_LABEL[r]}
                </th>
              ))}
              <th className="text-right">Patients lost</th>
              <th className="text-right">On a plan at start</th>
              <th className="text-right">Churn</th>
              <th className="text-right">Monthly revenue lost</th>
            </tr>
          </thead>
          <tbody>
            {report.rows.length === 0 && (
              <tr>
                <td colSpan={shown.length + 5} className="text-center text-slate-500 py-6">
                  No plans or cancellations this month.
                </td>
              </tr>
            )}
            {report.rows.map((r) => (
              <tr key={r.clinicId ?? "none"}>
                <td>{r.clinicName}</td>
                {cells(r)}
              </tr>
            ))}
            <tr className="bg-slate-50">
              <td className="font-semibold">{report.total.clinicName}</td>
              {cells(report.total, true)}
            </tr>
          </tbody>
        </table>
      </div>

      <div className="card-pad">
        <h3 className="text-sm font-semibold text-slate-900 mb-3">Last 12 months, all clinics</h3>
        <div className="overflow-x-auto">
          <table className="table">
            <thead>
              <tr>
                <th>Month</th>
                {shown.map((r) => (
                  <th key={r} className="text-right">
                    {CHURN_REASON_LABEL[r]}
                  </th>
                ))}
                <th className="text-right">Patients lost</th>
                <th className="text-right">On a plan at start</th>
                <th className="text-right">Churn</th>
                <th className="text-right">Monthly revenue lost</th>
              </tr>
            </thead>
            <tbody>
              {[...trend].reverse().map((t) => (
                <tr key={t.month}>
                  <td>
                    <Link href={`/admin/churn/report?month=${t.month}`} className="text-brand-600 hover:underline">
                      {monthLabel(t.month)}
                    </Link>
                  </td>
                  {cells(t.total)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
