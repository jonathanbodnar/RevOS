"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { trackEvent } from "@/components/track";

type Day = { day: string; clinicId: string | null; clinicName: string | null; source: "schedule" | "default" | "off" | "none"; hours: string | null; inMonth: boolean };
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
/** Columns Monday first. */
const COLS = [1, 2, 3, 4, 5, 6, 0];
const PALETTE = ["bg-sky-100 text-sky-900", "bg-emerald-100 text-emerald-900", "bg-amber-100 text-amber-900", "bg-violet-100 text-violet-900", "bg-rose-100 text-rose-900", "bg-teal-100 text-teal-900", "bg-lime-100 text-lime-900"];

/**
 * An implementor's month: where they are each day (usual clinic, a scheduled
 * clinic, or off), and the editor that moves them for a day or a few.
 */
export function ImplementorCalendar(props: {
  implementorId: string;
  month: string;
  today: string;
  clinics: { id: string; name: string }[];
  defaultClinicId: string | null;
  workDays: number[];
  days: Day[];
}) {
  const router = useRouter();
  const [, startTransition] = useTransition();
  const [from, setFrom] = useState(props.today);
  const [to, setTo] = useState(props.today);
  const [set, setSet] = useState<string>(props.clinics[0]?.id ?? "off");
  const [hours, setHours] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const color = new Map(props.clinics.map((c, i) => [c.id, PALETTE[i % PALETTE.length]]));

  async function save() {
    setBusy(true);
    setMsg(null);
    trackEvent("ui.admin_implementor.days_set", { detail: set === "off" || set === "default" ? set : "clinic" });
    try {
      const res = await fetch(`/api/admin/implementors/${props.implementorId}/days`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ from, to: to < from ? from : to, set, hours: hours.trim() || null }),
      });
      const d = (await res.json().catch(() => ({}))) as { error?: string; data?: { days: number } };
      if (!res.ok) throw new Error(d.error || `Failed (${res.status})`);
      setMsg({ ok: true, text: `Saved ${d.data?.days ?? ""} day${d.data?.days === 1 ? "" : "s"}.` });
      startTransition(() => router.refresh());
    } catch (e) {
      const text = e instanceof Error ? e.message : "Failed";
      setMsg({ ok: false, text });
      trackEvent("ui.admin_implementor.error", { detail: `days:${text}` });
    } finally {
      setBusy(false);
    }
  }

  async function setWorkDays(next: number[]) {
    trackEvent("ui.admin_implementor.work_days", { detail: next.join(",") });
    const res = await fetch(`/api/admin/implementors/${props.implementorId}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ workDays: next }) }).catch(() => null);
    if (!res?.ok) {
      setMsg({ ok: false, text: "Couldn't save the work days. Try again." });
      trackEvent("ui.admin_implementor.error", { detail: `work_days:${res?.status ?? "network"}` });
    }
    startTransition(() => router.refresh());
  }

  const go = (delta: number) => {
    const [y, m] = props.month.split("-").map(Number);
    const d = new Date(Date.UTC(y, m - 1 + delta, 1));
    const next = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
    trackEvent("ui.admin_implementor.month", { detail: next });
    router.push(`?month=${next}`);
  };
  const label = new Date(`${props.month}-01T12:00:00Z`).toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
  const usual = props.clinics.find((c) => c.id === props.defaultClinicId)?.name ?? null;

  return (
    <div className="space-y-4">
      <section className="card-pad space-y-2">
        <div className="text-sm text-slate-700">
          Usual clinic: <b>{usual ?? "none"}</b> (change it on the Implementors page). Works:
        </div>
        <div className="flex flex-wrap gap-3">
          {[1, 2, 3, 4, 5, 6, 0].map((d) => (
            <label key={d} className="flex items-center gap-1 text-sm">
              <input
                type="checkbox"
                checked={props.workDays.includes(d)}
                onChange={(e) => void setWorkDays(e.target.checked ? [...props.workDays, d] : props.workDays.filter((x) => x !== d))}
              />
              {WEEKDAYS[d]}
            </label>
          ))}
        </div>
      </section>

      <section className="card-pad space-y-3">
        <div className="flex items-center justify-between">
          <button className="btn-secondary !py-1" onClick={() => go(-1)}>
            ←
          </button>
          <div className="font-semibold text-slate-900">{label}</div>
          <button className="btn-secondary !py-1" onClick={() => go(1)}>
            →
          </button>
        </div>
        <div className="grid grid-cols-7 gap-1 text-xs">
          {COLS.map((d) => (
            <div key={d} className="text-center font-medium text-slate-500 py-1">
              {WEEKDAYS[d]}
            </div>
          ))}
          {props.days.map((d) => {
            const picked = d.day >= from && d.day <= (to < from ? from : to);
            return (
              <button
                key={d.day}
                type="button"
                onClick={(e) => {
                  trackEvent("ui.admin_implementor.day_pick", { detail: e.shiftKey ? "range" : "day" });
                  // Click: that day. Shift-click: through that day.
                  if (e.shiftKey && d.day >= from) setTo(d.day);
                  else {
                    setFrom(d.day);
                    setTo(d.day);
                  }
                }}
                className={`min-h-[64px] rounded border p-1 text-left ${d.inMonth ? "bg-white" : "bg-slate-50 opacity-60"} ${picked ? "ring-2 ring-indigo-400" : "border-slate-200"} ${d.day === props.today ? "border-indigo-400" : ""}`}
              >
                <div className="text-[11px] text-slate-500">{Number(d.day.slice(8))}</div>
                {d.clinicId ? (
                  <div className={`mt-1 rounded px-1 ${color.get(d.clinicId) ?? "bg-slate-100"} ${d.source === "default" ? "opacity-70" : "font-semibold"}`}>
                    {d.clinicName}
                    {d.hours ? ` ${d.hours}` : ""}
                  </div>
                ) : d.source === "off" ? (
                  <div className="mt-1 rounded bg-red-50 px-1 text-red-700">Off</div>
                ) : null}
              </button>
            );
          })}
        </div>
        <p className="text-xs text-slate-500">Faded: their usual clinic. Bold: on the schedule. Click a day, shift-click to pick through another.</p>
      </section>

      <section className="card-pad space-y-3">
        <div className="font-semibold text-slate-900">Move them</div>
        <div className="flex flex-wrap items-end gap-2">
          <label className="text-sm">
            From <input type="date" className="input ml-1" value={from} onChange={(e) => setFrom(e.target.value)} />
          </label>
          <label className="text-sm">
            Through <input type="date" className="input ml-1" value={to} onChange={(e) => setTo(e.target.value)} />
          </label>
          <label className="text-sm">
            To{" "}
            <select className="input ml-1" value={set} onChange={(e) => setSet(e.target.value)}>
              {props.clinics.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
              <option value="off">Off</option>
              <option value="default">Back to their usual clinic</option>
            </select>
          </label>
          {set !== "off" && set !== "default" && (
            <label className="text-sm">
              Hours <input className="input ml-1 w-28" placeholder="9-3" value={hours} onChange={(e) => setHours(e.target.value)} />
            </label>
          )}
          <button className="btn-primary" disabled={busy} onClick={() => void save()}>
            {busy ? "Saving…" : "Save"}
          </button>
        </div>
        {msg && <p className={`text-sm ${msg.ok ? "text-emerald-700" : "text-red-700"}`}>{msg.text}</p>}
        <p className="text-xs text-slate-500">
          This replaces what the team schedule had for them on those days. Their flash form opens on the clinic shown each day.
        </p>
      </section>
    </div>
  );
}
