"use client";

import { trackEvent } from "./track";

/** A CSV download that records the download (ui.payouts.csv, detail = what). */
export function TrackedCsvButton({ csv, filename, label = "Export CSV", what }: { csv: string; filename: string; label?: string; what: string }) {
  return (
    <button
      type="button"
      className="btn-secondary text-sm"
      onClick={() => {
        trackEvent("ui.payouts.csv", { detail: what });
        const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
      }}
    >
      {label}
    </button>
  );
}
