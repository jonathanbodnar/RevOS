"use client";

import { DownloadCsvButton } from "@/components/download-csv-button";
import { trackEvent } from "@/components/track";

/** The churn report's CSV download, recorded as ui.admin_churn_report.download. */
export function TrackedCsvButton({ csv, filename, month }: { csv: string; filename: string; month: string }) {
  return (
    <span onClickCapture={() => trackEvent("ui.admin_churn_report.download", { target: month })}>
      <DownloadCsvButton csv={csv} filename={filename} />
    </span>
  );
}
