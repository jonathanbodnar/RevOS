import { requireCallCenterClinicPage, loadRules } from "@/lib/call-center/access";
import { logCallCenterView } from "@/lib/call-center/views";
import { RulesClient } from "./rules-client";

export const dynamic = "force-dynamic";

export default async function RulesPage({ params }: { params: Promise<{ clinicId: string }> }) {
  const { clinicId } = await params;
  const { session, clinic } = await requireCallCenterClinicPage(clinicId);
  const rules = await loadRules(clinic.id);
  await logCallCenterView(session, "ui.call_center_rules.view", clinic.id);
  return <RulesClient clinicId={clinic.id} clinicName={clinic.name} initial={rules} />;
}
