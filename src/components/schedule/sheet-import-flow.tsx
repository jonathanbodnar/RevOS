"use client";

/**
 * One past-records importer on a clinic's Sheets tab (Consults Booked, Daily
 * Flash history, clinic notes export): pick the file, check the columns,
 * preview what will be added and what doesn't line up, then import. The file
 * stays in the browser; only normalized rows are sent. The match report gives
 * row numbers, so the sheet itself is where to look.
 */
import { useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { cellText, columnLetter, dataRows, guessHeaderRow, headersFor, type Sheet } from "@/lib/call-center/import";
import {
  guessSheetColumns,
  MAX_SHEET_ROWS,
  missingFields,
  normalizeSheetRows,
  REPORT_CODE_LABEL,
  SHEET_FIELDS,
  type ColumnPick,
  type SheetKind,
} from "@/lib/schedule/sheet-import";
import type { SheetImportResult } from "@/lib/schedule/sheet-import-server";
import { readSpreadsheetFile } from "@/components/call-center/read-spreadsheet";
import { trackSchedule } from "./track";

const SOURCES = [
  { value: "aesthetic_record", label: "Aesthetic Record" },
  { value: "zenoti", label: "Zenoti" },
  { value: "mindbody", label: "Mindbody" },
] as const;

export function SheetImportFlow({
  kind,
  clinicId,
  title,
  description,
  defaultSource,
}: {
  kind: SheetKind;
  clinicId: string;
  title: string;
  description: string;
  defaultSource?: string | null;
}) {
  const router = useRouter();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [fileName, setFileName] = useState<string | null>(null);
  const [sheets, setSheets] = useState<Sheet[]>([]);
  const [sheetIndex, setSheetIndex] = useState(0);
  const [headerRow, setHeaderRow] = useState(0);
  const [pick, setPick] = useState<ColumnPick>({});
  const [source, setSource] = useState(defaultSource && SOURCES.some((s) => s.value === defaultSource) ? defaultSource : "aesthetic_record");
  const [busy, setBusy] = useState<"preview" | "import" | null>(null);
  const [result, setResult] = useState<{ data: SheetImportResult; done: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const sheet = sheets[sheetIndex] ?? null;
  const headers = useMemo(() => (sheet ? headersFor(sheet.rows, headerRow) : []), [sheet, headerRow]);
  const data = useMemo(() => (sheet ? dataRows(sheet.rows, headerRow) : []), [sheet, headerRow]);
  const missing = missingFields(kind, pick);

  function reset(s: Sheet, hr: number) {
    setPick(guessSheetColumns(kind, headersFor(s.rows, hr)));
    setResult(null);
  }

  async function openFile(f: File) {
    setError(null);
    trackSchedule("ui.sheet_import.file_open", { target: kind, detail: f.name.split(".").pop()?.slice(0, 10) });
    try {
      const loaded = await readSpreadsheetFile(f);
      let best = 0;
      loaded.sheets.forEach((s, i) => {
        if (s.rows.length > loaded.sheets[best].rows.length) best = i;
      });
      const hr = guessHeaderRow(loaded.sheets[best].rows);
      setFileName(f.name);
      setSheets(loaded.sheets);
      setSheetIndex(best);
      setHeaderRow(hr);
      reset(loaded.sheets[best], hr);
    } catch (e) {
      const msg = e instanceof Error ? e.message : "This file couldn't be read.";
      setError(msg);
      trackSchedule("ui.sheet_import.error", { target: kind, detail: msg });
    }
  }

  async function run(dryRun: boolean) {
    if (!sheet || !fileName) return;
    const { rows, problems } = normalizeSheetRows(kind, data.slice(0, MAX_SHEET_ROWS), pick, headerRow + 2);
    setBusy(dryRun ? "preview" : "import");
    setError(null);
    const res = await fetch(`/api/call-center/${clinicId}/sheet-imports`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind, fileName, dryRun, rows, problems, ...(kind === "clinic_notes" ? { source } : {}) }),
    }).catch(() => null);
    const d = (res ? await res.json().catch(() => ({})) : {}) as { data?: SheetImportResult; error?: string };
    setBusy(null);
    if (!res?.ok || !d.data) {
      const msg = d.error || "Couldn't import. Try again.";
      setError(msg);
      trackSchedule("ui.sheet_import.error", { target: kind, detail: msg });
      return;
    }
    setResult({ data: d.data, done: !dryRun });
    if (!dryRun) router.refresh();
  }

  const counts = result?.data.report.reduce<Record<string, number>>((m, r) => ((m[r.code] = (m[r.code] ?? 0) + 1), m), {}) ?? {};

  return (
    <div className="card-pad space-y-4">
      <div>
        <h3 className="text-base font-semibold text-ink">{title}</h3>
        <p className="text-sm text-ink-muted mt-0.5">{description}</p>
      </div>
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
        <button type="button" className="btn-secondary" onClick={() => inputRef.current?.click()}>
          {fileName ? "Choose another file" : "Choose a file"}
        </button>
        {fileName && <span className="text-sm text-ink-muted">{fileName}</span>}
      </div>

      {sheet && (
        <>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            {sheets.length > 1 && (
              <label className="block">
                <span className="label">Sheet</span>
                <select
                  className="input"
                  value={sheetIndex}
                  onChange={(e) => {
                    const i = Number(e.target.value);
                    const hr = guessHeaderRow(sheets[i].rows);
                    setSheetIndex(i);
                    setHeaderRow(hr);
                    reset(sheets[i], hr);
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
            <label className="block">
              <span className="label">Titles are on row</span>
              <select
                className="input"
                value={headerRow}
                onChange={(e) => {
                  const hr = Number(e.target.value);
                  setHeaderRow(hr);
                  reset(sheet, hr);
                }}
              >
                {sheet.rows.slice(0, 25).map((r, i) => (
                  <option key={i} value={i}>
                    {i + 1}: {r.map((c) => cellText(c)).filter(Boolean).slice(0, 3).join(" · ").slice(0, 50) || "(empty)"}
                  </option>
                ))}
              </select>
            </label>
            {kind === "clinic_notes" && (
              <label className="block">
                <span className="label">Exported from</span>
                <select className="input" value={source} onChange={(e) => setSource(e.target.value)}>
                  {SOURCES.map((s) => (
                    <option key={s.value} value={s.value}>
                      {s.label}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            {SHEET_FIELDS[kind].map((f) => (
              <label key={f.key} className="block">
                <span className="label">
                  {f.label}
                  {f.required ? " *" : ""}
                </span>
                <select
                  className="input"
                  value={pick[f.key] ?? ""}
                  onChange={(e) => {
                    const next = { ...pick };
                    if (e.target.value === "") delete next[f.key];
                    else next[f.key] = Number(e.target.value);
                    setPick(next);
                    setResult(null);
                  }}
                >
                  <option value="">Not in this file</option>
                  {headers.map((h, i) => (
                    <option key={i} value={i}>
                      {columnLetter(i)} · {h || "(no title)"}
                    </option>
                  ))}
                </select>
                {f.help && <span className="block text-xs text-ink-subtle mt-1">{f.help}</span>}
              </label>
            ))}
          </div>
          {missing.length > 0 && <p className="text-sm text-amber-700">Still needed: {missing.join(", ")}.</p>}
          <div className="flex gap-2">
            <button type="button" className="btn-secondary" disabled={missing.length > 0 || !!busy} onClick={() => run(true)}>
              {busy === "preview" ? "Checking…" : "Preview"}
            </button>
            <button
              type="button"
              className="btn-primary"
              disabled={missing.length > 0 || !result || result.done || !!busy}
              onClick={() => run(false)}
            >
              {busy === "import" ? "Importing…" : result && !result.done ? `Import ${result.data.created.toLocaleString("en-US")}` : "Import"}
            </button>
          </div>
          <p className="text-xs text-ink-subtle">
            {data.length.toLocaleString("en-US")} rows below the titles{data.length > MAX_SHEET_ROWS ? `; the first ${MAX_SHEET_ROWS.toLocaleString("en-US")} are imported` : ""}.
          </p>
        </>
      )}

      {error && <div className="text-sm text-red-600 bg-red-50 border border-red-100 rounded-md px-3 py-2">{error}</div>}

      {result && (
        <div className="rounded-md border border-line p-3 space-y-2">
          <p className="text-sm font-medium text-ink">
            {result.done ? "Imported" : "Preview: nothing saved yet"}: {result.data.created.toLocaleString("en-US")} to add,{" "}
            {result.data.skipped.toLocaleString("en-US")} skipped, {result.data.flagged.toLocaleString("en-US")} to look at.
          </p>
          {result.data.closeRatios && result.data.closeRatios.length > 0 && (
            <p className="text-sm text-ink-muted">
              Close ratio:{" "}
              {result.data.closeRatios.map((c) => `${c.implementor} ${c.ratio ?? 0}% (${c.sold} of ${c.consults})`).join(", ")}
            </p>
          )}
          {Object.keys(counts).length > 0 && (
            <ul className="text-sm text-ink-muted list-disc pl-5">
              {Object.entries(counts).map(([code, n]) => (
                <li key={code}>
                  {REPORT_CODE_LABEL[code] ?? code}: {n} (rows{" "}
                  {result.data.report
                    .filter((r) => r.code === code)
                    .slice(0, 12)
                    .map((r) => r.row)
                    .join(", ")}
                  {n > 12 ? ", …" : ""})
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
