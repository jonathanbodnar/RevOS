import Link from "next/link";
import { prisma } from "@/lib/prisma";
import { requireAdmin } from "@/lib/session";
import { logPageView } from "@/lib/page-view";
import { formatMoneyCents } from "@/lib/format";
import { addDays } from "@/lib/call-center/time";
import { addMonthsToDay, centralDay, dayOf, periodBounds } from "@/lib/payouts/rules";
import { clinicLedger } from "@/lib/payouts/ledger";
import { clinicMoves } from "@/lib/payouts/sources";
import { nextRunStart } from "@/lib/payouts/runs";
import { NewInvoiceForm, NewRunForm } from "./payouts-client";

export const dynamic = "force-dynamic";

const STATUS_BADGE: Record<string, string> = {
  draft: "badge-yellow",
  paid: "badge-green",
  invoiced: "badge-indigo",
  closed: "badge-slate",
  open: "badge-yellow",
  void: "badge-slate",
};

/**
 * Payouts: what RevOS owes each clinic right now, the payout runs that
 * reproduce Lisa's checks, and invoices for what clinics owe RevOS.
 */
const PAGE = 25;
const pageOf = (v: string | undefined) => Math.max(1, Math.min(1000, Number.parseInt(v ?? "1", 10) || 1));

export default async function PayoutsPage({ searchParams }: { searchParams: Promise<{ clinicId?: string; runs?: string; invoices?: string }> }) {
  const session = await requireAdmin();
  const sp = await searchParams;
  const clinicFilter = typeof sp.clinicId === "string" && sp.clinicId ? sp.clinicId : null;
  const runsPage = pageOf(sp.runs);
  const invoicesPage = pageOf(sp.invoices);
  const now = new Date();
  const today = centralDay(now);
  const yesterday = addDays(today, -1);
  // Balances cover the last 12 months, so the page stays quick as history grows.
  const since = addMonthsToDay(today, -12);
  const window = { from: periodBounds(since, since).from, to: null };

  const clinics = await prisma.clinic.findMany({ where: { isActive: true }, orderBy: { name: "asc" }, select: { id: true, name: true, payoutsPaidThrough: true } });
  const shown = clinicFilter ? clinics.filter((c) => c.id === clinicFilter) : clinics;
  const where = clinicFilter ? { clinicId: clinicFilter } : {};
  // Each clinic's ledger, 4 at a time, with patients' moves read once for all of them.
  const ledgers = async () => {
    const moves = await clinicMoves();
    const out: { clinic: (typeof shown)[number]; ledger: Awaited<ReturnType<typeof clinicLedger>> }[] = [];
    for (let i = 0; i < shown.length; i += 4) {
      out.push(...(await Promise.all(shown.slice(i, i + 4).map(async (c) => ({ clinic: c, ledger: await clinicLedger(c.id, window, now, { moves }) })))));
    }
    return out;
  };
  const [balances, runs, runCount, invoices, invoiceCount, lastRuns, openInvoices] = await Promise.all([
    ledgers(),
    prisma.payoutRun.findMany({
      where,
      orderBy: [{ periodEnd: "desc" }, { createdAt: "desc" }],
      skip: (runsPage - 1) * PAGE,
      take: PAGE,
      include: { clinic: { select: { name: true } }, _count: { select: { lines: true } } },
    }),
    prisma.payoutRun.count({ where }),
    prisma.clinicInvoice.findMany({
      where,
      orderBy: [{ issuedOn: "desc" }],
      skip: (invoicesPage - 1) * PAGE,
      take: PAGE,
      include: { clinic: { select: { name: true } } },
    }),
    prisma.clinicInvoice.count({ where }),
    prisma.payoutRun.groupBy({ by: ["clinicId"], _max: { periodEnd: true } }),
    prisma.clinicInvoice.count({ where: { ...where, status: "open" } }),
  ]);
  const lastEnd = new Map(lastRuns.map((r) => [r.clinicId, r._max.periodEnd]));
  // A new run starts the day after the clinic's last one (or after what the
  // workbook paid, or the 1st of last month) and ends yesterday.
  const firstOfLastMonth = `${addDays(`${today.slice(0, 8)}01`, -1).slice(0, 8)}01`;
  const defaults = Object.fromEntries(
    clinics.map((c) => [c.id, { first: nextRunStart(lastEnd.get(c.id) ?? null, c.payoutsPaidThrough, firstOfLastMonth), last: yesterday }]),
  );
  const link = (over: Record<string, string | number | null>) => {
    const q = new URLSearchParams();
    const all = { clinicId: clinicFilter, runs: runsPage > 1 ? runsPage : null, invoices: invoicesPage > 1 ? invoicesPage : null, ...over };
    for (const [k, v] of Object.entries(all)) if (v !== null && v !== 1) q.set(k, String(v));
    const s = q.toString();
    return s ? `/admin/payouts?${s}` : "/admin/payouts";
  };
  await logPageView(session, "ui.admin_payouts.view", clinicFilter ? { targetType: "Clinic", targetId: clinicFilter, clinicId: clinicFilter } : null, {
    clinics: shown.length,
    runs: runCount,
    runsPage,
    invoicesPage,
    drafts: runs.filter((r) => r.status === "draft").length,
    openInvoices,
  });
  const pager = (key: "runs" | "invoices", page: number, total: number) =>
    total > PAGE ? (
      <div className="px-5 py-2 border-t border-line flex items-center justify-between text-xs text-slate-500">
        <span>
          Page {page} of {Math.ceil(total / PAGE)}
        </span>
        <span className="flex gap-3">
          {page > 1 && <Link href={link({ [key]: page - 1 })} className="text-brand-600 hover:underline">Newer</Link>}
          {page * PAGE < total && <Link href={link({ [key]: page + 1 })} className="text-brand-600 hover:underline">Older</Link>}
        </span>
      </div>
    ) : null;

  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div>
          <h2 className="text-xl font-semibold text-slate-900">Payouts</h2>
          <p className="text-sm text-slate-500 mt-0.5 max-w-2xl">
            What RevOS owes each clinic, run by run. A sale&apos;s implementor commission comes out of the clinic&apos;s half
            (a $1,500 sale pays the clinic $750 − $140 = $610), and so does the Automations tier fee. Money a clinic collected
            itself is taken back. Nothing here moves money: mark a run paid after you send the check.
          </p>
        </div>
        <div className="flex gap-2 flex-wrap">
          <Link href="/admin/payroll" className="btn-secondary text-sm">
            Implementor payroll
          </Link>
          <Link href="/admin/payouts/sheet" className="btn-secondary text-sm">
            Sheet
          </Link>
          {session.user.originalRole === "SUPER_ADMIN" && (
            <Link href="/admin/payouts/import" className="btn-secondary text-sm">
              Import a workbook
            </Link>
          )}
          {clinicFilter && (
            <Link href="/admin/payouts" className="btn-ghost text-sm">
              All clinics
            </Link>
          )}
        </div>
      </div>

      <div className="card overflow-hidden">
        <div className="px-5 py-3 border-b border-line">
          <h3 className="text-sm font-semibold text-slate-900">Balances (last 12 months, since {since})</h3>
          <p className="text-xs text-slate-500">Negative: the clinic owes RevOS. The full history is in Reports (All time).</p>
        </div>
        <div className="overflow-x-auto">
          <table className="table">
            <thead>
              <tr>
                <th>Clinic</th>
                <th className="text-right">Clinic share</th>
                <th className="text-right">Implementor fees</th>
                <th className="text-right">Paid at clinic</th>
                <th className="text-right">Automations</th>
                <th className="text-right">Sheet</th>
                <th className="text-right" title="The clinic's share of payments the bank took back (counted like refunds), net of reversals">Chargebacks</th>
                <th className="text-right">Payouts</th>
                <th className="text-right">Invoice payments</th>
                <th className="text-right pr-5">Balance</th>
              </tr>
            </thead>
            <tbody>
              {balances.map(({ clinic, ledger }) => {
                const b = ledger.balance;
                return (
                  <tr key={clinic.id}>
                    <td className="font-medium text-slate-900">
                      <Link href={`/admin/payouts?clinicId=${clinic.id}`} className="hover:underline">
                        {clinic.name}
                      </Link>
                    </td>
                    <td className="text-right tabular-nums">{formatMoneyCents(b.collectedShareCents)}</td>
                    <td className="text-right tabular-nums text-slate-600">{b.implementorFeesCents ? `−${formatMoneyCents(b.implementorFeesCents)}` : "—"}</td>
                    <td className="text-right tabular-nums text-slate-600">{b.outsideOwedCents ? `−${formatMoneyCents(b.outsideOwedCents)}` : "—"}</td>
                    <td className="text-right tabular-nums text-slate-600">{b.automationsCents ? `−${formatMoneyCents(b.automationsCents)}` : "—"}</td>
                    <td className="text-right tabular-nums text-slate-600">{b.adjustmentsCents ? `${b.adjustmentsCents > 0 ? "+" : "−"}${formatMoneyCents(Math.abs(b.adjustmentsCents))}` : "—"}</td>
                    <td className="text-right tabular-nums text-slate-600">{b.chargebacksCents ? `${b.chargebacksCents > 0 ? "+" : "−"}${formatMoneyCents(Math.abs(b.chargebacksCents))}` : "—"}</td>
                    <td className="text-right tabular-nums text-slate-600">{b.payoutsCents ? `−${formatMoneyCents(b.payoutsCents)}` : "—"}</td>
                    <td className="text-right tabular-nums text-slate-600">{b.invoicePaymentsCents ? `+${formatMoneyCents(b.invoicePaymentsCents)}` : "—"}</td>
                    <td className={`text-right tabular-nums font-semibold pr-5 ${b.balanceCents < 0 ? "text-red-600" : "text-slate-900"}`}>{formatMoneyCents(b.balanceCents)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      <div className="card-pad space-y-3">
        <div>
          <h3 className="text-sm font-semibold text-slate-900">New payout run</h3>
          <p className="text-xs text-slate-500">
            Covers whole days (Central) that are over. Every payment is on one run only; a refund after a run was paid shows up on the next one.
          </p>
        </div>
        <NewRunForm clinics={clinicFilter ? shown : clinics} defaults={defaults} />
      </div>

      <div className="card overflow-hidden">
        <div className="px-5 py-3 border-b border-line">
          <h3 className="text-sm font-semibold text-slate-900">Payout runs</h3>
        </div>
        <div className="overflow-x-auto">
          <table className="table">
            <thead>
              <tr>
                <th>Clinic</th>
                <th>Period</th>
                <th>Status</th>
                <th className="text-right">Lines</th>
                <th className="text-right pr-5">Total</th>
              </tr>
            </thead>
            <tbody>
              {runs.length === 0 && (
                <tr>
                  <td colSpan={5} className="text-center text-slate-500 py-6">
                    No payout runs yet.
                  </td>
                </tr>
              )}
              {runs.map((r) => (
                <tr key={r.id}>
                  <td className="text-slate-700">{r.clinic.name}</td>
                  <td>
                    <Link href={`/admin/payouts/${r.id}`} className="text-brand-600 hover:underline">
                      {dayOf(r.periodStart)} – {dayOf(r.periodEnd)}
                    </Link>
                  </td>
                  <td>
                    <span className={STATUS_BADGE[r.status] ?? "badge-slate"}>{r.status}</span>
                  </td>
                  <td className="text-right tabular-nums text-slate-600">{r._count.lines}</td>
                  <td className={`text-right tabular-nums font-medium pr-5 ${r.totalCents < 0 ? "text-red-600" : "text-slate-900"}`}>{formatMoneyCents(r.totalCents)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {pager("runs", runsPage, runCount)}
      </div>

      <div className="card overflow-hidden">
        <div className="px-5 py-3 border-b border-line flex items-center justify-between gap-3 flex-wrap">
          <div>
            <h3 className="text-sm font-semibold text-slate-900">Invoices to clinics</h3>
            <p className="text-xs text-slate-500">
              For money a clinic collected itself. Record each payment when it arrives; there&apos;s no pay link.
            </p>
          </div>
          <NewInvoiceForm clinics={clinicFilter ? shown : clinics} today={today} />
        </div>
        <div className="overflow-x-auto">
          <table className="table">
            <thead>
              <tr>
                <th>Invoice</th>
                <th>Clinic</th>
                <th>Date</th>
                <th>Due</th>
                <th>Status</th>
                <th className="text-right">Amount</th>
                <th className="text-right pr-5">Remaining</th>
              </tr>
            </thead>
            <tbody>
              {invoices.length === 0 && (
                <tr>
                  <td colSpan={7} className="text-center text-slate-500 py-6">
                    No invoices yet.
                  </td>
                </tr>
              )}
              {invoices.map((i) => (
                <tr key={i.id}>
                  <td>
                    <Link href={`/admin/payouts/invoices/${i.id}`} className="text-brand-600 hover:underline">
                      #{i.number}
                    </Link>
                    {i.kind && <span className="text-xs text-slate-400"> · {i.kind}</span>}
                  </td>
                  <td className="text-slate-700">{i.clinic.name}</td>
                  <td className="text-slate-600">{dayOf(i.issuedOn)}</td>
                  <td className="text-slate-600">{i.dueOn ? dayOf(i.dueOn) : "—"}</td>
                  <td>
                    <span className={STATUS_BADGE[i.status] ?? "badge-slate"}>{i.status}</span>
                  </td>
                  <td className="text-right tabular-nums">{formatMoneyCents(i.amountCents)}</td>
                  <td className="text-right tabular-nums font-medium pr-5">{i.status === "void" ? "—" : formatMoneyCents(Math.max(0, i.amountCents - i.paidCents))}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {pager("invoices", invoicesPage, invoiceCount)}
      </div>
    </div>
  );
}
