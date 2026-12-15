"use client";

/** Past imports on a clinic's Sheets tab, with Undo (the route logs it). */
import { useState } from "react";
import { useRouter } from "next/navigation";
import { formatDateTime } from "@/lib/call-center/time";
import { SHEET_KIND_LABEL } from "@/lib/schedule/sheet-import";
import { SCHEDULE_TIMEZONE } from "@/lib/schedule/team";
import type { SheetImportView } from "@/lib/schedule/sheet-import-server";
import { trackSchedule } from "./track";

export function SheetImportHistory({ clinicId, items }: { clinicId: string; items: SheetImportView[] }) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  async function undo(id: string) {
    if (!confirm("Undo this import? Everything it added is removed. Things added by hand or by other imports stay.")) return;
    setBusy(id);
    setError(null);
    const res = await fetch(`/api/call-center/${clinicId}/sheet-imports/${id}/undo`, { method: "POST" }).catch(() => null);
    const d = (res ? await res.json().catch(() => ({})) : {}) as { error?: string };
    setBusy(null);
    if (!res?.ok) {
      const msg = d.error || "Couldn't undo it. Try again.";
      setError(msg);
      trackSchedule("ui.sheet_import.error", { target: "undo", detail: msg });
      return;
    }
    router.refresh();
  }

  if (!items.length) return <div className="card-pad text-sm text-ink-muted">No imports yet.</div>;
  return (
    <div className="space-y-2">
      {error && <div className="text-sm text-red-600 bg-red-50 border border-red-100 rounded-md px-3 py-2">{error}</div>}
      <div className="card overflow-x-auto">
        <table className="table text-sm">
          <thead>
            <tr>
              <th>When</th>
              <th>What</th>
              <th>File</th>
              <th>By</th>
              <th className="text-right">Rows</th>
              <th className="text-right">Added</th>
              <th className="text-right">Skipped</th>
              <th className="text-right">To look at</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {items.map((i) => (
              <tr key={i.id}>
                <td className="whitespace-nowrap text-xs text-ink-muted">{formatDateTime(i.createdAt, SCHEDULE_TIMEZONE)}</td>
                <td>{SHEET_KIND_LABEL[i.kind as keyof typeof SHEET_KIND_LABEL] ?? i.kind}</td>
                <td className="max-w-[14rem] truncate">{i.fileName}</td>
                <td className="text-xs text-ink-muted">{i.byName ?? ""}</td>
                <td className="text-right tabular-nums">{i.rowsTotal}</td>
                <td className="text-right tabular-nums">{i.created}</td>
                <td className="text-right tabular-nums">{i.skipped}</td>
                <td className="text-right tabular-nums">{i.flagged}</td>
                <td className="text-right">
                  {i.status === "undone" ? (
                    <span className="badge-slate">Undone</span>
                  ) : (
                    <button type="button" className="btn-link text-xs" disabled={busy === i.id} onClick={() => undo(i.id)}>
                      Undo
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
