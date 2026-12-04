"use client";

import Link from "next/link";
import { useState } from "react";

type Row = { clinicId: string; name: string; workDays: number; booked: number | null; showed: number | null };

const toNum = (v: string): number | null => (v.trim() === "" ? null : Math.max(0, Math.round(Number(v))));
const toStr = (n: number | null) => (n === null ? "" : String(n));

export function GoalsClient({
  month,
  monthLabel,
  clinics,
  callerGoals,
}: {
  month: string;
  monthLabel: string;
  clinics: Row[];
  callerGoals: { dials: number | null; booked: number | null };
}) {
  const [rows, setRows] = useState(clinics.map((c) => ({ ...c, bookedS: toStr(c.booked), showedS: toStr(c.showed) })));
  const [dials, setDials] = useState(toStr(callerGoals.dials));
  const [booked, setBooked] = useState(toStr(callerGoals.booked));
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const totalBooked = rows.reduce((s, r) => s + (toNum(r.bookedS) ?? 0), 0);
  const totalShowed = rows.reduce((s, r) => s + (toNum(r.showedS) ?? 0), 0);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setMsg(null);
    const res = await fetch("/api/call-center/goals", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        month,
        clinics: rows.map((r) => ({ clinicId: r.clinicId, booked: toNum(r.bookedS), showed: toNum(r.showedS) })),
        callerGoals: { dials: toNum(dials), booked: toNum(booked) },
      }),
    });
    setBusy(false);
    if (!res.ok) {
      const d = (await res.json().catch(() => ({}))) as { error?: string };
      setMsg({ ok: false, text: d.error || "Could not save the goals." });
      return;
    }
    setMsg({ ok: true, text: `${monthLabel} goals saved.` });
  }

  return (
    <form onSubmit={save} className="space-y-5">
      <div className="card overflow-x-auto">
        <div className="px-6 pt-5 pb-1 section-title">{monthLabel} goals by clinic</div>
        <div className="px-6 pb-3 text-sm text-ink-muted">
          Consults booked and shows for the month. The Team report paces them over each clinic&apos;s work days. Leave
          both blank for no goal.
        </div>
        <table className="table">
          <thead>
            <tr>
              <th>Clinic</th>
              <th className="!text-right">Work days</th>
              <th className="!text-right">Consults booked</th>
              <th className="!text-right">Shows</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && (
              <tr>
                <td colSpan={4} className="text-ink-muted">
                  No clinics to set goals for.
                </td>
              </tr>
            )}
            {rows.map((r, i) => (
              <tr key={r.clinicId}>
                <td className="font-medium">{r.name}</td>
                <td className="text-right tabular-nums text-ink-muted">{r.workDays}</td>
                {(["bookedS", "showedS"] as const).map((k) => (
                  <td key={k} className="text-right">
                    <input
                      aria-label={`${r.name} ${k === "bookedS" ? "consults booked" : "shows"} goal`}
                      className="input !w-28 text-right tabular-nums ml-auto"
                      inputMode="numeric"
                      value={r[k]}
                      onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, [k]: e.target.value.replace(/[^\d]/g, "") } : x)))}
                    />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
          {rows.length > 1 && (
            <tbody>
              <tr className="font-semibold bg-surface-base/60">
                <td>All clinics</td>
                <td />
                <td className="text-right tabular-nums">
                  <span className="pr-3">{totalBooked}</span>
                </td>
                <td className="text-right tabular-nums">
                  <span className="pr-3">{totalShowed}</span>
                </td>
              </tr>
            </tbody>
          )}
        </table>
      </div>

      <div className="card-pad space-y-3">
        <div>
          <div className="section-title">Each caller, each day</div>
          <div className="section-subtitle">
            Across all their clinics. The Team report and each caller&apos;s Report tab show who is short. Applies to every
            month.
          </div>
        </div>
        <div className="flex flex-wrap gap-4">
          <label className="block">
            <span className="label">Dials a day</span>
            <input className="input !w-32 tabular-nums" inputMode="numeric" value={dials} onChange={(e) => setDials(e.target.value.replace(/[^\d]/g, ""))} />
          </label>
          <label className="block">
            <span className="label">Booked a day</span>
            <input className="input !w-32 tabular-nums" inputMode="numeric" value={booked} onChange={(e) => setBooked(e.target.value.replace(/[^\d]/g, ""))} />
          </label>
        </div>
      </div>

      {msg && (
        <div className={`text-sm rounded-md px-3 py-2 border ${msg.ok ? "text-emerald-800 bg-emerald-50 border-emerald-100" : "text-red-600 bg-red-50 border-red-100"}`}>
          {msg.text}
          {msg.ok && (
            <>
              {" "}
              <Link className="underline font-medium" href="/call-center/team">
                Back to the Team report
              </Link>
            </>
          )}
        </div>
      )}
      <button className="btn-primary" disabled={busy}>
        {busy ? "Saving…" : "Save goals"}
      </button>
    </form>
  );
}
