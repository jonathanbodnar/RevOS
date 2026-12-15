import { notFound } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { requireSuperAdmin } from "@/lib/session";
import { logPageView } from "@/lib/page-view";
import { OpenPatient } from "./open-patient";

export const dynamic = "force-dynamic";

/**
 * A link that opens a patient's profile from anywhere in admin (the anomaly
 * queue links here): switches into the patient's clinic, then opens them.
 */
export default async function OpenPatientPage({ searchParams }: { searchParams: Promise<{ customerId?: string; clinicId?: string }> }) {
  const session = await requireSuperAdmin();
  const sp = await searchParams;
  if (typeof sp.customerId !== "string" || !sp.customerId) notFound();
  const customer = await prisma.customer.findUnique({ where: { id: sp.customerId }, select: { id: true, clinicId: true } });
  if (!customer) notFound();
  const clinicId = customer.clinicId ?? (typeof sp.clinicId === "string" && sp.clinicId ? sp.clinicId : null);
  await logPageView(session, "ui.admin_open_patient.view", { targetType: "Customer", targetId: customer.id, clinicId }, { hasClinic: !!clinicId });
  if (!clinicId) {
    return <div className="card-pad text-sm text-slate-600">This patient isn&apos;t at a clinic yet. Assign one from Patients first.</div>;
  }
  return <OpenPatient customerId={customer.id} clinicId={clinicId} />;
}
