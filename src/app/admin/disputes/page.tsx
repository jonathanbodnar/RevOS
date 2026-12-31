import { requireAdmin } from "@/lib/session";
import { logPageView } from "@/lib/page-view";
import { prisma } from "@/lib/prisma";
import { DISPUTE_FILTERS, disputeRows, type DisputeFilter } from "@/lib/disputes/queries";
import { refundedAndChargedBack } from "@/lib/disputes/labels";
import { DisputesClient } from "./disputes-client";

export const dynamic = "force-dynamic";

/**
 * Admin → Disputes: every card dispute (chargeback) Fortis reports, matched
 * to the patient and payment, open cases first (src/lib/disputes). Super
 * admins and billing. Read-only apart from "Mark handled": answering a case
 * happens in Fortis.
 */
export default async function DisputesPage({ searchParams }: { searchParams: Promise<{ show?: string }> }) {
  const session = await requireAdmin();
  const sp = await searchParams;
  const filter: DisputeFilter = DISPUTE_FILTERS.includes(sp.show as DisputeFilter) ? (sp.show as DisputeFilter) : "all";
  const isSuper = session.user.originalRole === "SUPER_ADMIN";
  const [rows, lastSync, clinics, counts] = await Promise.all([
    disputeRows(filter, { clinical: isSuper }),
    prisma.auditLog.findFirst({ where: { action: "disputes.sync" }, orderBy: { createdAt: "desc" }, select: { createdAt: true, metadata: true } }),
    isSuper ? prisma.clinic.findMany({ select: { id: true, name: true }, orderBy: { name: "asc" } }) : Promise.resolve([]),
    prisma.dispute.groupBy({ by: ["status"], _count: { _all: true } }),
  ]);
  const open = counts.find((c) => c.status === "OPEN")?._count._all ?? 0;
  const total = counts.reduce((n, c) => n + c._count._all, 0);
  const doubleRefund = rows.filter((r) => refundedAndChargedBack(r)).length;
  let syncFailed = false;
  try {
    syncFailed = !!lastSync?.metadata && "failed" in (JSON.parse(lastSync.metadata) as Record<string, unknown>);
  } catch {
    syncFailed = false;
  }
  // Billing sees first name and last initial only (as on flash reports): the full name never reaches their browser.
  const visible = isSuper ? rows : rows.map((r) => (r.customer ? { ...r, customer: { ...r.customer, name: r.customer.shortName } } : r));
  const held = rows.filter((r) => r.plan.held > 0).length;
  const decide = rows.filter((r) => r.billingAction === "historic_in_use").length;
  await logPageView(session, "ui.admin_disputes.view", null, { filter, rows: rows.length, open, total, doubleRefund, held, decide });
  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-xl font-semibold text-slate-900">Disputes</h1>
        <p className="text-sm text-slate-500">
          Card disputes (chargebacks) from Fortis, matched to the patient and payment. Open cases first: answer them in Fortis, then
          mark them handled here. A 2nd case on the same payment is a second chargeback or a pre-arbitration. A new case puts the
          patient&apos;s billing on the disputed card on hold and blocks that card: resume a plan here once they should keep paying.
          Lost chargebacks count like refunds in payouts and reports.
        </p>
        <p className="mt-1 text-xs text-slate-500">
          {total} case{total === 1 ? "" : "s"}, {open} open.{" "}
          {lastSync
            ? `Last checked with Fortis ${lastSync.createdAt.toLocaleString("en-US", { timeZone: "America/Chicago", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })} CT${syncFailed ? " (that check failed; it runs again every 6 hours)" : ""}.`
            : "Not checked with Fortis yet (it runs every 6 hours)."}
        </p>
      </div>
      <DisputesClient rows={visible} filter={filter} canOpenPatient={isSuper} canUnblock={isSuper} clinics={clinics} />
    </div>
  );
}
