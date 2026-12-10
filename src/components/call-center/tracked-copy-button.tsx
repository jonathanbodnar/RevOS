"use client";

import { CopyButton } from "@/components/copy-button";

type Action = "ui.call_center_report.copy_flash" | "ui.call_center_team.copy_report";

/** A Copy button that records the tap (`/api/call-center/events`). */
export function TrackedCopyButton({
  value,
  label,
  action,
  clinicId,
  day,
}: {
  value: string;
  label?: string;
  action: Action;
  clinicId?: string;
  day?: string;
}) {
  return (
    <CopyButton
      value={value}
      label={label}
      onCopied={() => {
        void fetch("/api/call-center/events", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action, clinicId, day }),
          keepalive: true,
        }).catch(() => {});
      }}
    />
  );
}
