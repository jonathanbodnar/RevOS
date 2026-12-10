import { loadRules, requireCallCenterClinicPage } from "@/lib/call-center/access";
import { logCallCenterView } from "@/lib/call-center/views";
import { LeadsClient } from "./leads-client";

export const dynamic = "force-dynamic";

export default async function LeadsPage({ params }: { params: Promise<{ clinicId: string }> }) {
  const { clinicId } = await params;
  const { session, clinic } = await requireCallCenterClinicPage(clinicId);
  const rules = await loadRules(clinic.id);
  await logCallCenterView(session, "ui.call_center_leads.view", clinic.id);
  return <LeadsClient clinicId={clinic.id} tz={rules.timezone} />;
}
