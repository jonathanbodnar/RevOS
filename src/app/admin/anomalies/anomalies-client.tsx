"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { trackEvent } from "@/components/track";
import { OpenCustomerLink } from "../transactions/open-customer-link";
import type { ClinicOption } from "../customers/assign-clinic";

export type AnomalyRow = {
  id: string;
  kind: string;
  kindLabel: string;
  status: string;
  title: string;
  detail: string;
  href: string;
  since: string;
  clinicName: string;
  clinicId: string | null;
  customer: { id: string; name: string; clinicId: string | null } | null;
  note: string | null;
  snoozedUntil: string | null;
  resolvedAt: string | null;
};

type Settings = {
  autoInactive: boolean;
  failedUnresolvedDays: number;
  pushNoCardDays: number;
  rmrToleranceDays: number;
  cancelOpenDays: number;
  cardNoPlanDays: number;
  lookbackDays: number;
};

const act = (detail: string, target?: string) => trackEvent("ui.admin_anomalies.action", { detail, target });
const fail = (detail: string, target?: string) => trackEvent("ui.admin_anomalies.error", { detail, target });

export function AnomalyQueue({
  tab,
  rows,
  clinics,
  checks,
  settings,
  numberSettings,
  inactivePreview,
}: {
  tab: string;
  rows: AnomalyRow[];
  clinics: ClinicOption[];
  checks: { kind: string; label: string }[];
  settings: Settings;
  numberSettings: { key: string; label: string; min: number; max: number }[];
  inactivePreview: { toDeactivate: number; toReactivate: number };
}) {
  const router = useRouter();
  const [, startTransition] = useTransition();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<{ id: string; msg: string } | null>(null);
  const [runNote, setRunNote] = useState<string | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const refresh = () => startTransition(() => router.refresh());

  async function update(row: AnomalyRow, body: { action: string; note?: string | null; snoozeDays?: number }) {
    setBusy(row.id);
    setError(null);
    act(body.action === "snooze" ? `snooze:${body.snoozeDays}` : body.action, row.id);
    const res = await fetch(`/api/admin/anomalies/${row.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    setBusy(null);
    if (!res.ok) {
      const d = (await res.json().catch(() => ({}))) as { error?: string };
      const msg = d.error || "That didn't save.";
      setError({ id: row.id, msg });
      fail(msg, row.id);
      return;
    }
    refresh();
  }

  async function runNow() {
    setBusy("run");
    setRunNote(null);
    act("run");
    const res = await fetch("/api/admin/anomalies/run", { method: "POST" });
    setBusy(null);
    const d = (await res.json().catch(() => ({}))) as {
      found?: number;
      opened?: number;
      cleared?: number;
      failed?: string[];
      notRun?: string[];
      error?: string;
    };
    if (!res.ok) {
      const msg = d.error || "The checks didn't run.";
      setRunNote(msg);
      fail(msg);
      return;
    }
    setRunNote(
      `Found ${d.found ?? 0}: ${d.opened ?? 0} new, ${d.cleared ?? 0} no longer found.${d.failed?.length ? ` These checks failed: ${d.failed.join(", ")}.` : ""}${d.notRun?.length ? ` Out of time before: ${d.notRun.join(", ")}.` : ""}`,
    );
    refresh();
  }

  const groups = checks
    .map((c) => ({ ...c, rows: rows.filter((r) => r.kind === c.kind) }))
    .concat(
      // Items from a check that's no longer registered still show.
      [...new Set(rows.map((r) => r.kind))]
        .filter((k) => !checks.some((c) => c.kind === k))
        .map((k) => ({ kind: k, label: k, rows: rows.filter((r) => r.kind === k) })),
    )
    .filter((g) => g.rows.length);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <button className="btn-primary text-sm" disabled={busy === "run"} onClick={() => void runNow()}>
          {busy === "run" ? "Checking…" : "Run checks now"}
        </button>
        <button
          className="btn-ghost text-sm"
          onClick={() => {
            act(showSettings ? "settings_close" : "settings_open");
            setShowSettings(!showSettings);
          }}
        >
          Settings
        </button>
        {runNote && <span className="text-sm text-slate-600">{runNote}</span>}
      </div>

      {showSettings && <SettingsPanel settings={settings} numberSettings={numberSettings} inactivePreview={inactivePreview} onSaved={refresh} />}

      {groups.length === 0 && (
        <div className="card-pad text-sm text-slate-500 text-center py-8">
          {tab === "open" ? "Nothing needs a look right now." : "Nothing here."}
        </div>
      )}

      {groups.map((g) => (
        <div key={g.kind} className="card overflow-x-auto">
          <div className="px-4 pt-3 pb-1 text-sm font-semibold text-slate-900">
            {g.label} <span className="text-slate-400 font-normal">{g.rows.length}</span>
          </div>
          <table className="table">
            <tbody>
              {g.rows.map((r) => (
                <tr key={r.id} className="align-top">
                  <td className="min-w-[10rem]">
                    {r.customer ? (
                      <OpenCustomerLink
                        customerId={r.customer.id}
                        clinicId={r.clinicId ?? r.customer.clinicId}
                        customerClinicId={r.customer.clinicId}
                        name={r.customer.name}
                        clinics={clinics}
                      />
                    ) : (
                      <Link href={r.href} className="text-brand-600 hover:underline" onClick={() => act("open_link", r.id)}>
                        Open
                      </Link>
                    )}
                    <div className="text-xs text-slate-500">{r.clinicName}</div>
                  </td>
                  <td>
                    <div className="text-sm font-medium text-slate-800">{r.title}</div>
                    <div className="text-xs text-slate-600">{r.detail}</div>
                    {r.note && <div className="text-xs text-slate-500 mt-1 whitespace-pre-wrap">Note: {r.note}</div>}
                  </td>
                  <td className="text-xs text-slate-500 whitespace-nowrap">
                    Since {r.since}
                    {r.snoozedUntil && <div>Snoozed until {r.snoozedUntil}</div>}
                    {r.resolvedAt && <div>Resolved {r.resolvedAt}</div>}
                  </td>
                  <td className="text-right pr-3 whitespace-nowrap">
                    <div className="flex justify-end gap-1">
                      {r.status !== "resolved" && (
                        <button
                          className="btn-primary text-xs px-2 py-1"
                          disabled={busy === r.id}
                          onClick={() => {
                            const note = prompt("Resolve. What did you find or do? (optional)", r.note ?? "");
                            if (note === null) return;
                            void update(r, { action: "resolve", note: note || null });
                          }}
                        >
                          Resolve
                        </button>
                      )}
                      {(r.status === "open" || (r.status === "snoozed" && !r.snoozedUntil)) && (
                        <>
                          <button className="btn-ghost text-xs px-2 py-1" disabled={busy === r.id} onClick={() => void update(r, { action: "snooze", snoozeDays: 7 })}>
                            Snooze 7d
                          </button>
                          <button className="btn-ghost text-xs px-2 py-1" disabled={busy === r.id} onClick={() => void update(r, { action: "snooze", snoozeDays: 30 })}>
                            30d
                          </button>
                        </>
                      )}
                      {(r.status === "resolved" || (r.status === "snoozed" && r.snoozedUntil)) && (
                        <button className="btn-ghost text-xs px-2 py-1" disabled={busy === r.id} onClick={() => void update(r, { action: "reopen" })}>
                          Reopen
                        </button>
                      )}
                      <button
                        className="btn-ghost text-xs px-2 py-1"
                        disabled={busy === r.id}
                        onClick={() => {
                          const note = prompt("Note", r.note ?? "");
                          if (note === null) return;
                          void update(r, { action: "note", note: note || null });
                        }}
                      >
                        Note
                      </button>
                    </div>
                    {error?.id === r.id && <div className="text-xs text-red-600 mt-1">{error.msg}</div>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ))}
    </div>
  );
}

function SettingsPanel({
  settings,
  numberSettings,
  inactivePreview,
  onSaved,
}: {
  settings: Settings;
  numberSettings: { key: string; label: string; min: number; max: number }[];
  inactivePreview: { toDeactivate: number; toReactivate: number };
  onSaved: () => void;
}) {
  const [values, setValues] = useState<Settings>(settings);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  async function save() {
    setBusy(true);
    setMsg(null);
    act("settings_save");
    const res = await fetch("/api/admin/churn-settings", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(values),
    });
    setBusy(false);
    if (!res.ok) {
      const d = (await res.json().catch(() => ({}))) as { error?: string };
      const m = d.error || "Settings didn't save.";
      setMsg(m);
      fail(m, "settings");
      return;
    }
    setMsg("Saved. The next run uses these.");
    onSaved();
  }

  return (
    <div className="card-pad space-y-3 max-w-2xl">
      <label className="flex items-start gap-2 text-sm">
        <input
          type="checkbox"
          className="mt-1"
          checked={values.autoInactive}
          onChange={(e) => setValues({ ...values, autoInactive: e.target.checked })}
        />
        <span>
          Mark a patient inactive when their last plan ends, and active again if RevOS marked them and they get a new
          plan. Patients someone marked by hand are left alone.
          <span className="block text-xs text-slate-500">
            Tonight that&apos;s {inactivePreview.toDeactivate} to mark inactive and {inactivePreview.toReactivate} to mark
            active again.
          </span>
        </span>
      </label>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        {numberSettings.map((s) => (
          <div key={s.key}>
            <label className="label" htmlFor={`set-${s.key}`}>
              {s.label}
            </label>
            <input
              id={`set-${s.key}`}
              type="number"
              className="input w-28"
              min={s.min}
              max={s.max}
              value={values[s.key as keyof Settings] as number}
              onChange={(e) => setValues({ ...values, [s.key]: Number(e.target.value) })}
            />
          </div>
        ))}
      </div>
      <div className="flex items-center gap-3">
        <button className="btn-primary text-sm" disabled={busy} onClick={() => void save()}>
          {busy ? "Saving…" : "Save settings"}
        </button>
        {msg && <span className="text-sm text-slate-600">{msg}</span>}
      </div>
    </div>
  );
}
