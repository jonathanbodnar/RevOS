"use client";

/** Super admins: the numbers the booking and flash checks and calendar links use. The route logs each save. */
import { useState } from "react";
import { SETTING_LABELS, type ScheduleSettingsValues } from "@/lib/schedule/settings-shared";
import { trackSchedule } from "./track";

export function ScheduleSettingsCard({ initial }: { initial: ScheduleSettingsValues }) {
  const [values, setValues] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError(null);
    setMessage(null);
    const res = await fetch("/api/schedule/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(values),
    }).catch(() => null);
    const d = (res ? await res.json().catch(() => ({})) : {}) as { error?: string };
    setSaving(false);
    if (!res?.ok) {
      const msg = d.error || "Couldn't save. Try again.";
      setError(msg);
      trackSchedule("ui.team_schedule.error", { target: "settings", detail: msg });
      return;
    }
    setMessage("Saved.");
  }

  return (
    <form onSubmit={save} className="card-pad space-y-3">
      <div>
        <h3 className="text-base font-semibold text-ink">Checks and calendar links</h3>
        <p className="text-sm text-ink-muted mt-0.5">When bookings and flash reports show up in the anomaly queue, and how far calendar links reach.</p>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        {(Object.keys(SETTING_LABELS) as (keyof ScheduleSettingsValues)[]).map((k) => (
          <label key={k} className="block">
            <span className="label">{SETTING_LABELS[k].label}</span>
            <input
              type="number"
              className="input"
              min={SETTING_LABELS[k].min}
              max={SETTING_LABELS[k].max}
              value={values[k]}
              onChange={(e) => setValues({ ...values, [k]: Number(e.target.value) })}
            />
            <span className="block text-xs text-ink-subtle mt-1">{SETTING_LABELS[k].help}</span>
          </label>
        ))}
      </div>
      {error && <div className="text-sm text-red-600 bg-red-50 border border-red-100 rounded-md px-3 py-2">{error}</div>}
      <div className="flex items-center gap-3">
        <button type="submit" className="btn-primary" disabled={saving}>
          {saving ? "Saving…" : "Save"}
        </button>
        {message && <span className="text-sm text-ink-muted">{message}</span>}
      </div>
    </form>
  );
}
