import Link from "next/link";
import { prisma } from "@/lib/prisma";
import { requireClinicAdminContext } from "@/lib/session";
import { logPageView } from "@/lib/page-view";
import { formatMoneyCents } from "@/lib/format";
import { centralDay, dayOf, KIND_LABEL, METHOD_LABEL } from "@/lib/payouts/rules";
import { clinicLedger } from "@/lib/payouts/ledger";
import { EARNINGS_PRESETS as PRESETS, earningsJson, earningsRange, isEarningsPreset } from "@/lib/clinic-api/shape";
import { TrackedDownloadLink } from "@/components/tracked-download-link";

export const dynamic = "force-dynamic";

/** The page lists at most this many lines (the newest); the CSV has them all. */
const MAX_LINES = 500;

const money = (c: number) => (c === 0 ? "—" : formatMoneyCents(c));
// Taken from the clinic (a commission given back shows as +).
const minus = (c: number) => (c === 0 ? "—" : c > 0 ? `−${formatMoneyCents(c)}` : `+${formatMoneyCents(-c)}`);

/**
 * Live earnings for the clinic (clinic admins; never providers): what was
 * collected, the split, implementor fees, the Automations tier, payouts,
 * invoices and the balance, each line traced to the payment it came from.
 */
export default async function ClinicEarningsPage({ searchParams }: { searchParams: Promise<{ p?: string }> }) {
  const { session, clinicId } = await requireClinicAdminContext();
  const sp = await searchParams;
  const preset = isEarningsPreset(sp.p) ? sp.p : "mtd";
  const range = earningsRange(preset);
  const window = range.window;

  const [ledger, invoices] = await Promise.all([
    clinicLedger(clinicId, window),
    prisma.clinicInvoice.findMany({ where: { clinicId, status: { not: "void" } }, orderBy: { issuedOn: "desc" }, take: 20 }),
  ]);
  const e = earningsJson(range, ledger.lines, ledger.balance);
  const shownLines = ledger.lines.length > MAX_LINES ? ledger.lines.slice(-MAX_LINES).reverse() : [...ledger.lines].reverse();
  await logPageView(session, "ui.clinic_earnings.view", { targetType: "Clinic", targetId: clinicId, clinicId }, { preset, lines: ledger.lines.length, capped: ledger.lines.length > MAX_LINES });

  const cards = [
    { label: "Collected through RevOS", value: formatMoneyCents(e.collectedByRevosCents), sub: "card payments, after refunds" },
    { label: "Your share", value: formatMoneyCents(e.clinicShareCents), sub: `RevOS share ${formatMoneyCents(e.revosShareCents)}` },
    { label: "Implementor fees", value: minus(e.implementorFeesCents), sub: "taken from your share, per sale" },
    { label: "Paid at the clinic", value: formatMoneyCents(e.collectedByClinicCents), sub: `RevOS's share of it: ${formatMoneyCents(e.owedToRevosForClinicCollectedCents)}` },
    { label: "Automations tier", value: minus(e.automationsCents), sub: "monthly fee, taken from your share" },
    ...(e.adjustmentsCents ? [{ label: "Adjustments", value: e.adjustmentsCents < 0 ? minus(-e.adjustmentsCents) : formatMoneyCents(e.adjustmentsCents), sub: "credits and charges RevOS added to your payouts" }] : []),
    ...(e.chargebacksCents ? [{ label: "Chargebacks", value: e.chargebacksCents < 0 ? minus(-e.chargebacksCents) : formatMoneyCents(e.chargebacksCents), sub: "your share of payments the bank took back (after reversals)" }] : []),
    { label: "Payouts received", value: formatMoneyCents(e.payoutsCents), sub: e.invoicePaymentsCents ? `you paid RevOS ${formatMoneyCents(e.invoicePaymentsCents)} on invoices` : "" },
  ];

  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div>
          <h2 className="text-xl font-semibold text-slate-900">Earnings</h2>
          <p className="text-sm text-slate-500 mt-0.5 max-w-2xl">
            Your share of every payment, live. Each sale&apos;s implementor fee comes out of your half (a $1,500 sale is $750,
            less $140: $610), and so does the Automations tier fee while it&apos;s on. Money you collected yourself is RevOS&apos;s
            share to pay back.
          </p>
        </div>
        <TrackedDownloadLink href={`/api/clinic/earnings/csv?p=${preset}`} what="clinic_earnings" />
      </div>

      <div className="flex gap-2 flex-wrap">
        {PRESETS.map((p) => (
          <Link key={p.key} href={`/clinic/earnings?p=${p.key}`} className={p.key === preset ? "btn-primary text-sm" : "btn-secondary text-sm"}>
            {p.label}
          </Link>
        ))}
      </div>

      <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
        {cards.map((c) => (
          <div key={c.label} className="card-pad">
            <div className="text-xs text-slate-500">{c.label}</div>
            <div className="mt-1 text-xl font-semibold text-slate-900">{c.value}</div>
            {c.sub && <div className="text-xs text-slate-400 mt-0.5">{c.sub}</div>}
          </div>
        ))}
      </div>
      <div className={`card-pad ring-2 ${e.balanceCents < 0 ? "ring-red-100" : "ring-brand-900/10"}`}>
        <div className="text-xs text-slate-500">{e.balanceCents < 0 ? "You owe RevOS (this period)" : "RevOS owes you (this period)"}</div>
        <div className={`mt-1 text-2xl font-semibold ${e.balanceCents < 0 ? "text-red-600" : "text-slate-900"}`}>{formatMoneyCents(Math.abs(e.balanceCents))}</div>
        <div className="text-xs text-slate-400 mt-0.5">Your share − implementor fees − RevOS&apos;s share of what you collected − Automations − payouts + invoice payments.</div>
      </div>

      <div className="card overflow-hidden">
        <div className="px-5 py-3 border-b border-line">
          <h3 className="text-sm font-semibold text-slate-900">Every line · {ledger.lines.length}</h3>
          <p className="text-xs text-slate-500">
            Newest first. A period RevOS already paid out shows exactly what that payout paid; a payment that came in
            late counts on the payout that paid it, and a refund in the month it was made.
            {ledger.lines.length > MAX_LINES ? ` Showing the latest ${MAX_LINES}; the CSV has them all.` : ""}
          </p>
        </div>
        <div className="overflow-x-auto">
          <table className="table">
            <thead>
              <tr>
                <th>Date</th>
                <th>Patient</th>
                <th>Kind</th>
                <th className="text-right">Price</th>
                <th className="text-right">Your share</th>
                <th className="text-right">Implementor fee</th>
                <th className="text-right">Paid at clinic</th>
                <th className="text-right">Deduction</th>
                <th className="text-right pr-5">Net</th>
              </tr>
            </thead>
            <tbody>
              {ledger.lines.length === 0 && (
                <tr>
                  <td colSpan={9} className="text-center text-slate-500 py-8">
                    Nothing in this period.
                  </td>
                </tr>
              )}
              {shownLines.map((l) => (
                <tr key={l.lineKey}>
                  <td className="text-slate-600 whitespace-nowrap">
                    {centralDay(l.bookedOn)}
                    {centralDay(l.bookedOn) !== centralDay(l.occurredOn) && (
                      <div className="text-xs text-slate-400" title="Paid on this day; it counts on the later payout run that paid it">
                        paid {centralDay(l.occurredOn)}
                      </div>
                    )}
                  </td>
                  <td>
                    {l.customerId ? (
                      <Link href={`/clinic/customers/${l.customerId}`} className="text-brand-600 hover:underline">
                        {l.customerName ?? "Unnamed"}
                      </Link>
                    ) : (
                      <span className="text-slate-400">—</span>
                    )}
                  </td>
                  <td className="text-slate-700">
                    {KIND_LABEL[l.kind]}
                    {l.method !== "revos" && l.method !== "automations" && <span className="text-xs text-slate-500"> · {METHOD_LABEL[l.method]}</span>}
                  </td>
                  <td className="text-right tabular-nums">{money(l.baseCents)}</td>
                  <td className="text-right tabular-nums">{money(l.clinicShareCents)}</td>
                  <td className="text-right tabular-nums text-slate-600">{minus(l.implementorFeeCents)}</td>
                  <td className="text-right tabular-nums text-slate-600">{minus(l.collectedByClinicCents)}</td>
                  <td className="text-right tabular-nums text-slate-600">{minus(l.deductionCents)}</td>
                  <td className={`text-right tabular-nums font-medium pr-5 ${l.netCents < 0 ? "text-red-600" : "text-slate-900"}`}>{formatMoneyCents(l.netCents)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="card overflow-hidden">
          <div className="px-5 py-3 border-b border-line">
            <h3 className="text-sm font-semibold text-slate-900">Payouts in this period</h3>
          </div>
          <table className="table">
            <tbody>
              {ledger.payouts.length === 0 && (
                <tr>
                  <td className="text-center text-slate-500 py-6">None.</td>
                </tr>
              )}
              {ledger.payouts.map((p) => (
                <tr key={p.id}>
                  <td>{dayOf(p.paidOn)}</td>
                  <td className="text-right tabular-nums pr-5">{formatMoneyCents(p.amountCents)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="card overflow-hidden">
          <div className="px-5 py-3 border-b border-line">
            <h3 className="text-sm font-semibold text-slate-900">Invoices from RevOS</h3>
          </div>
          <table className="table">
            <tbody>
              {invoices.length === 0 && (
                <tr>
                  <td className="text-center text-slate-500 py-6">None.</td>
                </tr>
              )}
              {invoices.map((i) => (
                <tr key={i.id}>
                  <td>
                    #{i.number} <span className="text-xs text-slate-400">{dayOf(i.issuedOn)}</span>
                  </td>
                  <td>
                    <span className={i.status === "paid" ? "badge-green" : "badge-yellow"}>{i.status}</span>
                  </td>
                  <td className="text-right tabular-nums pr-5">
                    {formatMoneyCents(i.amountCents)}
                    {i.status === "open" && <div className="text-xs text-slate-500">{formatMoneyCents(Math.max(0, i.amountCents - i.paidCents))} left</div>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
