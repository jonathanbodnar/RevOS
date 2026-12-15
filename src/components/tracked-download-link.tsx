"use client";

import { trackEvent } from "./track";

/** A server-built download (CSV) that records the click (ui.payouts.csv, detail = what). */
export function TrackedDownloadLink({ href, what, label = "Export CSV" }: { href: string; what: string; label?: string }) {
  return (
    <a href={href} className="btn-secondary text-sm" onClick={() => trackEvent("ui.payouts.csv", { detail: what })}>
      {label}
    </a>
  );
}
