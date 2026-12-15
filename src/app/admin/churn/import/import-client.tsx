"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { trackEvent } from "@/components/track";
import { readSpreadsheetFile } from "@/components/call-center/read-spreadsheet";
import { readCancelledSheet, type SheetRow } from "@/lib/churn/cancelled-sheet";
import type { Sheet } from "@/lib/call-center/import";

export type PastImport = {
  id: string;
  when: string;
  clinic: string;
  fileName: string | null;
  created: number;
  updated: number;
  skipped: number;
  unmatched: number;
  undone: boolean;
};

type ReportLine = { row: number; result: string; notes: string[] };
type Result = { rowsTotal: number; created: number; updated: number; skipped: number; unmatched: number; report: ReportLine[] };

const RESULT_LABEL: Record<string, string> = {
  created: "Will be added",
  updated: "Fills in missing details",
  skipped: "Already there",
  unmatched: "No patient found",
  ambiguous: "Several patients match",
  needs_date: "Needs a date",
};

const act = (detail: string, target?: string) => trackEvent("ui.admin_churn_import.action", { detail, target });
const fail = (detail: string) => trackEvent("ui.admin_churn_import.error", { detail });

export function CancelledImport({ clinics, past }: { clinics: { id: string; name: string }[]; past: PastImport[] }) {
  const router = useRouter();
  const [, startTransition] = useTransition();
  const [clinicId, setClinicId] = useState("");
  const [fileName, setFileName] = useState<string | null>(null);
  const [sheets, setSheets] = useState<Sheet[]>([]);
  const [sheetName, setSheetName] = useState("");
  const [rows, setRows] = useState<SheetRow[] | null>(null);
  const [preview, setPreview] = useState<Result | null>(null);
  const [done, setDone] = useState<Result | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function oops(msg: string) {
    setError(msg);
    fail(msg);
  }

  function chooseSheet(list: Sheet[], name: string) {
    setSheetName(name);
    setPreview(null);
    setDone(null);
    const sheet = list.find((s) => s.name === name);
    if (!sheet) return setRows(null);
    const read = readCancelledSheet(sheet.rows);
    if (!read.ok) {
      setRows(null);
      return oops(`This tab has no ${read.missing.join(" or ")} column.`);
    }
    setError(null);
    setRows(read.rows);
  }

  async function pick(file: File | undefined) {
    if (!file) return;
    setError(null);
    setPreview(null);
    setDone(null);
    act("file");
    try {
      const { sheets: list } = await readSpreadsheetFile(file);
      setFileName(file.name);
      setSheets(list);
      const tab = list.find((s) => /cancel/i.test(s.name)) ?? list[0];
      chooseSheet(list, tab.name);
    } catch (e) {
      oops(e instanceof Error ? e.message : "This file couldn't be read.");
    }
  }

  async function send(commit: boolean) {
    if (!clinicId || !rows?.length) return;
    setBusy(true);
    setError(null);
    act(commit ? "import" : "preview", clinicId);
    const res = await fetch("/api/admin/cancel-requests/import", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clinicId, fileName, commit, rows }),
    });
    setBusy(false);
    const d = (await res.json().catch(() => ({}))) as Result & { error?: string };
    if (!res.ok) return oops(d.error || "The import didn't go through.");
    if (commit) {
      setDone(d);
      setPreview(null);
      startTransition(() => router.refresh());
    } else {
      setPreview(d);
    }
  }

  async function undo(id: string) {
    if (!confirm("Undo this import? Requests it added are removed unless they were changed since.")) return;
    act("undo", id);
    const res = await fetch(`/api/admin/cancel-requests/import/${id}/undo`, { method: "POST" });
    if (!res.ok) {
      const d = (await res.json().catch(() => ({}))) as { error?: string };
      return oops(d.error || "Undo failed.");
    }
    startTransition(() => router.refresh());
  }

  const result = done ?? preview;
  return (
    <div className="space-y-4">
      <div className="card-pad space-y-3">
        <div className="flex flex-wrap items-end gap-3">
          <div>
            <label className="label" htmlFor="imp-clinic">
              Clinic
            </label>
            <select
              id="imp-clinic"
              className="input w-64 text-sm"
              value={clinicId}
              onChange={(e) => {
                setClinicId(e.target.value);
                setPreview(null);
                setDone(null);
              }}
            >
              <option value="">Pick the workbook&apos;s clinic…</option>
              {clinics.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="label" htmlFor="imp-file">
              Workbook
            </label>
            <input
              id="imp-file"
              type="file"
              accept=".xlsx,.csv"
              className="text-sm"
              onChange={(e) => void pick(e.target.files?.[0])}
            />
          </div>
          {sheets.length > 1 && (
            <div>
              <label className="label" htmlFor="imp-sheet">
                Tab
              </label>
              <select id="imp-sheet" className="input text-sm" value={sheetName} onChange={(e) => chooseSheet(sheets, e.target.value)}>
                {sheets.map((s) => (
                  <option key={s.name} value={s.name}>
                    {s.name}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>
        {rows && (
          <p className="text-sm text-slate-600">
            {rows.length} filled-in {rows.length === 1 ? "row" : "rows"} on the {sheetName} tab.
          </p>
        )}
        {error && <p className="text-sm text-red-600">{error}</p>}
        <div className="flex gap-2">
          <button className="btn-secondary text-sm" disabled={busy || !clinicId || !rows?.length} onClick={() => void send(false)}>
            {busy && !preview ? "Checking…" : "Preview"}
          </button>
          <button className="btn-primary text-sm" disabled={busy || !clinicId || !preview} onClick={() => void send(true)}>
            {busy && preview ? "Importing…" : "Import"}
          </button>
        </div>
      </div>

      {result && (
        <div className="card-pad space-y-2">
          <h3 className="text-sm font-semibold text-slate-900">{done ? "Imported" : "Preview: nothing saved yet"}</h3>
          <p className="text-sm text-slate-600">
            {result.created} {done ? "added" : "to add"} · {result.updated} {done ? "filled in" : "to fill in"} ·{" "}
            {result.skipped} already there · {result.unmatched} not matched
          </p>
          <div className="overflow-x-auto">
            <table className="table">
              <thead>
                <tr>
                  <th>Sheet row</th>
                  <th>Result</th>
                  <th>Notes</th>
                </tr>
              </thead>
              <tbody>
                {result.report.map((l) => (
                  <tr key={l.row}>
                    <td>{l.row}</td>
                    <td className={l.result === "unmatched" || l.result === "ambiguous" || l.result === "needs_date" ? "text-amber-700" : ""}>
                      {done && l.result === "created" ? "Added" : RESULT_LABEL[l.result] ?? l.result}
                    </td>
                    <td className="text-xs text-slate-600">{l.notes.join(" ") || "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {result.unmatched > 0 && (
            <p className="text-xs text-slate-500">
              Rows not matched need the patient&apos;s name to match RevOS (or the patient added). Fix them and import the
              workbook again: rows already imported are left alone.
            </p>
          )}
        </div>
      )}

      <div className="card-pad">
        <h3 className="text-sm font-semibold text-slate-900 mb-2">Past imports</h3>
        {past.length === 0 ? (
          <p className="text-sm text-slate-500">None yet.</p>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>When</th>
                <th>Clinic</th>
                <th>File</th>
                <th className="text-right">Added</th>
                <th className="text-right">Filled in</th>
                <th className="text-right">Not matched</th>
                <th className="text-right pr-3"></th>
              </tr>
            </thead>
            <tbody>
              {past.map((p) => (
                <tr key={p.id}>
                  <td className="text-xs">{p.when}</td>
                  <td>{p.clinic}</td>
                  <td className="text-xs text-slate-500">{p.fileName ?? "—"}</td>
                  <td className="text-right">{p.created}</td>
                  <td className="text-right">{p.updated}</td>
                  <td className="text-right">{p.unmatched}</td>
                  <td className="text-right pr-3">
                    {p.undone ? (
                      <span className="text-xs text-slate-400">Undone</span>
                    ) : (
                      <button className="btn-ghost text-xs px-2 py-1" onClick={() => void undo(p.id)}>
                        Undo
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
