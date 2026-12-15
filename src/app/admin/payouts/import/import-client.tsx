"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { trackEvent } from "@/components/track";
import { readSpreadsheetFile } from "@/components/call-center/read-spreadsheet";

type ReportRow = { sheet: string; row: number; status: string; what: string; detail: string; customerId: string | null; name?: string | null };
type Summary = { sales: number; matched: number; created: number; merged: number; skipped: number; unmatched: number; tabs: string[] };

/** Only the tabs the import reads leave the browser. */
const TABS = ["members", "payout", "invoices"];

const STATUS_BADGE: Record<string, string> = {
  created: "badge-green",
  merged: "badge-indigo",
  matched: "badge-slate",
  skipped: "badge-slate",
  unmatched: "badge-red",
};

export function ImportClient({ clinics }: { clinics: { id: string; name: string }[] }) {
  const router = useRouter();
  const [clinicId, setClinicId] = useState(clinics[0]?.id ?? "");
  const [fileName, setFileName] = useState<string | null>(null);
  const [sheets, setSheets] = useState<{ name: string; rows: unknown[][] }[] | null>(null);
  const [pastChecks, setPastChecks] = useState(false);
  const [preview, setPreview] = useState<{ summary: Summary; report: ReportRow[]; paidThrough: string | null } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [onlyProblems, setOnlyProblems] = useState(true);

  async function pick(file: File) {
    setError(null);
    setPreview(null);
    setSheets(null);
    try {
      const { sheets: all } = await readSpreadsheetFile(file);
      const wanted = all.filter((s) => TABS.includes(s.name.trim().toLowerCase()));
      if (!wanted.length) throw new Error("This workbook has no Members, Payout or Invoices tab.");
      // Dates go as YYYY-MM-DD (read-excel-file puts the wall-clock day in the UTC fields).
      const rows = wanted.map((s) => ({
        name: s.name,
        rows: s.rows.map((r) => r.map((c) => (c instanceof Date ? c.toISOString().slice(0, 10) : c ?? null))),
      }));
      setSheets(rows);
      setFileName(file.name);
      trackEvent("ui.payout_import.file", { target: clinicId, detail: wanted.map((s) => s.name).join(",") });
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Couldn't read this file.";
      setError(msg);
      trackEvent("ui.payout_import.error", { target: clinicId, detail: msg });
    }
  }

  async function run(apply: boolean) {
    if (!sheets) return;
    setError(null);
    setBusy(apply ? "apply" : "preview");
    const res = await fetch("/api/admin/payouts/import", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clinicId, fileName, sheets, pastChecks, apply }),
    }).catch(() => null);
    const d = (await res?.json().catch(() => ({}))) as { data?: { summary: Summary; report?: ReportRow[]; batchId?: string; paidThrough?: string | null }; error?: string } | undefined;
    setBusy(null);
    if (!res?.ok || !d?.data) {
      const msg = d?.error || "The import didn't work. Try again.";
      setError(msg);
      trackEvent("ui.payout_import.error", { target: clinicId, detail: msg });
      return;
    }
    if (apply && d.data.batchId) {
      router.push(`/admin/payouts/import/${d.data.batchId}`);
      return;
    }
    setPreview({ summary: d.data.summary, report: d.data.report ?? [], paidThrough: d.data.paidThrough ?? null });
  }

  const shown = preview ? (onlyProblems ? preview.report.filter((r) => r.status !== "matched") : preview.report) : [];
  return (
    <div className="space-y-4">
      <div className="card-pad grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
        <div>
          <label className="label">Clinic</label>
          <select
            className="input"
            value={clinicId}
            onChange={(e) => {
              setClinicId(e.target.value);
              setPreview(null);
            }}
          >
            {clinics.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className="label">Program revenue workbook (.xlsx)</label>
          <input
            type="file"
            accept=".xlsx,.csv"
            className="input"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) pick(f);
            }}
          />
        </div>
        <label className="flex items-center gap-2 text-sm text-slate-700">
          <input type="checkbox" checked={pastChecks} onChange={(e) => { setPastChecks(e.target.checked); setPreview(null); }} />
          Also record the Payout tab&apos;s past checks as payouts
        </label>
        <div className="sm:col-span-3 flex gap-2">
          <button className="btn-secondary text-sm" disabled={!sheets || !clinicId || !!busy} onClick={() => run(false)}>
            {busy === "preview" ? "Matching…" : "Preview"}
          </button>
          <button
            className="btn-primary text-sm"
            disabled={!preview || !!busy}
            onClick={() => {
              if (confirm("Import it? You can undo the whole import afterwards.")) run(true);
            }}
          >
            {busy === "apply" ? "Importing…" : "Import"}
          </button>
        </div>
        {error && <div className="sm:col-span-3 text-sm text-red-600 bg-red-50 border border-red-100 rounded-md px-3 py-2">{error}</div>}
      </div>

      {preview && (
        <div className="card overflow-hidden">
          <div className="px-5 py-3 border-b border-line flex items-center justify-between gap-3 flex-wrap">
            <div className="text-sm text-slate-700">
              {preview.summary.sales} sales read from {preview.summary.tabs.join(", ") || "no tabs"}: {preview.summary.created} to create, {preview.summary.merged} to merge,{" "}
              {preview.summary.matched} matched, {preview.summary.skipped} skipped,{" "}
              <span className={preview.summary.unmatched ? "text-red-600 font-medium" : ""}>{preview.summary.unmatched} don&apos;t line up</span>.
              {preview.paidThrough && ` The workbook paid this clinic through ${preview.paidThrough}: payout runs will start after it.`}
            </div>
            <label className="flex items-center gap-2 text-xs text-slate-600">
              <input type="checkbox" checked={onlyProblems} onChange={(e) => setOnlyProblems(e.target.checked)} />
              Hide matched rows
            </label>
          </div>
          <div className="overflow-x-auto max-h-[60vh]">
            <table className="table">
              <thead>
                <tr>
                  <th>Tab · row</th>
                  <th>Result</th>
                  <th>Name in workbook</th>
                  <th>What</th>
                  <th>Detail</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((r, i) => (
                  <tr key={i}>
                    <td className="text-slate-500 whitespace-nowrap">
                      {r.sheet} · {r.row || "—"}
                    </td>
                    <td>
                      <span className={STATUS_BADGE[r.status] ?? "badge-slate"}>{r.status}</span>
                    </td>
                    <td className="text-slate-700">{r.name ?? "—"}</td>
                    <td className="text-slate-900">{r.what}</td>
                    <td className="text-slate-600 text-sm">{r.detail}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}

export function UndoImportButton({ id }: { id: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  return (
    <button
      className="btn-ghost text-xs text-red-600 hover:bg-red-50"
      disabled={busy}
      onClick={async () => {
        if (!confirm("Undo this import? What it created is removed and the implementor credits it set are cleared.")) return;
        setBusy(true);
        const res = await fetch(`/api/admin/payouts/import/${id}`, { method: "DELETE" }).catch(() => null);
        const d = (await res?.json().catch(() => ({}))) as { error?: string } | undefined;
        setBusy(false);
        if (!res?.ok) {
          const msg = d?.error || "Couldn't undo it.";
          trackEvent("ui.payout_import.error", { target: id, detail: `undo: ${msg}` });
          alert(msg);
          return;
        }
        router.refresh();
      }}
    >
      {busy ? "Undoing…" : "Undo"}
    </button>
  );
}
