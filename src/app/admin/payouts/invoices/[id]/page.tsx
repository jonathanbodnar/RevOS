import Link from "next/link";
import { notFound } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { requireAdmin } from "@/lib/session";
import { logPageView } from "@/lib/page-view";
import { formatMoneyCents } from "@/lib/format";
import { centralDay, dayOf, METHOD_LABEL, type PayoutMethod } from "@/lib/payouts/rules";
import { personName } from "@/lib/payouts/ledger";
import { chargebackLineNotes } from "@/lib/payouts/sources";
import { InvoiceActions } from "../../payouts-client";

export const dynamic = "force-dynamic";

/** One invoice to a clinic: what it's for, what's been paid, and recording a payment. */
export default async function InvoicePage({ params }: { params: Promise<{ id: string }> }) {
  const session = await requireAdmin();
  const { id } = await params;
  if (typeof id !== "string" || !id) notFound();
  const inv = await prisma.clinicInvoice.findUnique({
    where: { id },
    include: {
      clinic: { select: { id: true, name: true } },
      payments: { orderBy: { paidOn: "asc" } },
      payoutRun: {
        select: {
          id: true,
          periodStart: true,
          periodEnd: true,
          lines: { where: { netCents: { lt: 0 } }, orderBy: { occurredOn: "asc" } },
        },
      },
    },
  });
  if (!inv) notFound();
  const customerIds = [...new Set(inv.payoutRun?.lines.flatMap((l) => (l.customerId ? [l.customerId] : [])) ?? [])];
  const customers = await prisma.customer.findMany({ where: { id: { in: customerIds } }, select: { id: true, firstName: true, lastName: true, email: true } });
  const nameOf = new Map(customers.map((c) => [c.id, personName(c)]));
  // Chargeback lines: which case, and whether the money went out or came back.
  const chargebackNotes = await chargebackLineNotes(inv.payoutRun?.lines ?? []);
  const remaining = inv.status === "void" ? 0 : Math.max(0, inv.amountCents - inv.paidCents);

  await logPageView(session, "ui.admin_invoice.view", { targetType: "ClinicInvoice", targetId: inv.id, clinicId: inv.clinicId }, {
    status: inv.status,
    fromRun: !!inv.payoutRun,
    payments: inv.payments.length,
  });

  return (
    <div className="space-y-6 max-w-4xl">
      <div>
        <Link href={`/admin/payouts?clinicId=${inv.clinicId}`} className="text-sm text-slate-500 hover:text-slate-700">
          ← Payouts
        </Link>
        <h2 className="text-xl font-semibold text-slate-900 mt-1">
          Invoice #{inv.number} · {inv.clinic.name}
        </h2>
        <p className="text-sm text-slate-500 mt-0.5">
          {inv.kind ?? "Invoice"} · issued {dayOf(inv.issuedOn)}
          {inv.dueOn ? ` · due ${dayOf(inv.dueOn)}` : ""} · <span className="font-medium">{inv.status}</span>
          {inv.payoutRun && (
            <>
              {" · from "}
              <Link href={`/admin/payouts/${inv.payoutRun.id}`} className="text-brand-600 hover:underline">
                the payout run {dayOf(inv.payoutRun.periodStart)} – {dayOf(inv.payoutRun.periodEnd)}
              </Link>
            </>
          )}
        </p>
        {inv.note && <p className="text-sm text-slate-600 mt-1">{inv.note}</p>}
      </div>

      <div className="grid grid-cols-3 gap-4">
        <div className="card-pad">
          <div className="text-xs text-slate-500">Amount</div>
          <div className="mt-1 text-xl font-semibold">{formatMoneyCents(inv.amountCents)}</div>
        </div>
        <div className="card-pad">
          <div className="text-xs text-slate-500">Paid</div>
          <div className="mt-1 text-xl font-semibold">{formatMoneyCents(inv.paidCents)}</div>
        </div>
        <div className="card-pad ring-2 ring-brand-900/10">
          <div className="text-xs text-slate-500">Remaining</div>
          <div className="mt-1 text-xl font-semibold">{formatMoneyCents(remaining)}</div>
        </div>
      </div>

      {inv.status !== "void" && (
        <InvoiceActions
          invoiceId={inv.id}
          remainingCents={remaining}
          canVoid={inv.payments.length === 0 && !inv.payoutRun}
          today={centralDay(new Date())}
        />
      )}

      {inv.payoutRun && inv.payoutRun.lines.length > 0 && (
        <div className="card overflow-hidden">
          <div className="px-5 py-3 border-b border-line">
            <h3 className="text-sm font-semibold text-slate-900">What the clinic owes for</h3>
            <p className="text-xs text-slate-500">Lines from the payout run that took money back from the clinic.</p>
          </div>
          <table className="table">
            <thead>
              <tr>
                <th>Date</th>
                <th>Patient</th>
                <th>What</th>
                <th className="text-right pr-5">Owed</th>
              </tr>
            </thead>
            <tbody>
              {inv.payoutRun.lines.map((l) => (
                <tr key={l.id}>
                  <td className="text-slate-600">{centralDay(l.occurredOn)}</td>
                  <td>{l.customerId ? nameOf.get(l.customerId) ?? "—" : "—"}</td>
                  <td className="text-slate-600">
                    {l.kind === "chargeback" ? chargebackNotes.get(l.lineKey) ?? "Chargeback" : `${METHOD_LABEL[l.method as PayoutMethod] ?? l.method}${l.kind === "refund" ? " refund" : ""}`}
                  </td>
                  <td className="text-right tabular-nums pr-5">{formatMoneyCents(-l.netCents)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="card overflow-hidden">
        <div className="px-5 py-3 border-b border-line">
          <h3 className="text-sm font-semibold text-slate-900">Payments</h3>
        </div>
        <table className="table">
          <thead>
            <tr>
              <th>Paid on</th>
              <th>Note</th>
              <th className="text-right pr-5">Amount</th>
            </tr>
          </thead>
          <tbody>
            {inv.payments.length === 0 && (
              <tr>
                <td colSpan={3} className="text-center text-slate-500 py-6">
                  Nothing paid yet.
                </td>
              </tr>
            )}
            {inv.payments.map((p) => (
              <tr key={p.id}>
                <td>{dayOf(p.paidOn)}</td>
                <td className="text-slate-600">{p.note ?? "—"}</td>
                <td className="text-right tabular-nums pr-5">{formatMoneyCents(p.amountCents)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
