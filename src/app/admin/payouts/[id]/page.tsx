import Link from "next/link";
import { sheetLineNotes } from "@/lib/payouts/sheet-server";
import { chargebackLineNotes } from "@/lib/payouts/sources";
import { notFound } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { requireAdmin } from "@/lib/session";
import { logPageView } from "@/lib/page-view";
import { formatMoneyCents } from "@/lib/format";
import { csvEsc, csvMoney } from "@/lib/csv";
import { centralDay, dayOf, KIND_LABEL, METHOD_LABEL, sumLines, type LineKind, type PayoutMethod } from "@/lib/payouts/rules";
import { personName } from "@/lib/payouts/ledger";
import { OpenCustomerLink } from "../../transactions/open-customer-link";
import { TrackedCsvButton } from "@/components/tracked-csv-button";
import { RunActions } from "../payouts-client";

export const dynamic = "force-dynamic";

const money = (c: number) => (c === 0 ? "—" : formatMoneyCents(c));
const minus = (c: number) => (c === 0 ? "—" : `−${formatMoneyCents(c)}`);

/** One payout run: the statement, line by line, and what was recorded for it. */
export default async function PayoutRunPage({ params }: { params: Promise<{ id: string }> }) {
  const session = await requireAdmin();
  const { id } = await params;
  if (typeof id !== "string" || !id) notFound();
  const run = await prisma.payoutRun.findUnique({
    where: { id },
    include: {
      clinic: { select: { id: true, name: true } },
      lines: { orderBy: [{ occurredOn: "asc" }, { lineKey: "asc" }] },
      payout: { select: { id: true, paidOn: true, amountCents: true, note: true } },
      invoice: { select: { id: true, number: true, status: true, amountCents: true, paidCents: true } },
    },
  });
  if (!run) notFound();

  const customerIds = [...new Set(run.lines.flatMap((l) => (l.customerId ? [l.customerId] : [])))];
  const implementorIds = [...new Set(run.lines.flatMap((l) => (l.implementorId ? [l.implementorId] : [])))];
  const [customers, implementors] = await Promise.all([
    prisma.customer.findMany({ where: { id: { in: customerIds } }, select: { id: true, firstName: true, lastName: true, email: true, clinicId: true } }),
    prisma.implementor.findMany({ where: { id: { in: implementorIds } }, select: { id: true, name: true } }),
  ]);
  const customerById = new Map(customers.map((c) => [c.id, c]));
  const implementorById = new Map(implementors.map((i) => [i.id, i.name]));
  // Payouts sheet lines: what each is for.
  const sheetNotes = await sheetLineNotes(run.lines.flatMap((l) => (l.kind === "adjustment" ? [l.lineKey] : [])));
  // Chargeback lines: which case, and whether the money went out or came back.
  const chargebackNotes = await chargebackLineNotes(run.lines);
  const totals = sumLines(run.lines);
  const period = `${dayOf(run.periodStart)} – ${dayOf(run.periodEnd)}`;

  await logPageView(session, "ui.admin_payout_run.view", { targetType: "PayoutRun", targetId: run.id, clinicId: run.clinicId }, {
    status: run.status,
    lines: run.lines.length,
    totalCents: run.totalCents,
  });

  const csv = [
    `Payout run,${csvEsc(run.clinic.name)},${csvEsc(period)},${run.status}`,
    "",
    "Date,Patient,Kind,Method,Implementor,Collected,Price (no card fee),Clinic share,RevOS share,Implementor fee,Collected by clinic,Deductions,Net to clinic",
    ...run.lines.map((l) => {
      const c = l.customerId ? customerById.get(l.customerId) : null;
      return [
        centralDay(l.occurredOn),
        csvEsc(c ? personName(c) ?? "" : ""),
        csvEsc(
          l.kind === "adjustment"
            ? `Adjustment: ${sheetNotes.get(l.lineKey) ?? "Sheet"}`
            : l.kind === "chargeback"
            ? chargebackNotes.get(l.lineKey) ?? "Chargeback"
            : KIND_LABEL[l.kind as LineKind] ?? l.kind,
        ),
        METHOD_LABEL[l.method as PayoutMethod] ?? l.method,
        csvEsc(l.implementorId ? implementorById.get(l.implementorId) ?? "" : ""),
        csvMoney(l.grossCents),
        csvMoney(l.baseCents),
        csvMoney(l.clinicShareCents),
        csvMoney(l.revosShareCents),
        csvMoney(l.implementorFeeCents),
        csvMoney(l.collectedByClinicCents),
        csvMoney(l.deductionCents),
        csvMoney(l.netCents),
      ].join(",");
    }),
    ["Total", "", "", "", "", csvMoney(totals.grossCents), csvMoney(totals.baseCents), csvMoney(totals.clinicShareCents), csvMoney(totals.revosShareCents), csvMoney(totals.implementorFeeCents), csvMoney(totals.collectedByClinicCents), csvMoney(totals.deductionCents), csvMoney(totals.netCents)].join(","),
  ].join("\n");

  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div>
          <Link href={`/admin/payouts?clinicId=${run.clinicId}`} className="text-sm text-slate-500 hover:text-slate-700">
            ← Payouts
          </Link>
          <h2 className="text-xl font-semibold text-slate-900 mt-1">
            {run.clinic.name} · {period}
          </h2>
          <p className="text-sm text-slate-500 mt-0.5">
            {run.status === "draft"
              ? "Draft: recomputed from the payments until you settle it."
              : run.status === "paid"
                ? `Paid ${run.payout ? dayOf(run.payout.paidOn) : ""}${run.payout?.note ? ` · ${run.payout.note}` : ""}.`
                : run.status === "invoiced"
                  ? "The clinic owed RevOS for this period: invoiced."
                  : "Closed: nothing owed either way."}
            {run.invoice && (
              <>
                {" "}
                <Link href={`/admin/payouts/invoices/${run.invoice.id}`} className="text-brand-600 hover:underline">
                  Invoice #{run.invoice.number} ({run.invoice.status})
                </Link>
              </>
            )}
          </p>
        </div>
        <TrackedCsvButton csv={csv} filename={`payout-${run.clinic.name.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}-${dayOf(run.periodStart)}.csv`} what="payout_run" />
      </div>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        <div className="card-pad">
          <div className="text-xs text-slate-500">Clinic share</div>
          <div className="mt-1 text-xl font-semibold text-slate-900">{formatMoneyCents(totals.clinicShareCents)}</div>
          <div className="text-xs text-slate-400">of {formatMoneyCents(totals.baseCents)} in sales and renewals</div>
        </div>
        <div className="card-pad">
          <div className="text-xs text-slate-500">Implementor fees</div>
          <div className="mt-1 text-xl font-semibold text-slate-900">{minus(totals.implementorFeeCents)}</div>
          <div className="text-xs text-slate-400">taken from the clinic&apos;s share</div>
        </div>
        <div className="card-pad">
          <div className="text-xs text-slate-500">Collected by clinic · deductions</div>
          <div className="mt-1 text-xl font-semibold text-slate-900">{minus(totals.collectedByClinicCents + totals.deductionCents)}</div>
          <div className="text-xs text-slate-400">paid at clinic {formatMoneyCents(totals.collectedByClinicCents)} · Automations {formatMoneyCents(totals.deductionCents)}</div>
        </div>
        <div className={`card-pad ring-2 ${run.totalCents < 0 ? "ring-red-100" : "ring-brand-900/10"}`}>
          <div className="text-xs text-slate-500">{run.totalCents < 0 ? "Clinic owes RevOS" : "RevOS owes the clinic"}</div>
          <div className={`mt-1 text-2xl font-semibold ${run.totalCents < 0 ? "text-red-600" : "text-slate-900"}`}>{formatMoneyCents(Math.abs(run.totalCents))}</div>
        </div>
      </div>

      <RunActions
        runId={run.id}
        status={run.status}
        totalCents={run.totalCents}
        canReopen={session.user.originalRole === "SUPER_ADMIN"}
        today={centralDay(new Date())}
      />

      <div className="card overflow-hidden">
        <div className="overflow-x-auto">
          <table className="table">
            <thead>
              <tr>
                <th>Date</th>
                <th>Patient</th>
                <th>Kind</th>
                <th>Implementor</th>
                <th className="text-right">Price</th>
                <th className="text-right">Clinic share</th>
                <th className="text-right">Implementor fee</th>
                <th className="text-right">Paid at clinic</th>
                <th className="text-right">Deduction</th>
                <th className="text-right pr-5">Net</th>
              </tr>
            </thead>
            <tbody>
              {run.lines.length === 0 && (
                <tr>
                  <td colSpan={10} className="text-center text-slate-500 py-8">
                    Nothing in this period.
                  </td>
                </tr>
              )}
              {run.lines.map((l) => {
                const c = l.customerId ? customerById.get(l.customerId) : null;
                return (
                  <tr key={l.id}>
                    <td className="text-slate-600 whitespace-nowrap">{centralDay(l.occurredOn)}</td>
                    <td className="text-slate-900">
                      {c ? (
                        session.user.originalRole === "SUPER_ADMIN" ? (
                          <OpenCustomerLink customerId={c.id} clinicId={c.clinicId ?? run.clinicId} customerClinicId={c.clinicId} name={personName(c) ?? "Unnamed"} clinics={[]} />
                        ) : (
                          personName(c) ?? "Unnamed"
                        )
                      ) : (
                        <span className="text-slate-400">—</span>
                      )}
                    </td>
                    <td>
                      <span className={l.kind === "refund" || l.kind === "chargeback" ? "badge-red" : l.kind === "outside" ? "badge-purple" : l.kind === "automations" ? "badge-slate" : l.kind === "renewal" ? "badge-indigo" : "badge-green"}>
                        {KIND_LABEL[l.kind as LineKind] ?? l.kind}
                      </span>
                      {l.kind === "adjustment" && <span className="text-xs text-slate-600"> · {sheetNotes.get(l.lineKey) ?? "Sheet"}</span>}
                      {l.kind === "chargeback" && <span className="text-xs text-slate-600"> · {chargebackNotes.get(l.lineKey) ?? "Chargeback"}</span>}
                      {l.method !== "revos" && l.method !== "automations" && l.method !== "adjustment" && (
                        <span className="text-xs text-slate-500"> · {METHOD_LABEL[l.method as PayoutMethod] ?? l.method}</span>
                      )}
                    </td>
                    <td className="text-slate-600">{l.implementorId ? implementorById.get(l.implementorId) ?? "—" : "—"}</td>
                    <td className="text-right tabular-nums">{money(l.baseCents)}</td>
                    <td className="text-right tabular-nums">{money(l.clinicShareCents)}</td>
                    <td className="text-right tabular-nums text-slate-600">{minus(l.implementorFeeCents)}</td>
                    <td className="text-right tabular-nums text-slate-600">{minus(l.collectedByClinicCents)}</td>
                    <td className="text-right tabular-nums text-slate-600">{minus(l.deductionCents)}</td>
                    <td className={`text-right tabular-nums font-medium pr-5 ${l.netCents < 0 ? "text-red-600" : "text-slate-900"}`}>{formatMoneyCents(l.netCents)}</td>
                  </tr>
                );
              })}
            </tbody>
            {run.lines.length > 0 && (
              <tfoot>
                <tr className="font-semibold">
                  <td colSpan={4} className="text-slate-900">
                    Total
                  </td>
                  <td className="text-right tabular-nums">{money(totals.baseCents)}</td>
                  <td className="text-right tabular-nums">{money(totals.clinicShareCents)}</td>
                  <td className="text-right tabular-nums">{minus(totals.implementorFeeCents)}</td>
                  <td className="text-right tabular-nums">{minus(totals.collectedByClinicCents)}</td>
                  <td className="text-right tabular-nums">{minus(totals.deductionCents)}</td>
                  <td className={`text-right tabular-nums pr-5 ${totals.netCents < 0 ? "text-red-600" : ""}`}>{formatMoneyCents(totals.netCents)}</td>
                </tr>
              </tfoot>
            )}
          </table>
        </div>
      </div>
    </div>
  );
}
