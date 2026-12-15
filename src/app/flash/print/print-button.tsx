"use client";

import { trackSchedule } from "@/components/schedule/track";

/** Opens the browser's print dialog for the sheet (and records the tap). */
export function PrintButton({ clinicId, day }: { clinicId: string; day: string }) {
  return (
    <button
      type="button"
      className="btn-primary no-print"
      onClick={() => {
        trackSchedule("ui.flash_print.print", { target: clinicId, detail: day });
        window.print();
      }}
    >
      Print
    </button>
  );
}
