import Link from "next/link";
import { requireSuperAdmin } from "@/lib/session";
import { logPageView } from "@/lib/page-view";
import { prisma } from "@/lib/prisma";
import { decryptField } from "@/lib/encryption";
import { allChecks } from "@/lib/anomalies";
import { loadChurnSettings, CHURN_NUMBER_SETTINGS } from "@/lib/churn/settings";
import { runInactivePass } from "@/lib/churn/inactive";
import { shortDay } from "@/lib/churn/vocab";
import { formatDate } from "@/lib/format";
import { AnomalyQueue, type AnomalyRow } from "./anomalies-client";

export const dynamic = "force-dynamic";

/**
 * Admin → Anomalies: Lisa's queue of cases where the facts don't agree
 * (src/lib/anomalies). The checks run nightly and on demand; resolved items
 * stay resolved until their facts change.
 */
const TABS = ["open", "snoozed", "resolved", "cleared"] as const;
type TabId = (typeof TABS)[number];
const TAB_LABEL: Record<TabId, string> = { open: "Open", snoozed: "Snoozed", resolved: "Resolved", cleared: "No longer found" };

export default async function AnomaliesPage({ searchParams }: { searchParams: Promise<{ tab?: string }> }) {
  const session = await requireSuperAdmin();
  const { tab: raw } = await searchParams;
  const tab: TabId = (TABS as readonly string[]).includes(raw ?? "") ? (raw as TabId) : "open";
  const now = new Date();
  // A snooze that ran out puts the item back with the open ones.
  const where = {
    open: { OR: [{ status: "open" }, { status: "snoozed", snoozedUntil: { lte: now } }] },
    snoozed: { status: "snoozed", snoozedUntil: { gt: now } },
    resolved: { status: "resolved" },
    cleared: { status: "cleared" },
  }[tab];

  const [rows, counts, clinics, settings, inactive, lastRun] = await Promise.all([
    prisma.anomaly.findMany({ where, orderBy: [{ kind: "asc" }, { since: "asc" }], take: 500 }),
    Promise.all(
      TABS.map(async (t) => ({
        t,
        n: await prisma.anomaly.count({
          where: {
            open: { OR: [{ status: "open" }, { status: "snoozed", snoozedUntil: { lte: now } }] },
            snoozed: { status: "snoozed", snoozedUntil: { gt: now } },
            resolved: { status: "resolved" },
            cleared: { status: "cleared" },
          }[t],
        }),
      })),
    ),
    prisma.clinic.findMany({ where: { isActive: true }, orderBy: { name: "asc" }, select: { id: true, name: true } }),
    loadChurnSettings(),
    runInactivePass({ now, dryRun: true }),
    prisma.auditLog.findFirst({
      where: { action: { in: ["churn.cron.anomalies", "anomaly.run"] } },
      orderBy: { createdAt: "desc" },
      select: { createdAt: true },
    }),
  ]);

  const customerIds = [...new Set(rows.map((r) => r.customerId).filter((x): x is string => !!x))];
  const customers = customerIds.length
    ? await prisma.customer.findMany({
        where: { id: { in: customerIds } },
        select: { id: true, firstName: true, lastName: true, email: true, clinicId: true },
      })
    : [];
  const customerById = new Map(customers.map((c) => [c.id, c]));
  const clinicName = new Map(clinics.map((c) => [c.id, c.name]));
  const label = new Map(allChecks.map((c) => [c.kind, c.label]));

  const items: AnomalyRow[] = rows.map((r) => {
    const c = r.customerId ? customerById.get(r.customerId) : undefined;
    return {
      id: r.id,
      kind: r.kind,
      kindLabel: label.get(r.kind) ?? r.kind,
      status: r.status,
      title: r.title,
      detail: r.detail,
      href: r.href,
      since: shortDay(r.since),
      clinicName: r.clinicId ? clinicName.get(r.clinicId) ?? "Inactive clinic" : "No clinic",
      clinicId: r.clinicId,
      customer: c
        ? {
            id: c.id,
            name: [c.firstName, c.lastName].filter(Boolean).join(" ") || c.email || "Patient",
            clinicId: c.clinicId,
          }
        : null,
      note: decryptField(r.note),
      snoozedUntil: r.snoozedUntil && r.snoozedUntil > now ? shortDay(r.snoozedUntil) : null,
      resolvedAt: r.resolvedAt ? shortDay(r.resolvedAt) : null,
    };
  });

  await logPageView(session, "ui.admin_anomalies.view", null, { tab, rows: items.length });

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-xl font-semibold text-slate-900">Anomalies</h2>
        <p className="text-sm text-slate-500 mt-0.5">
          Billing and patient cases where the facts don&apos;t agree, each linked to the patient. Checks run every night
          {lastRun ? ` (last ${formatDate(lastRun.createdAt)})` : ""}. A resolved item stays resolved until its facts
          change.
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-1.5 text-sm">
        {TABS.map((t) => (
          <Link
            key={t}
            href={t === "open" ? "/admin/anomalies" : `/admin/anomalies?tab=${t}`}
            className={tab === t ? "btn-primary px-3 py-1" : "btn-ghost px-3 py-1"}
          >
            {TAB_LABEL[t]} <span className="opacity-70">{counts.find((c) => c.t === t)?.n ?? 0}</span>
          </Link>
        ))}
      </div>

      <AnomalyQueue
        tab={tab}
        rows={items}
        clinics={clinics}
        checks={allChecks.map((c) => ({ kind: c.kind, label: c.label }))}
        settings={settings}
        numberSettings={CHURN_NUMBER_SETTINGS.map((s) => ({ key: s.key, label: s.label, min: s.min, max: s.max }))}
        inactivePreview={{ toDeactivate: inactive.toDeactivate, toReactivate: inactive.toReactivate }}
      />
    </div>
  );
}
