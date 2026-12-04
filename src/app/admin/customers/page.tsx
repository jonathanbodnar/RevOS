import { requireSuperAdmin } from "@/lib/session";
import { logPageView } from "@/lib/page-view";
import { prisma } from "@/lib/prisma";
import { GlobalCustomerSearch } from "./customers-search";

export const dynamic = "force-dynamic";

export default async function AdminCustomersPage() {
  const session = await requireSuperAdmin();
  await logPageView(session, "ui.admin_customers.view");
  const clinics = await prisma.clinic.findMany({
    where: { isActive: true },
    orderBy: { name: "asc" },
    select: { id: true, name: true },
  });
  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-xl font-semibold text-slate-900">Patients</h2>
        <p className="text-sm text-slate-500 mt-0.5">
          Search every clinic. Opening a result switches you into that clinic
          and loads the patient profile.
        </p>
      </div>
      <GlobalCustomerSearch clinics={clinics} />
    </div>
  );
}
