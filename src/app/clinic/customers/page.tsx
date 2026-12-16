import Link from "next/link";
import { requireClinicContext } from "@/lib/session";
import { prisma } from "@/lib/prisma";
import { formatDate } from "@/lib/format";
import { toCsv } from "@/lib/csv";
import { DownloadCsvButton } from "@/components/download-csv-button";
import { canAdministerClinic, customerScopeWhere, patientPageParts } from "@/lib/roles";
import { cardLastFour, cardMatchLabel, customersByCard, type CardMatch } from "@/lib/card-search";
import { logAudit } from "@/lib/audit";
import { logPageView } from "@/lib/page-view";

export const dynamic = "force-dynamic";

export default async function CustomersPage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string; showInactive?: string }>;
}) {
  // The front desk's home: every patient at the clinic, to find one and take
  // their payment. No "+ Add customer" and no CSV export for them.
  const { session, clinicId } = await requireClinicContext({ allowFrontDesk: true });
  const role = session.user.originalRole;
  const view = patientPageParts(role).view;
  const sp = await searchParams;
  const q = (sp.q || "").trim();
  const showInactive = sp.showInactive === "1";

  const digits = q.replace(/\D+/g, "");
  // Providers only see their assigned patients; clinic admins see the clinic.
  const scope = customerScopeWhere(session.user, clinicId);
  // "9492", "x9492", "card ending 9492": also match saved cards (current or
  // removed) in the same scope.
  const last4 = q ? cardLastFour(q) : null;
  const cardMatches = last4
    ? await customersByCard(last4, { customerWhere: scope, take: 200 })
    : new Map<string, CardMatch>();
  const found = await prisma.customer.findMany({
    where: {
      ...scope,
      ...(showInactive ? {} : { isActive: true }),
      ...(q
        ? {
            OR: [
              { firstName: { contains: q, mode: "insensitive" } },
              { lastName: { contains: q, mode: "insensitive" } },
              { email: { contains: q, mode: "insensitive" } },
              ...(digits.length >= 3 ? [{ phone: { contains: digits } }] : []),
              ...(cardMatches.size ? [{ id: { in: [...cardMatches.keys()] } }] : []),
            ],
          }
        : {}),
    },
    orderBy: { createdAt: "desc" },
    include: { _count: { select: { charges: true, paymentMethods: true } } },
  });
  // Card matches first: a four-digit search is usually a card off a statement.
  const customers = [...found.filter((c) => cardMatches.has(c.id)), ...found.filter((c) => !cardMatches.has(c.id))];

  await logPageView(session, "ui.clinic_customers.view", { targetType: "Clinic", targetId: clinicId, clinicId }, {
    view,
    searched: !!q,
    byCard: !!last4,
    cardMatches: cardMatches.size,
    showInactive,
    rows: customers.length,
  });
  if (q) {
    // A patient search is a PHI access: log it (the query's length, never the text).
    await logAudit({
      actorId: session.user.id,
      actorRole: session.user.originalRole,
      clinicId,
      action: "customer.search",
      targetType: "Customer",
      targetId: null,
      metadata: { queryLength: q.length, byCard: !!last4 },
    });
  }

  // The patient list as a file is an export; the front desk only looks people up.
  const csv = view === "front_desk" ? null : toCsv(
    [
      "Name",
      "Email",
      "Phone",
      "Status",
      "Payment methods",
      "Transactions",
      "Added",
    ],
    customers.map((c) => [
      [c.firstName, c.lastName].filter(Boolean).join(" ") || "Unnamed",
      c.email,
      c.phone,
      c.isActive ? "active" : "inactive",
      c._count.paymentMethods,
      c._count.charges,
      c.createdAt.toISOString(),
    ]),
  );

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-slate-500">
          {customers.length} customer{customers.length === 1 ? "" : "s"}
          {!showInactive && " (active)"}
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <form className="flex items-center gap-2">
            <input
              name="q"
              defaultValue={q}
              className="input w-64"
              placeholder="Search name, email, phone, card last 4"
            />
            {showInactive && <input type="hidden" name="showInactive" value="1" />}
            <button type="submit" className="btn-secondary text-sm">
              Search
            </button>
          </form>
          <Link
            href={
              showInactive
                ? `/clinic/customers${q ? `?q=${encodeURIComponent(q)}` : ""}`
                : `/clinic/customers?showInactive=1${q ? `&q=${encodeURIComponent(q)}` : ""}`
            }
            className="btn-ghost text-sm"
          >
            {showInactive ? "Hide inactive" : "Show inactive"}
          </Link>
          {csv !== null && <DownloadCsvButton csv={csv} filename="customers.csv" />}
          {canAdministerClinic(role) && (
            <Link href="/clinic/customers/new" className="btn-primary">
              + Add customer
            </Link>
          )}
        </div>
      </div>
      <div className="card overflow-hidden">
        <table className="table">
          <thead>
            <tr>
              <th>Name</th>
              <th>Email</th>
              <th>Phone</th>
              <th>Status</th>
              <th>Payment methods</th>
              <th>Transactions</th>
              <th>Added</th>
            </tr>
          </thead>
          <tbody>
            {customers.length === 0 && (
              <tr>
                <td colSpan={7} className="text-center text-slate-500 py-10">
                  No customers yet.
                </td>
              </tr>
            )}
            {customers.map((c) => (
              <tr key={c.id} className={c.isActive ? undefined : "opacity-60"}>
                <td>
                  <Link
                    href={`/clinic/customers/${c.id}`}
                    className="text-brand-600 hover:underline font-medium"
                  >
                    {[c.firstName, c.lastName].filter(Boolean).join(" ") ||
                      "Unnamed"}
                  </Link>
                  {cardMatches.has(c.id) && (
                    <div className="text-xs text-slate-500 mt-0.5">{cardMatchLabel(cardMatches.get(c.id)!)}</div>
                  )}
                </td>
                <td className="text-slate-600">{c.email || "—"}</td>
                <td className="text-slate-600">{c.phone || "—"}</td>
                <td>
                  <span className={c.isActive ? "badge-green" : "badge-slate"}>
                    {c.isActive ? "active" : "inactive"}
                  </span>
                </td>
                <td>{c._count.paymentMethods}</td>
                <td>{c._count.charges}</td>
                <td className="text-slate-500 text-xs">
                  {formatDate(c.createdAt)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
