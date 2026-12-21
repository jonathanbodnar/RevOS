import { notFound } from "next/navigation";
import { logPageView } from "@/lib/page-view";
import { flashAccessVia, flashClinics, requireFlashPage } from "@/lib/flash/access";
import { loadFlashDay } from "@/lib/flash/server";
import { clinicCalendar, dayAllowed } from "@/lib/flash/route-helpers";
import { FLASH_METHOD_LABEL, FLASH_STATUS_LABEL, isFlashMethod, isFlashStatus } from "@/lib/flash/report";
import { formatDay } from "@/lib/call-center/time";
import { formatMoneyCents } from "@/lib/format";
import { acronym } from "@/lib/schedule/team";
import { onDutyAt } from "@/lib/schedule/team-server";
import { PrintButton } from "./print-button";

export const dynamic = "force-dynamic";

/** Blank rows under the booked ones, for walk-ins. */
const BLANK_ROWS = 6;

/**
 * The Daily Flash Sheet on paper: the day's consults (the call center's
 * bookings, or the saved report), the implementor on duty from the team
 * schedule, and a code on every row so a photo of the marked-up sheet can be
 * matched back to the right consult. Same columns as the paper form.
 */
export default async function FlashPrintPage({ searchParams }: { searchParams: Promise<{ clinic?: string; day?: string }> }) {
  const { session, user } = await requireFlashPage();
  const sp = await searchParams;
  const clinics = await flashClinics(session);
  const clinic = clinics.find((c) => c.id === sp.clinic) ?? (clinics.length === 1 ? clinics[0] : null);
  if (!clinic) notFound();
  const cal = await clinicCalendar(clinic.id, new Date());
  const via = await flashAccessVia(session.user.id, session.user.originalRole, clinic.id);
  const day = typeof sp.day === "string" && dayAllowed(sp.day, cal.today, session.user.originalRole, via) ? sp.day : cal.today;
  const [data, duty] = await Promise.all([loadFlashDay({ clinicId: clinic.id, userId: user.id, day, tz: cal.tz }), onDutyAt(clinic.id, day)]);
  await logPageView(session, "ui.flash_print.view", { targetType: "Clinic", targetId: clinic.id, clinicId: clinic.id }, {
    day,
    rows: data.rows.length,
    onDuty: duty.names.length,
  });

  // A short code per row: clinic initials, the day, the row number, and (for a
  // booked consult) the end of its lead id.
  const prefix = `${acronym(clinic.name).toUpperCase().slice(0, 4) || "RV"}${day.slice(5, 7)}${day.slice(8, 10)}`;
  const code = (i: number, leadId: string | null) => `${prefix}-${String(i + 1).padStart(2, "0")}${leadId ? `·${leadId.slice(-4).toUpperCase()}` : ""}`;
  const rows = data.rows;
  const blanks = Array.from({ length: BLANK_ROWS }, (_, i) => rows.length + i);

  return (
    <div className="space-y-4 text-ink">
      <style>{`
        @media print {
          header.sticky, .no-print { display: none !important; }
          main { padding: 0 !important; max-width: none !important; }
          body { background: #fff !important; }
          @page { size: letter landscape; margin: 0.4in; }
          .print-sheet { font-size: 11px; }
          .print-sheet td, .print-sheet th { padding: 6px 6px !important; }
        }
      `}</style>
      <div className="no-print flex items-center justify-between gap-3">
        <p className="text-sm text-ink-muted">Print this sheet for the day. Write on it, then photograph it or fill in the report on the iPad.</p>
        <PrintButton clinicId={clinic.id} day={day} />
      </div>
      <div className="print-sheet bg-white rounded-xl border border-line p-5 space-y-4">
        <h1 className="text-lg font-semibold text-center">RevOS Implementor Daily Flash Report</h1>
        <div className="grid grid-cols-3 gap-4 text-sm">
          <div>
            <span className="text-ink-muted">Name: </span>
            <span className="font-medium">{user.implementorName}</span>
          </div>
          <div>
            <span className="text-ink-muted">Clinic: </span>
            <span className="font-medium">{clinic.name}</span>
          </div>
          <div>
            <span className="text-ink-muted">Date: </span>
            <span className="font-medium">{formatDay(day)}</span>
          </div>
        </div>
        <p className="text-xs text-ink-muted">On the team schedule: {duty.names.length ? duty.names.join(", ") : "nobody"}</p>
        <table className="w-full border-collapse text-sm">
          <thead>
            <tr className="border-b border-ink text-left text-xs">
              <th className="py-1.5 pr-2">Code</th>
              <th className="py-1.5 pr-2">First name, last initial</th>
              <th className="py-1.5 pr-2">Time</th>
              <th className="py-1.5 pr-2">Status (Sold, Not sold, NQ, Push)</th>
              <th className="py-1.5 pr-2">Down payment</th>
              <th className="py-1.5 pr-2">Down payment date</th>
              <th className="py-1.5 pr-2">Method (RevOS, Care Credit…)</th>
              <th className="py-1.5">Signed RPA</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={r.id} className="border-b border-line align-top">
                <td className="py-2 pr-2 font-mono text-xs whitespace-nowrap">{code(i, r.leadId)}</td>
                <td className="py-2 pr-2">
                  {r.firstName} {r.lastInitial ? `${r.lastInitial}.` : ""}
                </td>
                <td className="py-2 pr-2">{r.time ?? ""}</td>
                <td className="py-2 pr-2">{isFlashStatus(r.status) ? FLASH_STATUS_LABEL[r.status] : "☐ Sold  ☐ Not sold  ☐ NQ  ☐ Push"}</td>
                <td className="py-2 pr-2">{r.downPaymentCents !== null ? formatMoneyCents(r.downPaymentCents) : "$"}</td>
                <td className="py-2 pr-2">{r.downPaymentDay ? formatDay(r.downPaymentDay) : ""}</td>
                <td className="py-2 pr-2">{isFlashMethod(r.method) ? FLASH_METHOD_LABEL[r.method] : ""}</td>
                <td className="py-2">{r.rpaFiled ? "☑" : "☐"}</td>
              </tr>
            ))}
            {blanks.map((i) => (
              <tr key={`blank-${i}`} className="border-b border-line h-9">
                <td className="py-2 pr-2 font-mono text-xs whitespace-nowrap">{code(i, null)}</td>
                <td />
                <td />
                <td className="py-2 pr-2 text-ink-muted">☐ Sold  ☐ Not sold  ☐ NQ  ☐ Push</td>
                <td className="py-2 pr-2">$</td>
                <td />
                <td />
                <td className="py-2">☐</td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="text-sm space-y-2">
          <p>
            # Consults: ______ Sold: ______ Not sold: ______ NQ: ______ Push: ______ Close ratio (# sold / # consults): ______
          </p>
          <p className="text-xs text-ink-muted">The goal is 75%+. 50% or less is a problem. RMR is always $250, starting 30 days after the down payment.</p>
          <p>Notes (takeaways, action items, flags for managers, clinics, accounting):</p>
          <div className="space-y-5 pt-2">
            <div className="border-b border-line" />
            <div className="border-b border-line" />
            <div className="border-b border-line" />
          </div>
          <p className="pt-4">Signed: ______________________________</p>
        </div>
      </div>
    </div>
  );
}
