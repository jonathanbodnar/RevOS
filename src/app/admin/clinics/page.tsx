import { headers } from "next/headers";
import { requireSuperAdmin } from "@/lib/session";
import Link from "next/link";
import { prisma } from "@/lib/prisma";
import { formatDate } from "@/lib/format";
import { liveConnectLinks } from "@/lib/call-center/connect-link";
import { logPageView } from "@/lib/page-view";
import { ImpersonateButton } from "./impersonate-button";
import { DeleteClinicButton } from "./delete-clinic-button";
import { ConnectLinkCell } from "./connect-link-cell";

export const dynamic = "force-dynamic";

export default async function ClinicsListPage() {
  const session = await requireSuperAdmin();
  const h = await headers();
  const host = h.get("x-forwarded-host") ?? h.get("host");
  const origin = host ? `${h.get("x-forwarded-proto") ?? "https"}://${host}` : null;
  const [clinics, links] = await Promise.all([
    prisma.clinic.findMany({
      orderBy: { createdAt: "desc" },
      include: {
        _count: {
          select: { users: true, customers: true, charges: true },
        },
      },
    }),
    liveConnectLinks(origin),
  ]);
  await logPageView(session, "ui.admin_clinics.view", null, {
    clinics: clinics.length,
    liveLinks: clinics.filter((c) => c.isActive && links.has(c.id)).length,
  });

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <p className="text-sm text-slate-500">
          {clinics.length} clinic{clinics.length === 1 ? "" : "s"}
        </p>
        <Link href="/admin/clinics/new" className="btn-primary">
          + New clinic
        </Link>
      </div>

      <div className="card overflow-x-auto">
        <table className="table">
          <thead>
            <tr>
              <th>Clinic</th>
              <th>Users</th>
              <th>Customers</th>
              <th>Transactions</th>
              <th>Created</th>
              <th>Connect link</th>
              <th className="text-right pr-4">Actions</th>
            </tr>
          </thead>
          <tbody>
            {clinics.length === 0 && (
              <tr>
                <td colSpan={7} className="text-center text-slate-500 py-10">
                  No clinics yet.{" "}
                  <Link
                    href="/admin/clinics/new"
                    className="text-brand-600 hover:underline"
                  >
                    Create the first one
                  </Link>
                  .
                </td>
              </tr>
            )}
            {clinics.map((c) => (
              <tr key={c.id}>
                <td>
                  <div className="font-medium text-slate-900">{c.name}</div>
                  <div className="text-xs text-slate-500">
                    {c.email || c.slug}
                  </div>
                </td>
                <td>{c._count.users}</td>
                <td>{c._count.customers}</td>
                <td>{c._count.charges}</td>
                <td className="text-slate-500">{formatDate(c.createdAt)}</td>
                <td>
                  <ConnectLinkCell clinicId={c.id} clinicActive={c.isActive} link={links.get(c.id) ?? null} />
                </td>
                <td className="text-right pr-4">
                  <div className="flex items-center justify-end gap-2">
                    <Link
                      href={`/admin/clinics/${c.id}/edit`}
                      className="btn-ghost text-xs px-2 py-1"
                    >
                      Edit
                    </Link>
                    <ImpersonateButton clinicId={c.id} />
                    <DeleteClinicButton clinicId={c.id} clinicName={c.name} />
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
