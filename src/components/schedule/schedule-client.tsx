"use client";

/**
 * The team schedule: a week laid out like the team's sheet (a row per day, a
 * column per clinic, then who's out and the day's notes), or a month. Super
 * admins click a cell to add a line and a line to change it; the routes log
 * every change. Range switches, page turns, opened lines and errors are
 * tracked here.
 */
import { useState } from "react";
import { useRouter } from "next/navigation";
import { DAY_NAMES, formatDay, type Day } from "@/lib/call-center/time";
import { SHIFT_KIND_LABEL, SHIFT_KINDS, shiftText, type ShiftKind } from "@/lib/schedule/team";
import type { ShiftView } from "@/lib/schedule/team-server";
import { trackSchedule } from "./track";

type Clinic = { id: string; name: string };
type PersonOption = { key: string; name: string };

type Draft = {
  id: string | null;
  day: Day;
  kind: ShiftKind;
  personKey: string;
  label: string;
  clinicId: string;
  hours: string;
  tentative: boolean;
};

const KIND_CHIP: Record<ShiftKind, string> = {
  on_site: "bg-brand-50 text-brand-900 border-brand-100",
  remote: "bg-indigo-50 text-indigo-800 border-indigo-100",
  out: "bg-slate-100 text-slate-600 border-slate-200",
  note: "bg-amber-50 text-amber-800 border-amber-100",
};

function dayLabel(day: Day) {
  const d = new Date(`${day}T12:00:00Z`);
  return `${DAY_NAMES[d.getUTCDay()]} ${d.getUTCMonth() + 1}/${d.getUTCDate()}`;
}

export function ScheduleClient({
  view,
  anchor,
  days,
  today,
  shifts,
  clinics,
  people,
  canEdit,
  prev,
  next,
}: {
  view: "week" | "month";
  anchor: Day;
  days: Day[];
  today: Day;
  shifts: ShiftView[];
  clinics: Clinic[];
  people: PersonOption[];
  canEdit: boolean;
  prev: Day;
  next: Day;
}) {
  const router = useRouter();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const go = (v: "week" | "month", day: Day, what: string) => {
    trackSchedule(what === "range" ? "ui.team_schedule.range" : "ui.team_schedule.navigate", { target: v, detail: what });
    router.push(`/call-center/schedule?view=${v}&day=${day}`);
  };

  const byDay = new Map<Day, ShiftView[]>();
  for (const s of shifts) {
    const list = byDay.get(s.day) ?? [];
    list.push(s);
    byDay.set(s.day, list);
  }
  // Clinics with someone scheduled first, then the rest.
  const busy = new Set(shifts.map((s) => s.clinicId).filter(Boolean));
  const columns = [...clinics.filter((c) => busy.has(c.id)), ...clinics.filter((c) => !busy.has(c.id))];

  function open(s: ShiftView | null, day: Day, clinicId: string | null, kind: ShiftKind) {
    if (!canEdit) return;
    trackSchedule("ui.team_schedule.open_line", { target: s ? "edit" : "add", detail: kind });
    setError(null);
    setDraft(
      s
        ? {
            id: s.id,
            day: s.day,
            kind: s.kind,
            personKey: s.userId ? `u:${s.userId}` : s.implementorId ? `i:${s.implementorId}` : "",
            label: s.userId || s.implementorId ? "" : s.label,
            clinicId: s.clinicId ?? "",
            hours: s.hours ?? "",
            tentative: s.tentative,
          }
        : { id: null, day, kind, personKey: "", label: "", clinicId: clinicId ?? "", hours: "", tentative: false },
    );
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!draft || saving) return;
    setSaving(true);
    setError(null);
    const body = {
      day: draft.day,
      kind: draft.kind,
      personKey: draft.kind === "note" ? null : draft.personKey || null,
      label: draft.kind === "note" || !draft.personKey ? draft.label.trim() || null : null,
      clinicId: draft.kind === "out" ? null : draft.clinicId || null,
      hours: draft.hours.trim() || null,
      tentative: draft.tentative,
    };
    const res = await fetch(draft.id ? `/api/schedule/shifts/${draft.id}` : "/api/schedule/shifts", {
      method: draft.id ? "PATCH" : "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }).catch(() => null);
    const d = (res ? await res.json().catch(() => ({})) : {}) as { error?: string };
    setSaving(false);
    if (!res?.ok) {
      const msg = d.error || "Couldn't save. Try again.";
      setError(msg);
      trackSchedule("ui.team_schedule.error", { target: "save", detail: msg });
      return;
    }
    setDraft(null);
    router.refresh();
  }

  async function remove() {
    if (!draft?.id || !confirm("Remove this line from the schedule?")) return;
    setSaving(true);
    const res = await fetch(`/api/schedule/shifts/${draft.id}`, { method: "DELETE" }).catch(() => null);
    setSaving(false);
    if (!res?.ok) {
      setError("Couldn't remove it. Try again.");
      trackSchedule("ui.team_schedule.error", { target: "delete" });
      return;
    }
    setDraft(null);
    router.refresh();
  }

  const chip = (s: ShiftView, withClinic = false) => (
    <button
      key={s.id}
      type="button"
      title={s.fromImport ? "From the team's sheet" : undefined}
      onClick={(e) => {
        e.stopPropagation();
        open(s, s.day, s.clinicId, s.kind);
      }}
      className={`block w-full text-left text-xs rounded border px-1.5 py-0.5 mb-1 truncate ${KIND_CHIP[s.kind]} ${s.tentative ? "border-dashed" : ""} ${canEdit ? "hover:brightness-95" : "cursor-default"}`}
    >
      {shiftText(s)}
      {withClinic && s.clinicName ? <span className="opacity-70"> · {s.clinicName}</span> : null}
    </button>
  );

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <button type="button" className="btn-secondary !py-1.5" onClick={() => go(view, prev, "prev")} aria-label="Earlier">
            ←
          </button>
          <button type="button" className="btn-secondary !py-1.5" onClick={() => go(view, today, "today")}>
            Today
          </button>
          <button type="button" className="btn-secondary !py-1.5" onClick={() => go(view, next, "next")} aria-label="Later">
            →
          </button>
          <span className="text-sm font-semibold text-ink ml-2">
            {view === "week" ? `Week of ${formatDay(days[0])}` : new Date(`${anchor}T12:00:00Z`).toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" })}
          </span>
        </div>
        <div className="flex gap-1">
          {(["week", "month"] as const).map((v) => (
            <button key={v} type="button" className={v === view ? "nav-link-active !py-1.5" : "nav-link !py-1.5"} onClick={() => go(v, anchor, "range")}>
              {v === "week" ? "Week" : "Month"}
            </button>
          ))}
        </div>
      </div>

      {view === "week" ? (
        <div className="card overflow-x-auto">
          <table className="table text-sm">
            <thead>
              <tr>
                <th className="w-24">Day</th>
                {columns.map((c) => (
                  <th key={c.id} className="min-w-[9rem]">
                    {c.name}
                  </th>
                ))}
                <th className="min-w-[8rem]">Out</th>
                <th className="min-w-[9rem]">Notes</th>
              </tr>
            </thead>
            <tbody>
              {days.map((day) => {
                const list = byDay.get(day) ?? [];
                const cell = (items: ShiftView[], clinicId: string | null, kind: ShiftKind) => (
                  <td
                    className={`align-top ${canEdit ? "cursor-pointer hover:bg-surface-alt" : ""}`}
                    onClick={() => open(null, day, clinicId, kind)}
                    title={canEdit ? "Add a line" : undefined}
                  >
                    {items.map((s) => chip(s))}
                  </td>
                );
                return (
                  <tr key={day} className={day === today ? "bg-brand-50/40" : undefined}>
                    <td className="whitespace-nowrap font-medium align-top">{dayLabel(day)}</td>
                    {columns.map((c) => (
                      <Cell key={c.id}>{cell(list.filter((s) => s.clinicId === c.id), c.id, "on_site")}</Cell>
                    ))}
                    {cell(list.filter((s) => s.kind === "out"), null, "out")}
                    {cell(list.filter((s) => s.kind === "note" && !s.clinicId), null, "note")}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="card overflow-x-auto">
          <div className="grid grid-cols-7 min-w-[56rem]">
            {["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((d) => (
              <div key={d} className="px-2 py-1.5 text-xs font-semibold text-ink-muted border-b border-line">
                {d}
              </div>
            ))}
            {days.map((day) => {
              const list = byDay.get(day) ?? [];
              const inMonth = day.slice(0, 7) === anchor.slice(0, 7);
              return (
                <div
                  key={day}
                  className={`min-h-[7rem] border-b border-r border-line p-1.5 ${inMonth ? "" : "bg-surface-alt"} ${day === today ? "ring-2 ring-inset ring-brand-200" : ""}`}
                >
                  <button type="button" className="text-xs font-semibold text-ink-muted hover:underline" onClick={() => go("week", day, "open_week")}>
                    {Number(day.slice(8))}
                  </button>
                  <div className="mt-1">
                    {list.slice(0, 4).map((s) => chip(s, true))}
                    {list.length > 4 && (
                      <button type="button" className="text-xs text-ink-subtle hover:underline" onClick={() => go("week", day, "open_week")}>
                        +{list.length - 4} more
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {draft && (
        <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/30 p-4" role="dialog" aria-modal="true" aria-label="Schedule line">
          <form onSubmit={save} className="card-pad w-full max-w-md space-y-3 bg-white">
            <h3 className="text-base font-semibold text-ink">{draft.id ? "Change this line" : "Add to the schedule"}</h3>
            <div className="grid grid-cols-2 gap-3">
              <label className="block">
                <span className="label">Day</span>
                <input type="date" className="input" value={draft.day} onChange={(e) => setDraft({ ...draft, day: e.target.value })} required />
              </label>
              <label className="block">
                <span className="label">What</span>
                <select className="input" value={draft.kind} onChange={(e) => setDraft({ ...draft, kind: e.target.value as ShiftKind })}>
                  {SHIFT_KINDS.map((k) => (
                    <option key={k} value={k}>
                      {SHIFT_KIND_LABEL[k]}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            {draft.kind !== "note" && (
              <label className="block">
                <span className="label">Who</span>
                <select className="input" value={draft.personKey} onChange={(e) => setDraft({ ...draft, personKey: e.target.value })}>
                  <option value="">Someone not in RevOS (type the name below)</option>
                  {people.map((p) => (
                    <option key={p.key} value={p.key}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {(draft.kind === "note" || !draft.personKey) && (
              <label className="block">
                <span className="label">{draft.kind === "note" ? "Note" : "Name"}</span>
                <input className="input" maxLength={120} value={draft.label} onChange={(e) => setDraft({ ...draft, label: e.target.value })} />
              </label>
            )}
            {draft.kind !== "out" && (
              <label className="block">
                <span className="label">Clinic{draft.kind === "note" ? " (optional)" : ""}</span>
                <select className="input" value={draft.clinicId} onChange={(e) => setDraft({ ...draft, clinicId: e.target.value })}>
                  <option value="">{draft.kind === "note" ? "Not at a clinic" : "Pick a clinic"}</option>
                  {clinics.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <div className="grid grid-cols-2 gap-3 items-end">
              <label className="block">
                <span className="label">Hours (optional)</span>
                <input className="input" maxLength={20} placeholder="9-3" value={draft.hours} onChange={(e) => setDraft({ ...draft, hours: e.target.value })} />
              </label>
              <label className="flex items-center gap-2 text-sm pb-2">
                <input type="checkbox" checked={draft.tentative} onChange={(e) => setDraft({ ...draft, tentative: e.target.checked })} />
                Not confirmed yet
              </label>
            </div>
            {error && <div className="text-sm text-red-600 bg-red-50 border border-red-100 rounded-md px-3 py-2">{error}</div>}
            <div className="flex items-center justify-between gap-2 pt-1">
              {draft.id ? (
                <button type="button" className="btn-ghost text-red-600" disabled={saving} onClick={remove}>
                  Remove
                </button>
              ) : (
                <span />
              )}
              <div className="flex gap-2">
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => {
                    trackSchedule("ui.team_schedule.cancel_line");
                    setDraft(null);
                  }}
                >
                  Cancel
                </button>
                <button type="submit" className="btn-primary" disabled={saving}>
                  {saving ? "Saving…" : "Save"}
                </button>
              </div>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}

function Cell({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}
