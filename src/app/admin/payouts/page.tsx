import Link from "next/link";
import { prisma } from "@/lib/prisma";
import { requireAdmin } from "@/lib/session";
import { logPageView } from "@/lib/page-view";
import { formatMoneyCents } from "@/lib/format";
import { addDays } from "@/lib/call-center/time";
import { centralDay, dayOf } from "@/lib/payouts/rules";
import { clinicLedger } from "@/lib/payouts/ledger";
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
export default async function PayoutsPage({ searchParams }: { searchParams: Promise<{ clinicId?: string }> }) {
  const session = await requireAdmin();
  const sp = await searchParams;
  const clinicFilter = typeof sp.clinicId === "string" && sp.clinicId ? sp.clinicId : null;
  const now = new Date();
  const today = centralDay(now);
  const yesterday = addDays(today, -1);

  const clinics = await prisma.clinic.findMany({ where: { isActive: true }, orderBy: { name: "asc" }, select: { id: true, name: true } });
  const shown = clinicFilter ? clinics.filter((c) => c.id === clinicFilter) : clinics;
  const [balances, runs, invoices, lastRuns] = await Promise.all([
    Promise.all(shown.map(async (c) => ({ clinic: c, ledger: await clinicLedger(c.id, { from: null, to: null }, now) }))),
    prisma.payoutRun.findMany({
      where: clinicFilter ? { clinicId: clinicFilter } : {},
      orderBy: [{ periodEnd: "desc" }, { createdAt: "desc" }],
      take: 50,
      include: { clinic: { select: { name: true } }, _count: { select: { lines: true } } },
    }),
    prisma.clinicInvoice.findMany({
      where: clinicFilter ? { clinicId: clinicFilter } : {},
      orderBy: [{ issuedOn: "desc" }],
      take: 50,
      include: { clinic: { select: { name: true } } },
    }),
    prisma.payoutRun.groupBy({ by: ["clinicId"], _max: { periodEnd: true } }),
  ]);
  const lastEnd = new Map(lastRuns.map((r) => [r.clinicId, r._max.periodEnd]));
  // A new run starts the day after the clinic's last one (or the 1st of last month) and ends yesterday.
  const firstOfLastMonth = `${addDays(`${today.slice(0, 8)}01`, -1).slice(0, 8)}01`;
  const defaults = Object.fromEntries(
    clinics.map((c) => {
      const end = lastEnd.get(c.id);
      return [c.id, { first: end ? addDays(dayOf(end), 1) : firstOfLastMonth, last: yesterday }];
    }),
  );
  const openInvoices = invoices.filter((i) => i.status === "open");

  await logPageView(session, "ui.admin_payouts.view", clinicFilter ? { targetType: "Clinic", targetId: clinicFilter, clinicId: clinicFilter } : null, {
    clinics: shown.length,
    runs: runs.length,
    drafts: runs.filter((r) => r.status === "draft").length,
    openInvoices: openInvoices.length,
  });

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
          <h3 className="text-sm font-semibold text-slate-900">Balances (all time)</h3>
          <p className="text-xs text-slate-500">Negative: the clinic owes RevOS.</p>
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
      </div>
    </div>
  );
}
