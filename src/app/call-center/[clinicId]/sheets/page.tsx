import { notFound } from "next/navigation";
import { requireCallCenterClinicPage } from "@/lib/call-center/access";
import { logCallCenterView } from "@/lib/call-center/views";
import { connectedCrm } from "@/lib/crm/integrations";
import { listSheetImports } from "@/lib/schedule/sheet-import-server";
import { SHEET_KIND_LABEL, SHEET_KINDS } from "@/lib/schedule/sheet-import";
import { SheetImportFlow } from "@/components/schedule/sheet-import-flow";
import { SheetImportHistory } from "@/components/schedule/sheet-import-history";

export const dynamic = "force-dynamic";

/**
 * Sheets: bring a clinic's past records into RevOS (super admins). Consults
 * Booked (who booked each consult), the Daily Flash history (past reports
 * and close ratios, each sale checked against RevOS payments) and a clinic
 * notes export (for CRMs RevOS can't read, like Aesthetic Record).
 */
export default async function CallCenterSheetsPage({ params }: { params: Promise<{ clinicId: string }> }) {
  const { clinicId } = await params;
  const { session, clinic } = await requireCallCenterClinicPage(clinicId);
  if (session.user.originalRole !== "SUPER_ADMIN") notFound();
  const [history, crm] = await Promise.all([listSheetImports({ clinicId: clinic.id, kinds: [...SHEET_KINDS] }), connectedCrm(clinic.id)]);
  await logCallCenterView(session, "ui.call_center_sheets.view", clinic.id, { imports: history.length, crm: crm?.provider ?? null });

  return (
    <div className="space-y-8 max-w-6xl">
      <div>
        <h2 className="text-xl font-semibold text-ink">Past records</h2>
        <p className="text-sm text-ink-muted mt-0.5">
          Bring in what the team kept in sheets for {clinic.name}. Every import shows a preview first, skips what RevOS
          already has (so the same sheet can be imported again as it grows), and can be undone.
        </p>
      </div>
      <SheetImportFlow
        kind="consults_booked"
        clinicId={clinic.id}
        title={SHEET_KIND_LABEL.consults_booked}
        description="Each row is a consult the call center booked. It's matched to the clinic's lead by phone (then email) and keeps who booked it. Rows with no lead are listed for review."
      />
      <SheetImportFlow
        kind="flash_history"
        clinicId={clinic.id}
        title={SHEET_KIND_LABEL.flash_history}
        description="Past Daily Flash reports, one row per consult (or one row of totals per day). Each implementor needs a login. Each sale is checked against RevOS payments; sales with no payment show in the anomaly queue."
      />
      <SheetImportFlow
        kind="clinic_notes"
        clinicId={clinic.id}
        defaultSource={crm?.provider ?? "aesthetic_record"}
        title={SHEET_KIND_LABEL.clinic_notes}
        description="Visit notes exported from the clinic's CRM (Aesthetic Record has no way for RevOS to read them). Each note is matched to a patient by phone, email or name and shows read-only on their Notes tab."
      />
      <section className="space-y-2">
        <h3 className="text-base font-semibold text-ink">Past imports</h3>
        <SheetImportHistory clinicId={clinic.id} items={history} />
      </section>
    </div>
  );
}
