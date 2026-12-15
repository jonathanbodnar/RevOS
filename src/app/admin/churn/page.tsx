import Link from "next/link";
import type { Prisma } from "@prisma/client";
import { requireSuperAdmin } from "@/lib/session";
import { logPageView } from "@/lib/page-view";
import { prisma } from "@/lib/prisma";
import { decryptField } from "@/lib/encryption";
import { formatMoneyCents } from "@/lib/format";
import {
  REQUEST_STATUS_LABEL,
  UNDECIDED,
  channelLabel,
  isRequestStatus,
  reasonLabel,
  refundLabel,
  shortDay,
  storedDay,
} from "@/lib/churn/vocab";
import { CancelQueue, type QueueRow } from "./queue-client";

export const dynamic = "force-dynamic";

/**
 * Admin → Cancellations: every cancel request, run by Premiere Wellness.
 * Clinics forward requests from the patient page; here a super admin can try
 * a save (a priority call back on the clinic's call desk), decide (keep, or
 * cancel the plans with a refund decision) and close once the refund is done.
 */
type TabId = "open" | "decided" | "closed" | "all";
const TABS: Record<TabId, { label: string; where: Prisma.CancellationRequestWhereInput }> = {
  open: { label: "Open", where: { status: { in: [...UNDECIDED] } } },
  decided: { label: "Refund to issue", where: { status: "decided" } },
  closed: { label: "Closed", where: { status: "closed" } },
  all: { label: "All", where: {} },
};

const DAY_MS = 86_400_000;

export default async function CancellationsPage({ searchParams }: { searchParams: Promise<{ tab?: string }> }) {
  const session = await requireSuperAdmin();
  const { tab: rawTab } = await searchParams;
  const tab: TabId = rawTab && rawTab in TABS ? (rawTab as TabId) : "open";
  const now = new Date();

  const [requests, byStatus, clinics] = await Promise.all([
    prisma.cancellationRequest.findMany({
      where: TABS[tab].where,
      orderBy: { receivedAt: tab === "open" ? "asc" : "desc" },
      take: 300,
      include: {
        customer: { select: { id: true, firstName: true, lastName: true, email: true, clinicId: true, isActive: true } },
        clinic: { select: { id: true, name: true } },
      },
    }),
    prisma.cancellationRequest.groupBy({ by: ["status"], _count: { _all: true } }),
    prisma.clinic.findMany({ where: { isActive: true }, orderBy: { name: "asc" }, select: { id: true, name: true } }),
  ]);
  const count = (statuses: readonly string[]) =>
    byStatus.filter((s) => statuses.includes(s.status)).reduce((n, s) => n + s._count._all, 0);
  const counts: Record<TabId, number> = {
    open: count(UNDECIDED),
    decided: count(["decided"]),
    closed: count(["closed"]),
    all: byStatus.reduce((n, s) => n + s._count._all, 0),
  };

  const ids = [...new Set(requests.map((r) => r.customerId))];
  const people = [...new Set(requests.flatMap((r) => [r.requestedById, r.decidedById]).filter((x): x is string => !!x))];
  const [subs, schedules, cards, charges, users] = ids.length
    ? await Promise.all([
        prisma.subscription.findMany({
          where: { customerId: { in: ids } },
          select: { id: true, customerId: true, status: true, amountCents: true, frequency: true, nextPaymentOn: true },
        }),
        prisma.paymentSchedule.findMany({
          where: { customerId: { in: ids } },
          select: { id: true, customerId: true, status: true, totalAmountCents: true, paidAmountCents: true },
        }),
        prisma.paymentMethod.findMany({
          where: { customerId: { in: ids }, isActive: true },
          orderBy: [{ isDefault: "desc" }, { createdAt: "desc" }],
          select: { customerId: true, sourceType: true, lastDigits: true, expMonth: true, expYear: true },
        }),
        prisma.charge.findMany({
          where: { customerId: { in: ids }, status: { in: ["paid", "refunded"] } },
          orderBy: { createdAt: "desc" },
          select: { customerId: true, amountCents: true, refundedCents: true, createdAt: true },
        }),
        people.length
          ? prisma.user.findMany({ where: { id: { in: people } }, select: { id: true, name: true, email: true } })
          : Promise.resolve([] as { id: string; name: string | null; email: string }[]),
      ])
    : [[], [], [], [], []];
  const who = new Map(users.map((u) => [u.id, u.name || u.email]));

  const rows: QueueRow[] = requests.map((r) => {
    const name =
      [r.customer.firstName, r.customer.lastName].filter(Boolean).join(" ") || r.customer.email || "Patient";
    const mySubs = subs.filter((s) => s.customerId === r.customerId);
    const mySchedules = schedules.filter((s) => s.customerId === r.customerId);
    const card = cards.find((c) => c.customerId === r.customerId);
    const paid = charges.filter((c) => c.customerId === r.customerId);
    const last = paid[0];
    const notes = decryptField(r.notes);
    return {
      id: r.id,
      status: r.status,
      statusLabel: isRequestStatus(r.status) ? REQUEST_STATUS_LABEL[r.status] : r.status,
      reason: r.reason,
      reasonLabel: reasonLabel(r.reason),
      channel: r.channel,
      channelLabel: channelLabel(r.channel),
      source: r.source,
      receivedLabel: shortDay(r.receivedAt),
      waitingDays: (UNDECIDED as readonly string[]).includes(r.status)
        ? Math.floor((now.getTime() - r.receivedAt.getTime()) / DAY_MS)
        : null,
      writtenNoticeOn: r.writtenNoticeOn ? r.writtenNoticeOn.toISOString().slice(0, 10) : null,
      writtenLabel: r.writtenNoticeOn ? storedDay(r.writtenNoticeOn) : null,
      notes,
      outcome: r.outcome,
      refundText:
        r.outcome === "cancelled"
          ? r.refundDecision === "partial" && r.refundCents
            ? `Partial refund (${formatMoneyCents(r.refundCents)})`
            : refundLabel(r.refundDecision)
          : null,
      saveAttemptLabel: r.saveAttemptAt ? `On the call desk since ${shortDay(r.saveAttemptAt)}` : null,
      decidedLabel: r.decidedAt
        ? `${r.outcome === "kept" ? "Kept" : "Cancelled"} ${shortDay(r.decidedAt)}${r.decidedById ? ` by ${who.get(r.decidedById) ?? "someone"}` : ""}`
        : null,
      requestedBy: r.source === "import" ? "Imported" : r.requestedById ? who.get(r.requestedById) ?? null : null,
      customer: { id: r.customer.id, name, clinicId: r.customer.clinicId, isActive: r.customer.isActive },
      clinicId: r.clinicId,
      clinicName: r.clinic?.name ?? "No clinic",
      plans: [
        ...mySubs
          .filter((s) => s.status === "active")
          .map((s) => ({
            ref: `subscription:${s.id}`,
            label: `${formatMoneyCents(s.amountCents)} ${s.frequency}${s.nextPaymentOn ? `, next ${storedDay(s.nextPaymentOn)}` : ""}`,
          })),
        ...mySchedules
          .filter((s) => s.status === "active")
          .map((s) => ({
            ref: `schedule:${s.id}`,
            label: `Installments: ${formatMoneyCents(s.paidAmountCents)} of ${formatMoneyCents(s.totalAmountCents)} paid`,
          })),
      ],
      endedPlans: mySubs.filter((s) => s.status !== "active").length + mySchedules.filter((s) => s.status !== "active").length,
      card: card
        ? `${card.sourceType === "ach" ? "Bank" : "Card"} •••• ${card.lastDigits ?? "????"}${card.expMonth && card.expYear ? ` exp ${card.expMonth.padStart(2, "0")}/${card.expYear.slice(-2)}` : ""}`
        : null,
      paidLabel: paid.length
        ? `${formatMoneyCents(paid.reduce((n, c) => n + c.amountCents, 0))} paid in ${paid.length}${paid.some((c) => c.refundedCents) ? `, ${formatMoneyCents(paid.reduce((n, c) => n + c.refundedCents, 0))} refunded` : ""}`
        : "No payments",
      lastPaidLabel: last ? `Last ${formatMoneyCents(last.amountCents)} on ${shortDay(last.createdAt)}` : null,
    };
  });

  await logPageView(session, "ui.admin_cancel_requests.view", null, { tab, rows: rows.length, open: counts.open });

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-xl font-semibold text-slate-900">Cancellations</h2>
          <p className="text-sm text-slate-500 mt-0.5">
            Premiere Wellness handles every cancel request. Clinics forward them from the patient page; nothing is
            cancelled until it&apos;s decided here.
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <Link href="/admin/churn/report" className="btn-secondary text-sm">
            Churn report
          </Link>
          <Link href="/admin/churn/import" className="btn-secondary text-sm">
            Import Cancelled tab
          </Link>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-1.5 text-sm">
        {(Object.keys(TABS) as TabId[]).map((k) => (
          <Link
            key={k}
            href={k === "open" ? "/admin/churn" : `/admin/churn?tab=${k}`}
            className={tab === k ? "btn-primary px-3 py-1" : "btn-ghost px-3 py-1"}
          >
            {TABS[k].label} <span className="opacity-70">{counts[k]}</span>
          </Link>
        ))}
      </div>

      <CancelQueue rows={rows} clinics={clinics} />
    </div>
  );
}
