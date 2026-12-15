"use client";

/**
 * The clinic's "Bookings to enter": consults the RevOS call center booked
 * that the clinic still has to put into (or change in) its own CRM. One tap
 * when it's done; the route logs who and when. Copying a booking's details
 * and errors are tracked here.
 */
import { useState } from "react";
import { formatDateTime } from "@/lib/call-center/time";
import { CLINIC_ACTION_BUTTON, CLINIC_ACTION_LABEL } from "@/lib/schedule/bookings";
import type { BookingRow } from "@/lib/schedule/bookings-server";
import { formatPhone } from "@/lib/phone";
import { trackSchedule } from "./track";

export function ClinicBookings({ initial, tz }: { initial: BookingRow[]; tz: string }) {
  const [rows, setRows] = useState(initial);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);

  async function done(id: string) {
    setBusy(id);
    setError(null);
    const res = await fetch(`/api/clinic/bookings/${id}/done`, { method: "POST" }).catch(() => null);
    const d = (res ? await res.json().catch(() => ({})) : {}) as { error?: string };
    setBusy(null);
    if (!res?.ok) {
      const msg = d.error || "Couldn't save. Try again.";
      setError(msg);
      trackSchedule("ui.clinic_bookings.error", { target: "done", detail: msg });
      return;
    }
    setRows((r) => r.filter((b) => b.id !== id));
  }

  async function copy(b: BookingRow) {
    const text = [
      [b.firstName, b.lastName].filter(Boolean).join(" "),
      b.phone ? formatPhone(b.phone) : null,
      b.email,
      `Consult ${formatDateTime(b.apptAt, tz)}`,
    ]
      .filter(Boolean)
      .join("\n");
    try {
      await navigator.clipboard.writeText(text);
      setCopied(b.id);
      setTimeout(() => setCopied(null), 1500);
      trackSchedule("ui.clinic_bookings.copy", { target: b.id });
    } catch {
      trackSchedule("ui.clinic_bookings.error", { target: "copy" });
    }
  }

  if (!rows.length) {
    return (
      <div className="card-pad text-center text-ink-muted py-12">
        <p className="text-sm">Nothing to enter. Every booking from the RevOS call center is in your CRM.</p>
      </div>
    );
  }
  return (
    <div className="space-y-3">
      {error && <div className="text-sm text-red-600 bg-red-50 border border-red-100 rounded-md px-3 py-2">{error}</div>}
      <div className="card overflow-x-auto">
        <table className="table text-sm">
          <thead>
            <tr>
              <th>Consult</th>
              <th>Patient</th>
              <th>What to do</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.map((b) => (
              <tr key={b.id}>
                <td className="whitespace-nowrap font-medium">{formatDateTime(b.apptAt, tz)}</td>
                <td>
                  <div>{[b.firstName, b.lastName].filter(Boolean).join(" ") || "—"}</div>
                  <div className="text-xs text-ink-muted">
                    {b.phone ? formatPhone(b.phone) : ""}
                    {b.email ? ` · ${b.email}` : ""}
                  </div>
                </td>
                <td>
                  {b.action && <span className={b.action === "enter" ? "badge-yellow" : "badge-red"}>{CLINIC_ACTION_LABEL[b.action]}</span>}
                  {b.crmError && <span className="block text-xs text-ink-subtle mt-1">RevOS couldn&apos;t send it: {b.crmError}</span>}
                  {b.bookedByName && <span className="block text-xs text-ink-subtle mt-1">Booked by {b.bookedByName}</span>}
                </td>
                <td className="text-right whitespace-nowrap">
                  <button type="button" className="btn-ghost !py-1 text-xs" onClick={() => copy(b)}>
                    {copied === b.id ? "Copied" : "Copy details"}
                  </button>
                  {b.action && (
                    <button type="button" className="btn-primary !py-1 text-xs ml-2" disabled={busy === b.id} onClick={() => done(b.id)}>
                      {CLINIC_ACTION_BUTTON[b.action]}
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
