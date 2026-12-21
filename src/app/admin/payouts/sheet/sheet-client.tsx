"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { trackEvent } from "@/components/track";
import { formatMoneyCents } from "@/lib/format";
import { cleanValue, COLUMN_TYPES, type ColumnType, type SheetColumn } from "@/lib/payouts/sheet";
import type { SheetData, SheetRow } from "@/lib/payouts/sheet-server";

/** RevOS's own columns: read-only, from the payments. */
const FIXED: { key: keyof SheetRow; label: string; money?: boolean }[] = [
  { key: "day", label: "Date" },
  { key: "customerName", label: "Patient" },
  { key: "description", label: "What" },
  { key: "grossCents", label: "Collected", money: true },
  { key: "clinicShareCents", label: "Clinic share", money: true },
  { key: "revosShareCents", label: "RevOS share", money: true },
  { key: "implementorFeeCents", label: "Implementor fee", money: true },
  { key: "collectedByClinicCents", label: "Clinic collected", money: true },
  { key: "deductionCents", label: "Deductions", money: true },
  { key: "netCents", label: "Net to clinic", money: true },
];
const TYPE_LABEL: Record<ColumnType, string> = { text: "Text", number: "Number", money: "Money", date: "Date", checkbox: "Checkbox", select: "Dropdown" };

const shown = (col: SheetColumn, v: string | undefined): string => {
  if (v === undefined || v === "") return "";
  if (col.type === "money") return formatMoneyCents(Number(v));
  if (col.type === "checkbox") return v === "true" ? "✓" : "";
  return v;
};
/** What the editor starts with (money as dollars). */
const editable = (col: SheetColumn, v: string | undefined): string => (v === undefined ? "" : col.type === "money" ? (Number(v) / 100).toFixed(2) : v);

type Pos = { r: number; c: number };
/** An edit belongs to a row and a column, not a position: a reload that adds a payment above doesn't move it. */
type Editing = { rowKey: string; colId: string; value: string };

/**
 * The payouts sheet grid. Arrow keys, Tab and Enter move; typing or Enter
 * edits a cell of your own columns; Escape cancels; Delete clears; copy and
 * paste work on the selected cell. Grey cells are RevOS's and don't change.
 */
export function SheetClient(props: { clinics: { id: string; name: string }[]; clinicId: string; month: string }) {
  const router = useRouter();
  const [data, setData] = useState<SheetData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [sel, setSel] = useState<Pos | null>(null);
  const [editing, setEditingState] = useState<Editing | null>(null);
  // The edit as it stands, read by Enter, Tab, Escape and blur: whichever comes first ends it, and only once.
  const editRef = useRef<Editing | null>(null);
  const setEditing = (e: Editing | null) => {
    editRef.current = e;
    setEditingState(e);
  };
  const loadSeq = useRef(0);
  const [panel, setPanel] = useState<"column" | "row" | null>(null);
  const gridRef = useRef<HTMLDivElement | null>(null);

  const load = useCallback(async () => {
    // Only the latest load counts (an older one finishing late would show old values).
    const seq = ++loadSeq.current;
    setLoading(true);
    try {
      const res = await fetch(`/api/admin/payouts/sheet?clinicId=${encodeURIComponent(props.clinicId)}&month=${props.month}`);
      const d = (await res.json().catch(() => ({}))) as { data?: SheetData; error?: string };
      if (!res.ok || !d.data) throw new Error(d.error || `Couldn't load (${res.status})`);
      if (seq === loadSeq.current) setData(d.data);
    } catch (e) {
      if (seq !== loadSeq.current) return;
      const msg = e instanceof Error ? e.message : "Couldn't load.";
      setError(msg);
      trackEvent("ui.payout_sheet.error", { detail: `load:${msg}` });
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, [props.clinicId, props.month]);

  useEffect(() => {
    void load();
  }, [load]);

  const cols = data?.columns ?? [];
  const rows = data?.rows ?? [];
  const width = FIXED.length + cols.length;
  const locked = useMemo(() => new Set(data?.lockedCells ?? []), [data]);
  const colAt = (c: number) => (c >= FIXED.length ? cols[c - FIXED.length] : null);
  const isLocked = (row: SheetRow, col: SheetColumn) => !row.editable || (col.type === "money" && col.effect !== "none" && locked.has(`cell:${col.id}:${row.rowKey}`));
  const valueOf = (row: SheetRow, col: SheetColumn) => data?.cells[col.id]?.[row.rowKey];

  async function save(row: SheetRow, col: SheetColumn, raw: string | null) {
    let value: string | null;
    try {
      value = cleanValue(col, raw);
    } catch (e) {
      setError(e instanceof Error ? e.message : "That isn't right for this column.");
      trackEvent("ui.payout_sheet.error", { detail: `invalid:${col.type}` });
      return;
    }
    setData((d) => {
      if (!d) return d;
      const cells = { ...d.cells, [col.id]: { ...(d.cells[col.id] ?? {}) } };
      if (value === null) delete cells[col.id][row.rowKey];
      else cells[col.id][row.rowKey] = value;
      return { ...d, cells };
    });
    trackEvent("ui.payout_sheet.cell_edit", { detail: `${col.type}${value === null ? ":clear" : ""}` });
    // A reload already on its way has the old value: it's dropped, and one after the save shows the server's.
    loadSeq.current++;
    const res = await fetch("/api/admin/payouts/sheet/cells", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ columnId: col.id, rowKey: row.rowKey, clinicId: props.clinicId, value: raw }),
    }).catch(() => null);
    const d = (res ? await res.json().catch(() => ({})) : {}) as { error?: string };
    if (!res?.ok) {
      const msg = d.error || "Couldn't save. Reloading.";
      setError(msg);
      trackEvent("ui.payout_sheet.error", { detail: `cell:${msg}` });
    }
    void load();
  }

  function startEdit(pos: Pos, initial?: string) {
    const col = colAt(pos.c);
    const row = rows[pos.r];
    if (!col || !row || isLocked(row, col)) return;
    if (col.type === "checkbox") {
      void save(row, col, valueOf(row, col) === "true" ? "false" : "true");
      return;
    }
    setEditing({ rowKey: row.rowKey, colId: col.id, value: initial ?? editable(col, valueOf(row, col)) });
  }

  /** End the edit and save it (once, whichever of Enter, Tab or leaving the cell came first). */
  function commit(move: Pos | null) {
    const e = editRef.current;
    if (!e) return;
    setEditing(null);
    const col = cols.find((c) => c.id === e.colId);
    const row = rows.find((r) => r.rowKey === e.rowKey);
    if (col && row && e.value !== editable(col, valueOf(row, col))) void save(row, col, e.value);
    if (move) setSel(move);
    gridRef.current?.focus();
  }

  /** Escape: nothing is saved. */
  function cancel() {
    const e = editRef.current;
    if (!e) return;
    setEditing(null);
    trackEvent("ui.payout_sheet.dismiss", { detail: "edit" });
    gridRef.current?.focus();
  }

  function onKey(e: React.KeyboardEvent) {
    if (editing || !sel || !rows.length) return;
    const clamp = (p: Pos): Pos => ({ r: Math.max(0, Math.min(rows.length - 1, p.r)), c: Math.max(0, Math.min(width - 1, p.c)) });
    const col = colAt(sel.c);
    const row = rows[sel.r];
    if (e.key === "ArrowDown") setSel(clamp({ r: sel.r + 1, c: sel.c }));
    else if (e.key === "ArrowUp") setSel(clamp({ r: sel.r - 1, c: sel.c }));
    else if (e.key === "ArrowRight" || (e.key === "Tab" && !e.shiftKey)) setSel(clamp({ r: sel.r, c: sel.c + 1 }));
    else if (e.key === "ArrowLeft" || (e.key === "Tab" && e.shiftKey)) setSel(clamp({ r: sel.r, c: sel.c - 1 }));
    else if (e.key === "Enter" || e.key === "F2") startEdit(sel);
    else if ((e.key === "Delete" || e.key === "Backspace") && col && row && !isLocked(row, col)) void save(row, col, null);
    else if (e.key === " " && col?.type === "checkbox") startEdit(sel);
    else if ((e.metaKey || e.ctrlKey) && e.key === "c") {
      const text = col ? editable(col, valueOf(row, col)) : String(row[FIXED[sel.c].key] ?? "");
      void navigator.clipboard?.writeText(FIXED[sel.c]?.money && !col ? (Number(text) / 100).toFixed(2) : text);
      trackEvent("ui.payout_sheet.copy");
      return;
    } else if ((e.metaKey || e.ctrlKey) && e.key === "v" && col && row && !isLocked(row, col)) {
      void navigator.clipboard?.readText().then((t) => {
        trackEvent("ui.payout_sheet.paste", { detail: col.type });
        void save(row, col, t.trim());
      });
      return;
    } else if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && col && (col.type === "text" || col.type === "number" || col.type === "money")) startEdit(sel, e.key);
    else return;
    e.preventDefault();
  }

  async function columnAction(col: SheetColumn, action: "rename" | "reports" | "remove") {
    let req: RequestInit | null = null;
    if (action === "rename") {
      const label = window.prompt("Column name", col.label)?.trim();
      if (!label || label === col.label) return trackEvent("ui.payout_sheet.dismiss", { detail: "column:rename" });
      req = { method: "PATCH", body: JSON.stringify({ label }) };
    } else if (action === "reports") {
      req = { method: "PATCH", body: JSON.stringify({ inReports: !col.inReports }) };
    } else {
      const note = col.effect !== "none" ? " Values a settled payout run already paid stay paid; any not paid yet stop counting." : "";
      if (!window.confirm(`Remove "${col.label}"?${note}`)) return trackEvent("ui.payout_sheet.dismiss", { detail: "column:remove" });
      req = { method: "DELETE" };
    }
    trackEvent("ui.payout_sheet.column", { detail: action === "reports" ? (col.inReports ? "reports_off" : "reports_on") : action });
    const res = await fetch(`/api/admin/payouts/sheet/columns/${col.id}`, { ...req, headers: { "Content-Type": "application/json" } }).catch(() => null);
    if (!res?.ok) {
      const d = (res ? await res.json().catch(() => ({})) : {}) as { error?: string };
      setError(d.error || "Couldn't change the column.");
      trackEvent("ui.payout_sheet.error", { detail: `column:${action}` });
    }
    void load();
  }

  async function rowAction(row: SheetRow, action: "edit" | "delete") {
    if (!row.adjustmentId) return;
    let req: RequestInit;
    if (action === "delete") {
      if (!window.confirm(`Remove the row "${row.description ?? ""}" and any values in your columns on it?`)) return trackEvent("ui.payout_sheet.dismiss", { detail: "row:delete" });
      req = { method: "DELETE" };
    } else {
      const amount = window.prompt("Amount (+ owed to the clinic, − owed by it)", (row.netCents / 100).toFixed(2));
      if (amount === null) return trackEvent("ui.payout_sheet.dismiss", { detail: "row:edit" });
      const cents = Math.round(Number(amount.replace(/[$,\s−]/g, (m) => (m === "−" ? "-" : ""))) * 100);
      if (!Number.isFinite(cents) || cents === 0) {
        trackEvent("ui.payout_sheet.error", { detail: "invalid:row_amount" });
        return setError("Enter an amount.");
      }
      const description = window.prompt("What it's for", row.description ?? "")?.trim();
      if (!description) return trackEvent("ui.payout_sheet.dismiss", { detail: "row:edit" });
      req = { method: "PATCH", body: JSON.stringify({ amountCents: cents, description }) };
    }
    trackEvent("ui.payout_sheet.row", { detail: action });
    const res = await fetch(`/api/admin/payouts/sheet/rows/${row.adjustmentId}`, { ...req, headers: { "Content-Type": "application/json" } }).catch(() => null);
    if (!res?.ok) {
      const d = (res ? await res.json().catch(() => ({})) : {}) as { error?: string };
      setError(d.error || "Couldn't change the row.");
      trackEvent("ui.payout_sheet.error", { detail: `row:${action}` });
    }
    void load();
  }

  const totals = useMemo(() => {
    const out: Record<string, number> = {};
    for (const f of FIXED) if (f.money) out[f.key] = rows.reduce((s, r) => s + Number(r[f.key] ?? 0), 0);
    for (const c of cols) {
      if (c.type !== "money" && c.type !== "number" && c.type !== "checkbox") continue;
      out[c.id] = rows.reduce((s, r) => {
        const v = data?.cells[c.id]?.[r.rowKey];
        return s + (c.type === "checkbox" ? (v === "true" ? 1 : 0) : Number(v ?? 0));
      }, 0);
    }
    return out;
  }, [rows, cols, data]);

  const togglePanel = (which: "column" | "row") => {
    trackEvent(panel === which ? "ui.payout_sheet.dismiss" : "ui.payout_sheet.open", { detail: `${which}_form` });
    setPanel(panel === which ? null : which);
  };

  const go = (q: { clinicId?: string; month?: string }) => {
    trackEvent("ui.payout_sheet.pick", { detail: q.clinicId ? "clinic" : "month" });
    router.push(`/admin/payouts/sheet?clinicId=${encodeURIComponent(q.clinicId ?? props.clinicId)}&month=${q.month ?? props.month}`);
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-end gap-2">
        <label className="text-sm">
          Clinic{" "}
          <select className="input ml-1" value={props.clinicId} onChange={(e) => go({ clinicId: e.target.value })}>
            {props.clinics.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </label>
        <label className="text-sm">
          Month <input type="month" className="input ml-1" value={props.month} onChange={(e) => e.target.value && go({ month: e.target.value })} />
        </label>
        <button className="btn-secondary" onClick={() => togglePanel("column")}>
          + Column
        </button>
        <button className="btn-secondary" onClick={() => togglePanel("row")}>
          + Row
        </button>
        {data && (
          <span className="ml-auto text-sm text-slate-600">
            Net to the clinic this month: <b>{formatMoneyCents(data.totals.netCents)}</b>
            {data.totals.sheetAdjustmentsCents ? ` (with ${formatMoneyCents(data.totals.sheetAdjustmentsCents)} from your columns)` : ""}
          </span>
        )}
      </div>
      {panel === "column" && <ColumnForm onDone={() => { setPanel(null); void load(); }} onError={setError} />}
      {panel === "row" && <RowForm clinicId={props.clinicId} month={props.month} onDone={() => { setPanel(null); void load(); }} onError={setError} />}
      {error && (
        <div className="rounded border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">
          {error}{" "}
          <button className="underline" onClick={() => setError(null)}>
            OK
          </button>
        </div>
      )}
      {loading && !data ? (
        <p className="text-sm text-slate-500">Loading…</p>
      ) : (
        <div ref={gridRef} tabIndex={0} onKeyDown={onKey} className="max-h-[70vh] overflow-auto rounded border border-slate-200 outline-none focus:ring-2 focus:ring-indigo-200">
          <table className="min-w-full border-collapse text-xs">
            <thead className="sticky top-0 z-10 bg-slate-100">
              <tr>
                {FIXED.map((f) => (
                  <th key={f.key} className="whitespace-nowrap border-b border-r border-slate-200 px-2 py-1 text-left font-medium text-slate-600">
                    {f.label}
                  </th>
                ))}
                {cols.map((c) => (
                  <th key={c.id} className="relative whitespace-nowrap border-b border-r border-slate-200 bg-indigo-50 px-2 py-1 text-left font-medium text-indigo-900">
                    <span title={`${TYPE_LABEL[c.type]}${c.effect !== "none" ? (c.effect === "add" ? ", adds to the clinic's due" : ", takes from the clinic's due") : ""}${c.inReports ? ", in Reports" : ""}`}>
                      {c.label}
                      {c.effect === "add" ? " (+due)" : c.effect === "subtract" ? " (−due)" : ""}
                      {c.inReports ? " ◆" : ""}
                    </span>
                    <details className="inline-block ml-1" onToggle={(e) => (e.currentTarget as HTMLDetailsElement).open && trackEvent("ui.payout_sheet.open", { detail: "column_menu" })}>
                      <summary className="cursor-pointer list-none text-indigo-500">⋯</summary>
                      <div className="absolute z-20 mt-1 rounded border border-slate-200 bg-white p-1 text-left shadow">
                        <button className="block w-full px-2 py-1 text-left hover:bg-slate-50" onClick={() => void columnAction(c, "rename")}>
                          Rename
                        </button>
                        <button className="block w-full px-2 py-1 text-left hover:bg-slate-50" onClick={() => void columnAction(c, "reports")}>
                          {c.inReports ? "Hide from Reports" : "Show in Reports"}
                        </button>
                        <button className="block w-full px-2 py-1 text-left text-red-600 hover:bg-red-50" onClick={() => void columnAction(c, "remove")}>
                          Remove
                        </button>
                      </div>
                    </details>
                  </th>
                ))}
                <th className="border-b border-slate-200 px-2 py-1" />
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 && (
                <tr>
                  <td colSpan={width + 1} className="px-3 py-6 text-center text-slate-500">
                    No payments this month.
                  </td>
                </tr>
              )}
              {rows.map((row, r) => (
                <tr key={row.lineKey} className={row.adjustmentId ? "bg-amber-50/40" : ""}>
                  {FIXED.map((f, c) => {
                    const v = row[f.key];
                    const on = sel?.r === r && sel.c === c;
                    return (
                      <td
                        key={f.key}
                        onClick={() => setSel({ r, c })}
                        className={`whitespace-nowrap border-b border-r border-slate-100 bg-slate-50 px-2 py-1 text-slate-700 ${f.money ? "text-right tabular-nums" : ""} ${on ? "outline outline-2 outline-indigo-400" : ""}`}
                      >
                        {f.money ? formatMoneyCents(Number(v ?? 0)) : String(v ?? "")}
                      </td>
                    );
                  })}
                  {cols.map((col, i) => {
                    const c = FIXED.length + i;
                    const on = sel?.r === r && sel.c === c;
                    const lock = isLocked(row, col);
                    const isEditing = editing?.rowKey === row.rowKey && editing.colId === col.id;
                    return (
                      <td
                        key={col.id}
                        onClick={() => setSel({ r, c })}
                        onDoubleClick={() => startEdit({ r, c })}
                        title={!row.editable ? "Refund, commission and fee lines don't take values (they're worked out again each run)." : lock ? "A settled payout run already paid this. Add a row for any change." : undefined}
                        className={`min-w-[90px] whitespace-nowrap border-b border-r border-slate-100 px-2 py-1 ${col.type === "money" || col.type === "number" ? "text-right tabular-nums" : ""} ${on ? "outline outline-2 outline-indigo-400" : ""} ${!row.editable ? "bg-slate-50" : ""} ${lock ? "text-slate-400" : "text-slate-900"}`}
                      >
                        {isEditing ? (
                          col.type === "select" ? (
                            <select
                              autoFocus
                              className="w-full text-xs"
                              value={editing.value}
                              onChange={(e) => setEditing({ ...editing, value: e.target.value })}
                              onBlur={() => commit(null)}
                              onKeyDown={(e) => {
                                if (e.key === "Enter") {
                                  e.preventDefault();
                                  commit({ r: Math.min(rows.length - 1, r + 1), c });
                                } else if (e.key === "Escape") {
                                  e.preventDefault();
                                  cancel();
                                }
                              }}
                            >
                              <option value="" />
                              {col.options.map((o) => (
                                <option key={o}>{o}</option>
                              ))}
                            </select>
                          ) : (
                            <input
                              autoFocus
                              type={col.type === "date" ? "date" : "text"}
                              inputMode={col.type === "money" || col.type === "number" ? "decimal" : undefined}
                              className="w-full border-0 bg-white p-0 text-xs outline-none"
                              value={editing.value}
                              onChange={(e) => setEditing({ ...editing, value: e.target.value })}
                              onBlur={() => commit(null)}
                              onKeyDown={(e) => {
                                if (e.key === "Enter") {
                                  e.preventDefault();
                                  commit({ r: Math.min(rows.length - 1, r + 1), c });
                                } else if (e.key === "Tab") {
                                  e.preventDefault();
                                  commit({ r, c: Math.min(width - 1, c + (e.shiftKey ? -1 : 1)) });
                                } else if (e.key === "Escape") {
                                  e.preventDefault();
                                  cancel();
                                }
                              }}
                            />
                          )
                        ) : (
                          <>
                            {lock && row.editable ? "🔒 " : ""}
                            {shown(col, valueOf(row, col))}
                          </>
                        )}
                      </td>
                    );
                  })}
                  <td className="whitespace-nowrap border-b border-slate-100 px-2 py-1">
                    {row.adjustmentId && !row.settled && (
                      <>
                        <button className="text-indigo-600 underline" onClick={() => void rowAction(row, "edit")}>
                          Edit
                        </button>{" "}
                        <button className="text-red-600 underline" onClick={() => void rowAction(row, "delete")}>
                          Remove
                        </button>
                      </>
                    )}
                    {row.settled && <span className="text-slate-400">paid</span>}
                  </td>
                </tr>
              ))}
            </tbody>
            {rows.length > 0 && (
              <tfoot className="sticky bottom-0 bg-white">
                <tr className="font-semibold">
                  {FIXED.map((f, i) => (
                    <td key={f.key} className={`border-t border-slate-300 px-2 py-1 ${f.money ? "text-right tabular-nums" : ""}`}>
                      {i === 0 ? "Total" : f.money ? formatMoneyCents(totals[f.key] ?? 0) : ""}
                    </td>
                  ))}
                  {cols.map((c) => (
                    <td key={c.id} className="border-t border-slate-300 px-2 py-1 text-right tabular-nums">
                      {c.id in totals ? (c.type === "money" ? formatMoneyCents(totals[c.id]) : totals[c.id].toLocaleString("en-US")) : ""}
                    </td>
                  ))}
                  <td className="border-t border-slate-300" />
                </tr>
              </tfoot>
            )}
          </table>
        </div>
      )}
      <p className="text-xs text-slate-500">
        Click a cell, then type or press Enter to edit (your columns, on payments and rows you added). Arrows, Tab and Enter move; Esc cancels; Delete clears;
        Ctrl/⌘+C and V copy and paste. 🔒: a settled payout run already paid it. ◆: shown in Reports.
      </p>
    </div>
  );
}

function ColumnForm({ onDone, onError }: { onDone: () => void; onError: (m: string) => void }) {
  const [label, setLabel] = useState("");
  const [type, setType] = useState<ColumnType>("text");
  const [options, setOptions] = useState("");
  const [effect, setEffect] = useState<"none" | "add" | "subtract">("none");
  const [inReports, setInReports] = useState(false);
  const [busy, setBusy] = useState(false);
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    trackEvent("ui.payout_sheet.column", { detail: `add:${type}${type === "money" ? `:${effect}` : ""}` });
    const res = await fetch("/api/admin/payouts/sheet/columns", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ label, type, options: type === "select" ? options.split(",").map((o) => o.trim()).filter(Boolean) : undefined, effect: type === "money" ? effect : "none", inReports }),
    }).catch(() => null);
    setBusy(false);
    if (!res?.ok) {
      const d = (res ? await res.json().catch(() => ({})) : {}) as { error?: string };
      onError(d.error || "Couldn't add the column.");
      trackEvent("ui.payout_sheet.error", { detail: "column:add" });
      return;
    }
    onDone();
  }
  return (
    <form onSubmit={submit} className="card-pad flex flex-wrap items-end gap-2 text-sm">
      <label>
        Name <input className="input ml-1" required maxLength={60} value={label} onChange={(e) => setLabel(e.target.value)} />
      </label>
      <label>
        Type{" "}
        <select className="input ml-1" value={type} onChange={(e) => setType(e.target.value as ColumnType)}>
          {COLUMN_TYPES.map((t) => (
            <option key={t} value={t}>
              {TYPE_LABEL[t]}
            </option>
          ))}
        </select>
      </label>
      {type === "select" && (
        <label>
          Choices (commas) <input className="input ml-1" value={options} onChange={(e) => setOptions(e.target.value)} />
        </label>
      )}
      {type === "money" && (
        <label>
          What it does to the clinic&apos;s due{" "}
          <select className="input ml-1" value={effect} onChange={(e) => setEffect(e.target.value as typeof effect)}>
            <option value="none">Nothing (a note)</option>
            <option value="add">Adds to it (paid by the next run)</option>
            <option value="subtract">Takes from it (the next run)</option>
          </select>
        </label>
      )}
      <label className="flex items-center gap-1">
        <input type="checkbox" checked={inReports} onChange={(e) => setInReports(e.target.checked)} /> Show in Reports
      </label>
      <button className="btn-primary" disabled={busy}>
        {busy ? "Adding…" : "Add column"}
      </button>
    </form>
  );
}

function RowForm({ clinicId, month, onDone, onError }: { clinicId: string; month: string; onDone: () => void; onError: (m: string) => void }) {
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
  const [day, setDay] = useState(today.startsWith(month) ? today : `${month}-01`);
  const [description, setDescription] = useState("");
  const [amount, setAmount] = useState("");
  const [busy, setBusy] = useState(false);
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const cents = Math.round(Number(amount.replace(/[$,\s−]/g, (m) => (m === "−" ? "-" : ""))) * 100);
    if (!Number.isFinite(cents) || cents === 0) {
      trackEvent("ui.payout_sheet.error", { detail: "invalid:row_amount" });
      return onError("Enter an amount: + owed to the clinic, − owed by it.");
    }
    setBusy(true);
    trackEvent("ui.payout_sheet.row", { detail: cents > 0 ? "add:owed_to_clinic" : "add:owed_by_clinic" });
    const res = await fetch("/api/admin/payouts/sheet/rows", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clinicId, day, description, amountCents: cents }),
    }).catch(() => null);
    setBusy(false);
    if (!res?.ok) {
      const d = (res ? await res.json().catch(() => ({})) : {}) as { error?: string };
      onError(d.error || "Couldn't add the row.");
      trackEvent("ui.payout_sheet.error", { detail: "row:add" });
      return;
    }
    onDone();
  }
  return (
    <form onSubmit={submit} className="card-pad flex flex-wrap items-end gap-2 text-sm">
      <label>
        Day <input type="date" className="input ml-1" value={day} max={new Date().toLocaleDateString("en-CA", { timeZone: "America/Chicago" })} onChange={(e) => setDay(e.target.value)} />
      </label>
      <label>
        What it&apos;s for <input className="input ml-1 w-64" required maxLength={200} value={description} onChange={(e) => setDescription(e.target.value)} />
      </label>
      <label>
        Amount <input className="input ml-1 w-32" inputMode="decimal" placeholder="250 or -75" value={amount} onChange={(e) => setAmount(e.target.value)} />
      </label>
      <button className="btn-primary" disabled={busy}>
        {busy ? "Adding…" : "Add row"}
      </button>
      <span className="text-xs text-slate-500">+ owed to the clinic, − owed by it. The next payout run pays it.</span>
    </form>
  );
}
