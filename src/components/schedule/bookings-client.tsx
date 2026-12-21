"use client";

/**
 * Call center → Bookings: every consult booked on the desk and whether it
 * reached the clinic's CRM, with Send again, plus (super admins) the CRM's
 * booking settings. Sends and settings are logged by their routes; opening
 * the settings and errors are tracked here.
 */
import { useState } from "react";
import { useRouter } from "next/navigation";
import { formatDateTime } from "@/lib/call-center/time";
import { CRM_STATUS_BADGE, CRM_STATUS_LABEL, isCrmStatus } from "@/lib/schedule/bookings";
import type { BookingRow } from "@/lib/schedule/bookings-server";
import type { BookingSettingsView } from "@/lib/crm/integrations";
import type { BookingField } from "@/lib/crm/types";
import { trackSchedule } from "./track";


export function BookingsClient({
  clinicId,
  tz,
  bookings,
  settings,
  isSuper,
}: {
  clinicId: string;
  tz: string;
  bookings: BookingRow[];
  settings: BookingSettingsView;
  isSuper: boolean;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const canSend = settings.connected && settings.canBook && settings.enabled;

  async function resend(id: string) {
    setBusy(id);
    setError(null);
    const res = await fetch(`/api/call-center/${clinicId}/bookings/${id}/send`, { method: "POST" }).catch(() => null);
    const d = (res ? await res.json().catch(() => ({})) : {}) as { error?: string };
    setBusy(null);
    if (!res?.ok) {
      const msg = d.error || "Couldn't send it. Try again.";
      setError(msg);
      trackSchedule("ui.call_center_bookings.error", { target: "send", detail: msg });
    }
    router.refresh();
  }

  return (
    <div className="space-y-6">
      <div className="card-pad text-sm text-ink-muted">
        {!settings.provider ? (
          <>No CRM is connected, so every booking goes on the clinic&apos;s &quot;Bookings to enter&quot; list. Connect one on the Import tab.</>
        ) : !settings.canBook ? (
          <>
            {settings.label} doesn&apos;t take bookings from other apps, so every booking goes on the clinic&apos;s &quot;Bookings to enter&quot;
            list for them to type in.
          </>
        ) : canSend ? (
          <>New bookings go straight into {settings.label}. If one can&apos;t, it lands on the clinic&apos;s list to enter by hand.</>
        ) : (
          <>
            {settings.label} can take bookings, but sending is off{isSuper ? " until the settings below are saved" : ""}. Bookings go on
            the clinic&apos;s list meanwhile.
          </>
        )}
      </div>

      {isSuper && settings.connected && settings.canBook && settings.provider && <BookingSettings clinicId={clinicId} settings={settings} />}

      {settings.connected && settings.provider && <TwoWay clinicId={clinicId} settings={settings} isSuper={isSuper} tz={tz} />}

      {error && <div className="text-sm text-red-600 bg-red-50 border border-red-100 rounded-md px-3 py-2">{error}</div>}

      {bookings.length === 0 ? (
        <div className="card-pad text-sm text-ink-muted">No consults booked on the desk in the last 60 days.</div>
      ) : (
        <div className="card overflow-x-auto">
          <table className="table text-sm">
            <thead>
              <tr>
                <th>Consult</th>
                <th>Lead</th>
                <th>Booked by</th>
                <th>CRM</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {bookings.map((b) => (
                <tr key={b.id}>
                  <td className="whitespace-nowrap">
                    {formatDateTime(b.apptAt, tz)}
                    {b.cancelledAt && <span className="block text-xs text-ink-subtle">Cancelled</span>}
                    {b.changedAt && !b.cancelledAt && <span className="block text-xs text-ink-subtle">Time changed</span>}
                  </td>
                  <td>{[b.firstName, b.lastName].filter(Boolean).join(" ") || "—"}</td>
                  <td className="text-xs text-ink-muted">
                    {b.bookedByName ?? "—"}
                    <span className="block">{formatDateTime(b.bookedAt, tz)}</span>
                  </td>
                  <td>
                    <span className={isCrmStatus(b.crmStatus) ? CRM_STATUS_BADGE[b.crmStatus] : "badge-slate"}>
                      {isCrmStatus(b.crmStatus) ? CRM_STATUS_LABEL[b.crmStatus] : b.crmStatus}
                    </span>
                    {b.crmError && <span className="block text-xs text-red-600 mt-1 max-w-xs">{b.crmError}</span>}
                  </td>
                  <td className="text-right">
                    {canSend && b.canRetry && (
                      <button type="button" className="btn-link text-xs" disabled={busy === b.id} onClick={() => resend(b.id)}>
                        {busy === b.id ? "Sending…" : "Send again"}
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
  );
}

function BookingSettings({ clinicId, settings }: { clinicId: string; settings: BookingSettingsView }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [fields, setFields] = useState<BookingField[] | null>(null);
  const [config, setConfig] = useState<Record<string, string>>(settings.config);
  const [enabled, setEnabled] = useState(settings.enabled);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function load() {
    setOpen(true);
    trackSchedule("ui.call_center_bookings.settings_open", { target: settings.provider ?? undefined });
    setBusy(true);
    const res = await fetch(`/api/call-center/${clinicId}/bookings/settings`).catch(() => null);
    const d = (res ? await res.json().catch(() => ({})) : {}) as { data?: { fields: BookingField[] }; error?: string };
    setBusy(false);
    if (!res?.ok || !d.data) {
      const msg = d.error || `Couldn't read the settings from ${settings.label}.`;
      setError(msg);
      trackSchedule("ui.call_center_bookings.error", { target: "settings_load", detail: msg });
      return;
    }
    setFields(d.data.fields);
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const res = await fetch(`/api/call-center/${clinicId}/bookings/settings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider: settings.provider, enabled, config }),
    }).catch(() => null);
    const d = (res ? await res.json().catch(() => ({})) : {}) as { error?: string };
    setBusy(false);
    if (!res?.ok) {
      const msg = d.error || "Couldn't save. Try again.";
      setError(msg);
      trackSchedule("ui.call_center_bookings.error", { target: "settings_save", detail: msg });
      return;
    }
    setOpen(false);
    router.refresh();
  }

  if (!open) {
    return (
      <button type="button" className="btn-secondary" onClick={load}>
        {settings.label} booking settings
      </button>
    );
  }
  const missingRequired = (fields ?? []).some((f) => f.required && !config[f.name]);
  return (
    <form onSubmit={save} className="card-pad space-y-3">
      <h3 className="text-base font-semibold text-ink">Send bookings to {settings.label}</h3>
      {busy && !fields && <p className="text-sm text-ink-muted">Reading {settings.label}…</p>}
      {fields?.map((f) => (
        <label key={f.name} className="block">
          <span className="label">
            {f.label}
            {f.required ? " *" : ""}
          </span>
          {f.options ? (
            <select className="input" value={config[f.name] ?? ""} onChange={(e) => setConfig({ ...config, [f.name]: e.target.value })}>
              <option value="">Pick one</option>
              {f.options.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          ) : (
            <input className="input" maxLength={100} value={config[f.name] ?? ""} onChange={(e) => setConfig({ ...config, [f.name]: e.target.value })} />
          )}
          {f.help && <span className="block text-xs text-ink-subtle mt-1">{f.help}</span>}
        </label>
      ))}
      {fields && (
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={enabled} disabled={missingRequired} onChange={(e) => setEnabled(e.target.checked)} />
          Send new bookings to {settings.label}
        </label>
      )}
      {error && <div className="text-sm text-red-600 bg-red-50 border border-red-100 rounded-md px-3 py-2">{error}</div>}
      <div className="flex gap-2">
        <button type="submit" className="btn-primary" disabled={busy || !fields || (enabled && missingRequired)}>
          Save
        </button>
        <button type="button" className="btn-ghost" onClick={() => setOpen(false)}>
          Cancel
        </button>
      </div>
    </form>
  );
}

/** Two-way with the CRM: bookings made there come into RevOS (src/lib/crm/appointments-sync.ts). */
function TwoWay({ clinicId, settings, isSuper, tz }: { clinicId: string; settings: BookingSettingsView; isSuper: boolean; tz: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  async function set(on: boolean, syncNow = false) {
    setBusy(true);
    setMsg(null);
    trackSchedule("ui.call_center_bookings.two_way", { target: settings.provider ?? undefined, detail: syncNow ? "sync_now" : on ? "on" : "off" });
    const res = await fetch(`/api/call-center/${clinicId}/bookings/two-way`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ on, ...(syncNow ? { syncNow: true } : {}) }),
    }).catch(() => null);
    const d = (res ? await res.json().catch(() => ({})) : {}) as { error?: string; data?: { counts: Record<string, number> | null } };
    setBusy(false);
    if (!res?.ok) {
      const text = d.error || "Couldn't change it. Try again.";
      setMsg({ ok: false, text });
      trackSchedule("ui.call_center_bookings.error", { target: "two_way", detail: text });
      return;
    }
    const c = d.data?.counts;
    setMsg({ ok: true, text: c ? `Synced: ${c.seen ?? 0} appointments read, ${(c.booked ?? 0) + (c.moved ?? 0)} booked or moved, ${c.cancelled ?? 0} cancelled.` : on ? "A sync is already running; it'll show here in a minute." : "Turned off." });
    router.refresh();
  }
  const last = settings.lastAppointmentsAt ? new Date(settings.lastAppointmentsAt).toLocaleString("en-US", { timeZone: tz }) : null;
  return (
    <section className="card-pad space-y-2 text-sm">
      <h3 className="text-base font-semibold text-ink">Two-way with {settings.label}</h3>
      {!settings.canSyncAppointments ? (
        <p className="text-ink-muted">{settings.label} can&apos;t send RevOS its appointments yet, so bookings made there don&apos;t come in.</p>
      ) : settings.appointmentsSync ? (
        <p className="text-ink-muted">
          On: consults booked, moved or cancelled in {settings.label} come into RevOS every 10 minutes (the call desk, reminders and the flash
          sheet follow). {last ? `Last checked ${last}.` : "Not checked yet."}
        </p>
      ) : (
        <p className="text-ink-muted">Off: bookings made in {settings.label} don&apos;t come into RevOS.</p>
      )}
      {settings.appointmentsError && <p className="text-red-700">Last try: {settings.appointmentsError}</p>}
      {isSuper && settings.canSyncAppointments && (
        <div className="flex gap-2">
          {settings.appointmentsSync ? (
            <>
              <button className="btn-secondary" disabled={busy} onClick={() => void set(true, true)}>
                {busy ? "Syncing…" : "Sync now"}
              </button>
              <button className="btn-ghost" disabled={busy} onClick={() => void set(false)}>
                Turn off
              </button>
            </>
          ) : (
            <button className="btn-primary" disabled={busy} onClick={() => void set(true)}>
              {busy ? "Turning on…" : `Bring ${settings.label} bookings into RevOS`}
            </button>
          )}
        </div>
      )}
      {msg && <p className={msg.ok ? "text-emerald-700" : "text-red-700"}>{msg.text}</p>}
    </section>
  );
}
