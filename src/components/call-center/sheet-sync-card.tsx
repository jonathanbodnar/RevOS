"use client";

/**
 * "Google Sheet sync" on the staff Import tab: the clinic's sync key (made,
 * shown once, turned off), which status words the sheet uses, and the Apps
 * Script with the steps to install it. See docs/sheet-sync.md.
 */
import { useState } from "react";
import { useRouter } from "next/navigation";
import { CopyButton } from "@/components/copy-button";
import { STYLE_INFO } from "@/lib/call-center/sheet-sync";
import type { SheetSyncView } from "@/lib/call-center/sheet-sync-server";
import { SHEET_STYLES, type SheetStyle } from "@/lib/call-center/status-text";
import { formatDateTime } from "@/lib/call-center/time";

type EventAction = "ui.sheet_sync.copy_script" | "ui.sheet_sync.copy_key" | "ui.sheet_sync.style_change" | "ui.sheet_sync.error";

/** Taps that don't otherwise reach the server (`/api/call-center/events`). No patient data. */
function track(action: EventAction, clinicId: string, detail?: string) {
  void fetch("/api/call-center/events", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action, clinicId, detail }),
    keepalive: true,
  }).catch(() => {});
}

const STEPS: React.ReactNode[] = [
  <>Make a sync key below and copy it.</>,
  <>
    Open the clinic&apos;s Google Sheet. If its name at the top has an <b>.XLSX</b> badge, use{" "}
    <b>File → Save as Google Sheets</b> first and work in the new copy (scripts don&apos;t run on Excel files).
  </>,
  <>
    <b>Extensions → Apps Script</b>. In <b>Code.gs</b>, select everything and delete it, including Google&apos;s{" "}
    <code>function myFunction()</code>. Paste the script below into the empty file and click <b>Save</b>. A red
    error after saving means the paste was cut short: paste it again.
  </>,
  <>
    In the bar at the top, <b>revosSetup</b> is picked. Click <b>Run</b>. The first time, Google asks for permission:
    Review permissions, pick your account, then <b>Advanced → Go to … (unsafe) → Allow</b>.
  </>,
  <>
    Switch to the sheet&apos;s tab and paste the key in the box. RevOS connects, sets up the status dropdown and colors,
    and turns on automatic sync (every 5 minutes, and right away).
  </>,
  <>
    The <b>RevOS</b> menu (next to Help) shows after you reload the sheet: <b>Sync now</b> syncs any time.
  </>,
];

export function SheetSyncCard({
  clinicId,
  sync,
  script,
  tz,
}: {
  clinicId: string;
  sync: SheetSyncView | null;
  script: string;
  /** The clinic's time zone, so the server and the browser print the same times. */
  tz: string;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [key, setKey] = useState<string | null>(null);
  const [style, setStyle] = useState<SheetStyle>(sync?.style ?? "detailed");
  const live = sync?.state === "connected";

  async function call(method: "POST" | "PATCH" | "DELETE", body: unknown, what: string) {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/call-center/${clinicId}/sheet-sync`, {
        method,
        headers: { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const json = (await res.json().catch(() => ({}))) as { error?: string; key?: string };
      if (!res.ok) {
        setError(json.error || "That didn't work. Try again.");
        track("ui.sheet_sync.error", clinicId, `${what}_${res.status}`);
        return null;
      }
      return json;
    } catch {
      setError("Lost the connection. Try again.");
      track("ui.sheet_sync.error", clinicId, `${what}_network`);
      return null;
    } finally {
      setBusy(false);
      router.refresh();
    }
  }

  async function createKey() {
    if (live && !confirm("Make a new key? The sheet stops syncing until someone connects it with the new key.")) return;
    const json = await call("POST", { style }, "create");
    if (json?.key) setKey(json.key);
  }

  async function revoke() {
    if (!confirm("Turn this key off? The sheet stops syncing right away. Its rows stay as they are.")) return;
    if (await call("DELETE", undefined, "revoke")) setKey(null);
  }

  async function pickStyle(next: SheetStyle) {
    if (next === style) return;
    const prev = style;
    setStyle(next);
    track("ui.sheet_sync.style_change", clinicId, next);
    // Before there's a key, the choice is saved with the new key.
    if (sync && !(await call("PATCH", { style: next }, "style"))) setStyle(prev);
  }

  return (
    <div className="card-pad space-y-6">
      <p className="text-sm text-ink-muted">
        Keeps the clinic&apos;s Google Sheet and this call center in step, both ways. New rows in the sheet become
        leads here; what the desk does (status, caller, calls, appointments, notes) shows up in the sheet within 5
        minutes.
      </p>

      {/* Status */}
      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-medium text-ink">Status</span>
          {!sync ? (
            <span className="badge badge-slate">Not set up</span>
          ) : live ? (
            <span className={`badge ${sync.lastError ? "badge-red" : "badge-green"}`}>
              {sync.lastError ? "Needs attention" : "Key on"}
            </span>
          ) : (
            <span className="badge badge-slate">Key turned off</span>
          )}
        </div>
        {sync && (
          <dl className="grid grid-cols-[140px_1fr] gap-x-3 gap-y-1 text-sm">
            <dt className="text-ink-subtle">Sheet</dt>
            <dd className="text-ink">
              {sync.sheetUrl ? (
                <a className="btn-link" href={sync.sheetUrl} target="_blank" rel="noopener noreferrer">
                  {sync.sheetName || "Open the sheet"}
                </a>
              ) : (
                sync.sheetName || <span className="text-ink-subtle">No sheet has connected with this key yet.</span>
              )}
            </dd>
            <dt className="text-ink-subtle">Key</dt>
            <dd className="text-ink">
              <span className="font-mono">rvs_…{sync.tokenHint}</span>
              <span className="text-ink-subtle">
                {" "}
                · made {formatDateTime(sync.createdAt, tz)}
                {sync.revokedAt ? ` · turned off ${formatDateTime(sync.revokedAt, tz)}` : ""}
              </span>
            </dd>
            <dt className="text-ink-subtle">Last sent from sheet</dt>
            <dd className="text-ink">{sync.lastPushAt ? formatDateTime(sync.lastPushAt, tz) : "Never"}</dd>
            <dt className="text-ink-subtle">Last sent to sheet</dt>
            <dd className="text-ink">{sync.lastPullAt ? formatDateTime(sync.lastPullAt, tz) : "Never"}</dd>
            <dt className="text-ink-subtle">Rows linked</dt>
            <dd className="text-ink">{sync.rowsLinked.toLocaleString("en-US")} leads</dd>
            {sync.lastError && (
              <>
                <dt className="text-ink-subtle">Last error</dt>
                <dd className="text-red-600">{sync.lastError}</dd>
              </>
            )}
          </dl>
        )}
      </div>

      {/* Key */}
      <div className="space-y-2">
        {key && (
          <div className="space-y-2 rounded-lg border border-amber-300 bg-amber-50 p-3">
            <p className="text-sm text-ink">
              <b>Copy this key now.</b> RevOS won&apos;t show it again. Paste it in the sheet with RevOS → Connect…
            </p>
            <div className="flex gap-2">
              <input className="input font-mono text-xs" readOnly value={key} onFocus={(e) => e.currentTarget.select()} />
              <CopyButton value={key} onCopied={() => track("ui.sheet_sync.copy_key", clinicId)} />
            </div>
            <p className="text-xs text-ink-subtle">
              The sheet keeps the key in its script settings: anyone who can edit the sheet and opens Apps Script can
              see it. If it gets out, make a new key here (the old one stops working).
            </p>
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className="btn-primary" disabled={busy} onClick={() => void createKey()}>
            {live ? "Make a new key" : "Make a sync key"}
          </button>
          {live && (
            <button type="button" className="btn-ghost text-red-600" disabled={busy} onClick={() => void revoke()}>
              Turn key off
            </button>
          )}
        </div>
        {error && <p className="text-sm text-red-600">{error}</p>}
      </div>

      {/* Style */}
      <fieldset className="space-y-2">
        <legend className="text-sm font-medium text-ink">Status words in this sheet</legend>
        <p className="text-xs text-ink-subtle">
          Which words RevOS writes into the Status column. RevOS reads both kinds either way, and keeps a sheet&apos;s
          own word when it already means the same thing (&quot;Voicemail&quot; stays &quot;Voicemail&quot;).
        </p>
        <div className="grid gap-2 md:grid-cols-2">
          {SHEET_STYLES.map((s) => (
            <label
              key={s}
              className={`block cursor-pointer rounded-lg border p-3 ${style === s ? "border-brand-500 bg-brand-50" : "border-line"}`}
            >
              <span className="flex items-center gap-2">
                <input type="radio" name="sheet-style" checked={style === s} disabled={busy} onChange={() => void pickStyle(s)} />
                <span className="text-sm font-medium text-ink">{STYLE_INFO[s].label}</span>
              </span>
              <span className="mt-1 block text-xs text-ink-muted">{STYLE_INFO[s].help}</span>
              <span className="mt-1 block text-xs text-ink-subtle">For example: {STYLE_INFO[s].example}</span>
            </label>
          ))}
        </div>
        <p className="text-xs text-ink-subtle">After changing it, run RevOS → Set up status column in the sheet again.</p>
      </fieldset>

      {/* Install */}
      <div className="space-y-2">
        <h4 className="text-sm font-medium text-ink">Install it in the sheet</h4>
        <ol className="list-decimal space-y-1 pl-5 text-sm text-ink">
          {STEPS.map((s, i) => (
            <li key={i}>{s}</li>
          ))}
        </ol>
        <p className="text-xs text-ink-subtle">
          The script only adds four columns at the end (Appointment, Call back, and the hidden RevOS ID and RevOS
          edited). It never deletes or reorders your rows or columns.
        </p>
      </div>

      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <h4 className="text-sm font-medium text-ink">The script (Code.gs)</h4>
          <CopyButton value={script} label="Copy script" onCopied={() => track("ui.sheet_sync.copy_script", clinicId)} />
        </div>
        <textarea
          className="input h-64 font-mono text-xs"
          readOnly
          spellCheck={false}
          value={script}
          aria-label="Google Apps Script for the clinic's sheet"
        />
      </div>
    </div>
  );
}
