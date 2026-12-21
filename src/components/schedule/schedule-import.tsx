"use client";

/**
 * Import the team's schedule sheet: pick the file, check what each column is
 * (the date, a clinic, a person's own column for days off, the day's notes,
 * or nothing), preview, then import. Lines already on the schedule are
 * skipped, so importing an updated sheet again only adds what's new. Each
 * import can be undone. The sheet holds staff names only, no patient data.
 */
import { useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { cellText, guessHeaderRow, headersFor, columnLetter, type Sheet } from "@/lib/call-center/import";
import { formatDateTime, formatDay } from "@/lib/call-center/time";
import { REPORT_CODE_LABEL } from "@/lib/schedule/sheet-import";
import { guessColumnRoles, SCHEDULE_TIMEZONE, type ColumnRole, type Person } from "@/lib/schedule/team";
import type { ScheduleImportResult } from "@/lib/schedule/team-server";
import type { SheetImportView } from "@/lib/schedule/sheet-import-server";
import { readSpreadsheetFile } from "@/components/call-center/read-spreadsheet";
import { trackSchedule } from "./track";

type Clinic = { id: string; name: string };
const MAX_ROWS = 3000;
const MAX_COLS = 60;

function roleValue(r: ColumnRole): string {
  if (r.role === "clinic") return `clinic:${r.clinicId}`;
  if (r.role === "person") return `person:${r.personKey}`;
  return r.role;
}

function parseRole(v: string): ColumnRole {
  if (v.startsWith("clinic:")) return { role: "clinic", clinicId: v.slice(7) };
  if (v.startsWith("person:")) return { role: "person", personKey: v.slice(7) };
  if (v === "date" || v === "notes") return { role: v };
  return { role: "ignore" };
}

export function ScheduleImport({ clinics, people, history }: { clinics: Clinic[]; people: Person[]; history: SheetImportView[] }) {
  const router = useRouter();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [fileName, setFileName] = useState<string | null>(null);
  const [sheets, setSheets] = useState<Sheet[]>([]);
  const [sheetIndex, setSheetIndex] = useState(0);
  const [headerRow, setHeaderRow] = useState(0);
  const [roles, setRoles] = useState<ColumnRole[]>([]);
  const [busy, setBusy] = useState<"preview" | "import" | null>(null);
  const [preview, setPreview] = useState<ScheduleImportResult | null>(null);
  const [done, setDone] = useState<ScheduleImportResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  const sheet = sheets[sheetIndex] ?? null;
  const headers = useMemo(() => (sheet ? headersFor(sheet.rows, headerRow).slice(0, MAX_COLS) : []), [sheet, headerRow]);

  function guess(s: Sheet, hr: number) {
    const hs = headersFor(s.rows, hr).slice(0, MAX_COLS);
    setRoles(guessColumnRoles(hs, s.rows.slice(hr + 1), clinics, people));
    setPreview(null);
    setDone(null);
  }

  async function openFile(f: File) {
    setError(null);
    trackSchedule("ui.schedule_import.file_open", { detail: f.name.split(".").pop()?.slice(0, 10) });
    try {
      const loaded = await readSpreadsheetFile(f);
      const hr = guessHeaderRow(loaded.sheets[0].rows);
      setFileName(f.name);
      setSheets(loaded.sheets);
      setSheetIndex(0);
      setHeaderRow(hr);
      guess(loaded.sheets[0], hr);
    } catch (e) {
      const msg = e instanceof Error ? e.message : "This file couldn't be read.";
      setError(msg);
      trackSchedule("ui.schedule_import.error", { target: "read", detail: msg });
    }
  }

  /** The grid as sent: dates as their written day, checkboxes kept, everything else as text. */
  function grid() {
    return (sheet?.rows ?? []).slice(0, MAX_ROWS).map((r) =>
      r.slice(0, MAX_COLS).map((c) => (typeof c === "boolean" ? c : c === null || c === undefined || c === "" ? null : cellText(c).slice(0, 300))),
    );
  }

  async function run(dryRun: boolean) {
    if (!sheet || !fileName) return;
    setBusy(dryRun ? "preview" : "import");
    setError(null);
    const res = await fetch("/api/schedule/import", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fileName, headerRow, rows: grid(), roles, dryRun }),
    }).catch(() => null);
    const d = (res ? await res.json().catch(() => ({})) : {}) as { data?: ScheduleImportResult; error?: string };
    setBusy(null);
    if (!res?.ok || !d.data) {
      const msg = d.error || "Couldn't read the schedule. Try again.";
      setError(msg);
      trackSchedule("ui.schedule_import.error", { target: dryRun ? "preview" : "import", detail: msg });
      return;
    }
    if (dryRun) setPreview(d.data);
    else {
      setDone(d.data);
      setPreview(null);
      router.refresh();
    }
  }

  async function undo(id: string) {
    if (!confirm("Undo this import? The lines it added come off the schedule. Lines added by hand stay.")) return;
    const res = await fetch(`/api/schedule/imports/${id}/undo`, { method: "POST" }).catch(() => null);
    if (!res?.ok) {
      const d = (res ? await res.json().catch(() => ({})) : {}) as { error?: string };
      setError(d.error || "Couldn't undo it. Try again.");
      trackSchedule("ui.schedule_import.error", { target: "undo", detail: d.error });
      return;
    }
    router.refresh();
  }

  const hasDate = roles.some((r) => r.role === "date");
  const result = done ?? preview;

  return (
    <div className="space-y-6">
      <div className="card-pad space-y-3">
        <input
          ref={inputRef}
          type="file"
          accept=".xlsx,.csv,.tsv,.txt"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void openFile(f);
            e.target.value = "";
          }}
        />
        <div className="flex flex-wrap items-center gap-3">
          <button type="button" className="btn-primary" onClick={() => inputRef.current?.click()}>
            {fileName ? "Choose another file" : "Choose the schedule file"}
          </button>
          {fileName && <span className="text-sm text-ink-muted">{fileName}</span>}
        </div>
        <p className="text-xs text-ink-subtle">
          In Google Sheets: File, Download, Microsoft Excel (.xlsx). The file is read in your browser.
        </p>
        {sheets.length > 1 && (
          <label className="block max-w-xs">
            <span className="label">Sheet</span>
            <select
              className="input"
              value={sheetIndex}
              onChange={(e) => {
                const i = Number(e.target.value);
                const hr = guessHeaderRow(sheets[i].rows);
                setSheetIndex(i);
                setHeaderRow(hr);
                guess(sheets[i], hr);
              }}
            >
              {sheets.map((s, i) => (
                <option key={s.name} value={i}>
                  {s.name}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>

      {sheet && (
        <div className="card-pad space-y-3">
          <h3 className="text-base font-semibold text-ink">What each column is</h3>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            {headers.map((h, i) => (
              <label key={i} className="block">
                <span className="label">
                  {columnLetter(i)} · {h || "(no title)"}
                </span>
                <select
                  className="input"
                  value={roles[i] ? roleValue(roles[i]) : "ignore"}
                  onChange={(e) => {
                    const next = roles.slice();
                    next[i] = parseRole(e.target.value);
                    setRoles(next);
                    setPreview(null);
                  }}
                >
                  <option value="ignore">Skip this column</option>
                  <option value="date">The date</option>
                  <option value="notes">The day&apos;s notes (not at a clinic)</option>
                  <optgroup label="A clinic">
                    {clinics.map((c) => (
                      <option key={c.id} value={`clinic:${c.id}`}>
                        {c.name}
                      </option>
                    ))}
                  </optgroup>
                  <optgroup label="A person's own column (days off)">
                    {people.map((p) => (
                      <option key={p.key} value={`person:${p.key}`}>
                        {p.name}
                      </option>
                    ))}
                  </optgroup>
                </select>
              </label>
            ))}
          </div>
          {!hasDate && <p className="text-sm text-amber-700">Pick the column with the dates.</p>}
          <div className="flex gap-2">
            <button type="button" className="btn-secondary" disabled={!hasDate || !!busy} onClick={() => run(true)}>
              {busy === "preview" ? "Checking…" : "Preview"}
            </button>
            <button type="button" className="btn-primary" disabled={!hasDate || !preview || !!busy} onClick={() => run(false)}>
              {busy === "import" ? "Importing…" : preview ? `Import ${preview.created.toLocaleString("en-US")} lines` : "Import"}
            </button>
          </div>
        </div>
      )}

      {error && <div className="text-sm text-red-600 bg-red-50 border border-red-100 rounded-md px-3 py-2">{error}</div>}

      {result && (
        <div className="card-pad space-y-3">
          <h3 className="text-base font-semibold text-ink">{done ? "Imported" : "Preview: nothing saved yet"}</h3>
          <p className="text-sm text-ink-muted">
            {result.days.first ? `${formatDay(result.days.first)} to ${formatDay(result.days.last!)}. ` : ""}
            {result.lines.toLocaleString("en-US")} lines: {result.created.toLocaleString("en-US")} {done ? "added" : "to add"},{" "}
            {result.already.toLocaleString("en-US")} already on the schedule.
            {result.handSet ? ` ${result.handSet.toLocaleString("en-US")} skipped: those implementors' days were set on their calendars.` : ""} At a clinic {result.byKind.on_site}, remote {result.byKind.remote}, out{" "}
            {result.byKind.out}, notes {result.byKind.note}.
          </p>
          {result.matched.length > 0 && (
            <p className="text-sm text-ink-muted">Matched: {result.matched.map((m) => `${m.name} (${m.lines})`).join(", ")}.</p>
          )}
          {result.unknown.length > 0 && (
            <div>
              <p className="text-sm font-medium text-ink">Not matched to anyone in RevOS (kept as notes):</p>
              <ul className="text-sm text-ink-muted list-disc pl-5">
                {result.unknown.map((u) => (
                  <li key={u.text}>
                    {u.text} ({u.count})
                  </li>
                ))}
              </ul>
              <p className="text-xs text-ink-subtle mt-1">If one of these is a person, add their login (or implementor) and import again.</p>
            </div>
          )}
          {result.problems.filter((p) => p.code !== "unknown_name").length > 0 && (
            <ul className="text-xs text-ink-subtle list-disc pl-5">
              {result.problems
                .filter((p) => p.code !== "unknown_name")
                .slice(0, 30)
                .map((p) => (
                  <li key={`${p.row}-${p.code}`}>
                    Row {p.row}: {REPORT_CODE_LABEL[p.code] ?? p.code}
                  </li>
                ))}
            </ul>
          )}
        </div>
      )}

      <div className="space-y-2">
        <h3 className="text-base font-semibold text-ink">Past imports</h3>
        {history.length === 0 ? (
          <div className="card-pad text-sm text-ink-muted">No imports yet.</div>
        ) : (
          <div className="card overflow-x-auto">
            <table className="table text-sm">
              <thead>
                <tr>
                  <th>When</th>
                  <th>File</th>
                  <th>By</th>
                  <th className="text-right">Added</th>
                  <th className="text-right">Already there</th>
                  <th className="text-right">Not matched</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {history.map((h) => (
                  <tr key={h.id}>
                    <td className="whitespace-nowrap text-xs text-ink-muted">{formatDateTime(h.createdAt, SCHEDULE_TIMEZONE)}</td>
                    <td className="max-w-[14rem] truncate">{h.fileName}</td>
                    <td className="text-xs text-ink-muted">{h.byName ?? ""}</td>
                    <td className="text-right tabular-nums">{h.created}</td>
                    <td className="text-right tabular-nums">{h.skipped}</td>
                    <td className="text-right tabular-nums">{h.flagged}</td>
                    <td className="text-right">
                      {h.status === "undone" ? (
                        <span className="badge-slate">Undone</span>
                      ) : (
                        <button type="button" className="btn-link text-xs" onClick={() => undo(h.id)}>
                          Undo
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
