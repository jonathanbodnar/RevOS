"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { trackEvent } from "@/components/track";
import { previewTemplate, type TemplateKey } from "@/lib/flows/templates";

type TemplateRow = {
  key: TemplateKey;
  label: string;
  body: string;
  custom: boolean;
  defaultBody: string;
  variables: { name: string; help: string }[];
};
type NumberField =
  | "preChargeDays"
  | "cardRequestLookbackDays"
  | "lateCancelHours"
  | "winBackDays"
  | "winBackSecondDays"
  | "reminderDaysBefore";
type Values = {
  preChargeDays: number | null;
  cardRequestDays: number[] | null;
  cardRequestLookbackDays: number | null;
  lateCancelHours: number | null;
  noShowFeeCents: number | null;
  winBackDays: number | null;
  winBackSecondDays: number | null;
  reminderDaysBefore: number | null;
  reminderMinute: number | null;
  dayOfMinute: number | null;
  callScript: string;
};
type Defaults = {
  preChargeDays: number;
  cardRequestDays: number[];
  cardRequestLookbackDays: number;
  lateCancelHours: number;
  noShowFeeCents: number;
  winBackDays: number;
  winBackSecondDays: number;
  reminderDaysBefore: number;
  reminderMinute: number;
  dayOfMinute: number;
};

const NUMBERS: { field: NumberField; label: string; unit: string; help: string }[] = [
  { field: "preChargeDays", label: "Renewal reminder", unit: "days before", help: "How many days before a renewal the reminder text goes." },
  {
    field: "cardRequestLookbackDays",
    label: "Card requests for sales from the last",
    unit: "days",
    help: "Older sales with no card stay on the Push list but get no texts.",
  },
  { field: "lateCancelHours", label: "Late cancel", unit: "hours before", help: "A cancel this close to the appointment can be charged the fee." },
  { field: "winBackDays", label: "Win-back starts", unit: "days after the plan ends", help: "Back on the desk, plus an offer text if they agreed to offers." },
  { field: "winBackSecondDays", label: "Win-back follow-up", unit: "days after that", help: "The second offer text and back at the top of the list." },
  { field: "reminderDaysBefore", label: "First appointment reminder", unit: "days before", help: "2 to 7. The day-before and same-day reminders always go too." },
];

const toTime = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
const fromTime = (s: string): number | null => {
  const m = /^(\d{2}):(\d{2})$/.exec(s);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};

export function FlowSettingsClient({ clinicId, templates, values, defaults }: { clinicId: string; templates: TemplateRow[]; values: Values; defaults: Defaults }) {
  const router = useRouter();
  const [bodies, setBodies] = useState<Record<string, string>>(() => Object.fromEntries(templates.map((t) => [t.key, t.body])));
  const [nums, setNums] = useState<Record<NumberField, string>>(() => ({
    preChargeDays: values.preChargeDays?.toString() ?? "",
    cardRequestLookbackDays: values.cardRequestLookbackDays?.toString() ?? "",
    lateCancelHours: values.lateCancelHours?.toString() ?? "",
    winBackDays: values.winBackDays?.toString() ?? "",
    winBackSecondDays: values.winBackSecondDays?.toString() ?? "",
    reminderDaysBefore: values.reminderDaysBefore?.toString() ?? "",
  }));
  const [fee, setFee] = useState(values.noShowFeeCents !== null ? (values.noShowFeeCents / 100).toFixed(2) : "");
  const [cardDays, setCardDays] = useState(values.cardRequestDays?.join(", ") ?? "");
  const [reminderTime, setReminderTime] = useState(values.reminderMinute !== null ? toTime(values.reminderMinute) : "");
  const [dayOfTime, setDayOfTime] = useState(values.dayOfMinute !== null ? toTime(values.dayOfMinute) : "");
  const [script, setScript] = useState(values.callScript);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [serverProblems, setServerProblems] = useState<Record<string, string[]>>({});
  const [previewed, setPreviewed] = useState<Set<string>>(() => new Set());

  const previews = useMemo(
    () => Object.fromEntries(templates.map((t) => [t.key, previewTemplate(t.key, bodies[t.key] ?? "")])),
    [bodies, templates],
  );
  const anyProblem = templates.some((t) => previews[t.key].problems.length > 0);

  function edit(key: TemplateKey, body: string) {
    setBodies((b) => ({ ...b, [key]: body }));
    setSaved(null);
    if (!previewed.has(key)) {
      setPreviewed((p) => new Set(p).add(key));
      trackEvent("ui.admin_flow_settings.preview", { target: clinicId, detail: key });
    }
  }

  function reset(t: TemplateRow) {
    setBodies((b) => ({ ...b, [t.key]: t.defaultBody }));
    trackEvent("ui.admin_flow_settings.reset", { target: clinicId, detail: t.key });
  }

  function parseNumber(s: string): number | null {
    const v = s.trim();
    return v === "" ? null : Number(v);
  }

  async function save() {
    setSaving(true);
    setError(null);
    setSaved(null);
    setServerProblems({});
    trackEvent("ui.admin_flow_settings.save", { target: clinicId });
    try {
      const days = cardDays.trim() ? cardDays.split(/[\s,]+/).filter(Boolean).map(Number) : [];
      if (days.some((d) => !Number.isInteger(d) || d < 0)) throw new Error("Card request days must be whole numbers, like 0, 2, 5, 10.");
      const feeCents = fee.trim() === "" ? null : Math.round(Number(fee.replace(/[$,\s]/g, "")) * 100);
      if (feeCents !== null && !Number.isFinite(feeCents)) throw new Error("The fee must be an amount, like 100.00.");
      const reminderMinute = reminderTime ? fromTime(reminderTime) : null;
      const dayOfMinute = dayOfTime ? fromTime(dayOfTime) : null;
      const body = {
        templates: Object.fromEntries(templates.map((t) => [t.key, bodies[t.key] === t.defaultBody ? null : bodies[t.key]])),
        ...Object.fromEntries(NUMBERS.map((n) => [n.field, parseNumber(nums[n.field])])),
        cardRequestDays: days,
        noShowFeeCents: feeCents,
        reminderMinute,
        dayOfMinute,
        callScript: script.trim() ? script : null,
      };
      const res = await fetch(`/api/admin/flows/settings/${clinicId}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (json.problems) setServerProblems(json.problems);
        throw new Error(json.error ?? "Couldn't save.");
      }
      const changed: string[] = json.data?.changed ?? [];
      setSaved(changed.length ? "Saved." : "Nothing changed.");
      router.refresh();
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Couldn't save.";
      setError(msg);
      trackEvent("ui.admin_flow_settings.error", { target: clinicId, detail: msg });
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-6">
      <section className="card-pad space-y-4">
        <h2 className="text-base font-semibold text-slate-900">Texts</h2>
        <p className="text-sm text-slate-500">
          Every text starts with &quot;Premier Wellness:&quot;, ends with &quot;Reply STOP to opt out.&quot; and fits 320
          plain characters. Put a {"{{variable}}"} where the patient&apos;s details go; the preview fills in samples.
        </p>
        {templates.map((t) => {
          const p = previews[t.key];
          const problems = [...p.problems, ...(serverProblems[t.key] ?? []).filter((x) => !p.problems.includes(x))];
          return (
            <div key={t.key} className="space-y-2 border-t border-slate-100 pt-4">
              <div className="flex items-center gap-2">
                <h3 className="text-sm font-semibold text-slate-800">{t.label}</h3>
                {bodies[t.key] !== t.defaultBody ? <span className="badge-indigo">Changed</span> : <span className="badge-slate">Default</span>}
                {bodies[t.key] !== t.defaultBody && (
                  <button type="button" className="btn-ghost !py-0.5 text-xs" onClick={() => reset(t)}>
                    Use the default
                  </button>
                )}
              </div>
              <textarea
                className="input min-h-[88px] font-mono text-xs"
                value={bodies[t.key]}
                aria-label={t.label}
                onChange={(e) => edit(t.key, e.target.value)}
              />
              <div className="text-xs text-slate-500">
                Can use:{" "}
                {t.variables.map((v, i) => (
                  <span key={v.name} title={v.help}>
                    {i ? ", " : ""}
                    <code>{`{{${v.name}}}`}</code>
                  </span>
                ))}
              </div>
              <div className="rounded-md bg-slate-50 px-3 py-2 text-sm text-slate-800">
                <div className="text-[10px] uppercase tracking-wider text-slate-500">Preview ({p.length} characters)</div>
                {p.text}
              </div>
              {problems.length > 0 && (
                <ul className="text-xs text-red-700 list-disc pl-5">
                  {problems.map((x) => (
                    <li key={x}>{x}</li>
                  ))}
                </ul>
              )}
            </div>
          );
        })}
      </section>

      <section className="card-pad space-y-4">
        <h2 className="text-base font-semibold text-slate-900">Timing and the no-show fee</h2>
        <p className="text-sm text-slate-500">Leave a box empty to use the default (shown in grey).</p>
        <div className="grid gap-4 sm:grid-cols-2">
          {NUMBERS.map((n) => (
            <label key={n.field} className="block text-sm">
              <span className="label">{n.label}</span>
              <div className="flex items-center gap-2">
                <input
                  className="input w-24"
                  inputMode="numeric"
                  value={nums[n.field]}
                  placeholder={String(defaults[n.field])}
                  onChange={(e) => setNums((v) => ({ ...v, [n.field]: e.target.value }))}
                />
                <span className="text-slate-500">{n.unit}</span>
              </div>
              <span className="text-xs text-slate-500">{n.help}</span>
            </label>
          ))}
          <label className="block text-sm">
            <span className="label">Card requests (Push)</span>
            <input className="input" value={cardDays} placeholder={defaults.cardRequestDays.join(", ")} onChange={(e) => setCardDays(e.target.value)} />
            <span className="text-xs text-slate-500">Days after a sold patient is found with no card, like 0, 2, 5, 10.</span>
          </label>
          <label className="block text-sm">
            <span className="label">No-show / late-cancel fee</span>
            <div className="flex items-center gap-2">
              <span className="text-slate-500">$</span>
              <input className="input w-28" inputMode="decimal" value={fee} placeholder={(defaults.noShowFeeCents / 100).toFixed(2)} onChange={(e) => setFee(e.target.value)} />
            </div>
            <span className="text-xs text-slate-500">Charged only after a super admin approves it on Admin → Flows.</span>
          </label>
          <label className="block text-sm">
            <span className="label">Earlier reminders go from</span>
            <input className="input w-32" type="time" min="08:00" max="19:00" value={reminderTime} onChange={(e) => setReminderTime(e.target.value)} />
            <span className="text-xs text-slate-500">Clinic time. Empty: {toTime(defaults.reminderMinute)}.</span>
          </label>
          <label className="block text-sm">
            <span className="label">Same-day reminder goes from</span>
            <input className="input w-32" type="time" min="08:00" max="19:00" value={dayOfTime} onChange={(e) => setDayOfTime(e.target.value)} />
            <span className="text-xs text-slate-500">Clinic time. Empty: {toTime(defaults.dayOfMinute)}.</span>
          </label>
        </div>
      </section>

      <section className="card-pad space-y-3">
        <h2 className="text-base font-semibold text-slate-900">Call script</h2>
        <p className="text-sm text-slate-500">Shown on the call desk for this clinic&apos;s calls (callers open it from the current call).</p>
        <textarea className="input min-h-[160px] text-sm" value={script} aria-label="Call script" onChange={(e) => setScript(e.target.value)} />
      </section>

      {error && <div className="card-pad border-red-200 bg-red-50/60 text-sm text-red-900">{error}</div>}
      {saved && <div className="card-pad border-emerald-200 bg-emerald-50/60 text-sm text-emerald-900">{saved}</div>}
      <div className="flex items-center gap-3">
        <button className="btn-primary" disabled={saving || anyProblem} onClick={() => void save()}>
          {saving ? "Saving..." : "Save"}
        </button>
        {anyProblem && <span className="text-sm text-red-700">Fix the texts marked in red first.</span>}
      </div>
    </div>
  );
}
