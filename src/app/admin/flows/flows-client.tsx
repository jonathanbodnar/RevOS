"use client";

import Link from "next/link";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { trackEvent } from "@/components/track";

export type FlowsData = {
  texting: { on: boolean; offers: boolean; accountConsents: number };
  flows: { key: string; label: string; help: string }[];
  clinics: { id: string; name: string; paused: string[] }[];
  push: {
    customerId: string;
    clinicId: string | null;
    clinic: string;
    name: string;
    via: "flash" | "plan";
    soldAt: string;
    daysWaiting: number;
    requestsSent: number;
    nextRequestAt: string | null;
  }[];
  winBack: {
    id: string;
    customerId: string;
    clinicId: string | null;
    clinic: string;
    name: string;
    endedAt: string;
    step: number;
    nextAt: string | null;
    status: string;
    stopReason: string | null;
  }[];
  fees: {
    id: string;
    clinic: string;
    name: string;
    customerId: string | null;
    kind: string;
    amountCents: number;
    apptAt: string;
    status: string;
    statusLabel: string;
    error: string | null;
    /** An unconfirmed try, or one stuck "charging": it can be looked up in Fortis. */
    canCheck: boolean;
  }[];
  events: { id: string; flow: string; status: string; detail: string | null; at: string; name: string; clinic: string }[];
};

const money = (cents: number) => (cents / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });
const when = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "";
const day = (iso: string) => new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });

const STOP_LABEL: Record<string, string> = {
  card_added: "Card added",
  all_sent: "All steps sent",
  booked: "Booked",
  opted_out: "Replied STOP",
  new_plan: "Started a new plan",
  do_not_call: "Do not call",
  no_phone: "No mobile number",
  no_clinic: "No clinic",
  inactive: "Inactive",
  disputed: "Disputed a charge",
};
const EVENT_STATUS: Record<string, string> = {
  sent: "badge-green",
  queued: "badge-yellow",
  skipped: "badge-slate",
  failed: "badge-red",
  pending: "badge-slate",
};
const SKIP_LABEL: Record<string, string> = {
  no_consent: "no consent for this kind of text",
  opted_out: "replied STOP",
  no_phone: "no mobile number",
  marketing_off: "offers are off",
  monthly_cap: "4 offers this month already",
  texting_off: "texting is off",
};

export function FlowsClient({ data }: { data: FlowsData }) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [paused, setPaused] = useState(() => new Map(data.clinics.map((c) => [c.id, new Set(c.paused)])));

  async function togglePause(clinicId: string, flow: string, on: boolean) {
    const key = `${clinicId}:${flow}`;
    setBusy(key);
    setError(null);
    trackEvent("ui.admin_flows.pause", { target: clinicId, detail: `${flow}:${on ? "on" : "off"}` });
    try {
      const res = await fetch("/api/admin/flows/pause", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clinicId, flow, paused: !on }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error ?? "Couldn't save that.");
      setPaused((prev) => new Map(prev).set(clinicId, new Set(json.data.pausedFlows as string[])));
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Couldn't save that.";
      setError(msg);
      trackEvent("ui.admin_flows.error", { target: clinicId, detail: `pause: ${msg}` });
    } finally {
      setBusy(null);
    }
  }

  async function decide(feeId: string, action: "approve" | "waive" | "check") {
    if (action === "approve" && !window.confirm("Charge this fee to the card on file now?")) return;
    setBusy(feeId);
    setError(null);
    setNote(null);
    trackEvent("ui.admin_flows.fee", { target: feeId, detail: action });
    try {
      const res = await fetch(`/api/admin/flows/fees/${feeId}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error ?? "That didn't work.");
      setNote(json.data.message);
      router.refresh();
    } catch (e) {
      const msg = e instanceof Error ? e.message : "That didn't work.";
      setError(msg);
      trackEvent("ui.admin_flows.error", { target: feeId, detail: `fee ${action}: ${msg}` });
    } finally {
      setBusy(null);
    }
  }

  const openFees = data.fees.filter((f) => ["pending", "declined", "unknown", "charging"].includes(f.status));
  const doneFees = data.fees.filter((f) => !openFees.includes(f));
  const activeWinBack = data.winBack.filter((w) => w.status === "active");
  const pastWinBack = data.winBack.filter((w) => w.status !== "active");

  return (
    <div className="space-y-6">
      {!data.texting.on && (
        <div className="card-pad border-amber-200 bg-amber-50/60 text-sm text-amber-900">
          Texting is off (Call center → Texting), so no flow texts go out. Win-back still puts patients back on the call
          desk, and no-show fees still wait here for approval.
        </div>
      )}
      {data.texting.on && !data.texting.offers && (
        <div className="card-pad border-slate-200 bg-slate-50 text-sm text-slate-700">
          Offers are off, so win-back sends no texts (it still puts patients back on the desk).
        </div>
      )}
      {error && <div className="card-pad border-red-200 bg-red-50/60 text-sm text-red-900">{error}</div>}
      {note && <div className="card-pad border-emerald-200 bg-emerald-50/60 text-sm text-emerald-900">{note}</div>}

      <section className="card-pad space-y-3">
        <h2 className="text-base font-semibold text-slate-900">Flows at each clinic</h2>
        <p className="text-sm text-slate-500">
          Untick a flow to pause it at that clinic. {data.texting.accountConsents} patient
          {data.texting.accountConsents === 1 ? " has" : "s have"} agreed to account texts so far (the box on the pay page,
          the save-card page or the text sign-up page).
        </p>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs uppercase tracking-wider text-slate-500">
                <th className="py-2 pr-3">Clinic</th>
                {data.flows.map((f) => (
                  <th key={f.key} className="py-2 px-2 font-medium" title={f.help}>
                    {f.label}
                  </th>
                ))}
                <th className="py-2 pl-2" />
              </tr>
            </thead>
            <tbody>
              {data.clinics.map((c) => (
                <tr key={c.id} className="border-t border-slate-100">
                  <td className="py-2 pr-3 font-medium text-slate-800">{c.name}</td>
                  {data.flows.map((f) => {
                    const on = !paused.get(c.id)?.has(f.key);
                    return (
                      <td key={f.key} className="py-2 px-2">
                        <input
                          type="checkbox"
                          aria-label={`${f.label} at ${c.name}`}
                          checked={on}
                          disabled={busy === `${c.id}:${f.key}`}
                          onChange={(e) => void togglePause(c.id, f.key, e.target.checked)}
                        />
                      </td>
                    );
                  })}
                  <td className="py-2 pl-2 text-right">
                    <Link className="text-indigo-700 underline" href={`/admin/flows/${c.id}`}>
                      Wording and timing
                    </Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <ul className="text-xs text-slate-500 space-y-1">
          {data.flows.map((f) => (
            <li key={f.key}>
              <span className="font-medium text-slate-700">{f.label}:</span> {f.help}
            </li>
          ))}
        </ul>
      </section>

      <section className="card-pad space-y-3">
        <h2 className="text-base font-semibold text-slate-900">No-show and late-cancel fees ({openFees.length} open)</h2>
        <p className="text-sm text-slate-500">
          Made when the desk marks a no-show or a late cancel. Nothing is charged until you approve. Approving charges the
          card on file once.
        </p>
        {openFees.length === 0 ? (
          <p className="text-sm text-slate-500">Nothing waiting.</p>
        ) : (
          <FeeTable fees={openFees} busy={busy} onDecide={decide} />
        )}
        {doneFees.length > 0 && (
          <details onToggle={(e) => (e.currentTarget as HTMLDetailsElement).open && trackEvent("ui.admin_flows.section", { detail: "fees_done" })}>
            <summary className="cursor-pointer text-sm text-slate-600">Decided in the last 30 days ({doneFees.length})</summary>
            <FeeTable fees={doneFees} busy={busy} onDecide={decide} />
          </details>
        )}
      </section>

      <section className="card-pad space-y-3">
        <h2 className="text-base font-semibold text-slate-900">Push: sold, no card ({data.push.length})</h2>
        <p className="text-sm text-slate-500">
          Sold on a flash report (Sold or Push), or on a plan, with no card on file. Card requests text them a save-card
          link on the clinic&apos;s schedule until a card arrives.
        </p>
        {data.push.length === 0 ? (
          <p className="text-sm text-slate-500">Nobody is waiting on a card.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs uppercase tracking-wider text-slate-500">
                  <th className="py-2 pr-3">Patient</th>
                  <th className="py-2 pr-3">Clinic</th>
                  <th className="py-2 pr-3">Sold</th>
                  <th className="py-2 pr-3">Waiting</th>
                  <th className="py-2 pr-3">Card requests</th>
                </tr>
              </thead>
              <tbody>
                {data.push.map((p) => (
                  <tr key={p.customerId} className="border-t border-slate-100">
                    <td className="py-2 pr-3 text-slate-800">{p.name}</td>
                    <td className="py-2 pr-3 text-slate-600">{p.clinic}</td>
                    <td className="py-2 pr-3 text-slate-600">
                      {day(p.soldAt)} <span className="text-xs text-slate-400">({p.via === "flash" ? "flash report" : "plan"})</span>
                    </td>
                    <td className={`py-2 pr-3 tabular-nums ${p.daysWaiting >= 7 ? "text-red-700 font-medium" : "text-slate-700"}`}>
                      {p.daysWaiting} day{p.daysWaiting === 1 ? "" : "s"}
                    </td>
                    <td className="py-2 pr-3 text-slate-600">
                      {p.requestsSent} sent{p.nextRequestAt ? ` · next ${when(p.nextRequestAt)}` : ""}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="card-pad space-y-3">
        <h2 className="text-base font-semibold text-slate-900">Win-back ({activeWinBack.length} in progress)</h2>
        <p className="text-sm text-slate-500">
          After a patient&apos;s last plan ends: back on the call desk (and an offer text if they agreed to offers), then a
          follow-up. It stops when they book, start a new plan or reply STOP.
        </p>
        <WinBackTable rows={activeWinBack} />
        {pastWinBack.length > 0 && (
          <details onToggle={(e) => (e.currentTarget as HTMLDetailsElement).open && trackEvent("ui.admin_flows.section", { detail: "winback_done" })}>
            <summary className="cursor-pointer text-sm text-slate-600">Finished or stopped in the last 60 days ({pastWinBack.length})</summary>
            <WinBackTable rows={pastWinBack} />
          </details>
        )}
      </section>

      <section className="card-pad space-y-3">
        <h2 className="text-base font-semibold text-slate-900">Latest flow texts</h2>
        {data.events.length === 0 ? (
          <p className="text-sm text-slate-500">No flow texts yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs uppercase tracking-wider text-slate-500">
                  <th className="py-2 pr-3">When</th>
                  <th className="py-2 pr-3">Flow</th>
                  <th className="py-2 pr-3">Patient</th>
                  <th className="py-2 pr-3">Result</th>
                </tr>
              </thead>
              <tbody>
                {data.events.map((e) => (
                  <tr key={e.id} className="border-t border-slate-100">
                    <td className="py-2 pr-3 text-slate-600 whitespace-nowrap">{when(e.at)}</td>
                    <td className="py-2 pr-3 text-slate-800">{e.flow}</td>
                    <td className="py-2 pr-3 text-slate-600">
                      {e.name}
                      {e.clinic ? <span className="text-xs text-slate-400"> · {e.clinic}</span> : null}
                    </td>
                    <td className="py-2 pr-3">
                      <span className={EVENT_STATUS[e.status] ?? "badge-slate"}>{e.status}</span>
                      {e.detail ? <span className="ml-2 text-xs text-slate-500">{SKIP_LABEL[e.detail] ?? e.detail}</span> : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

function FeeTable({ fees, busy, onDecide }: { fees: FlowsData["fees"]; busy: string | null; onDecide: (id: string, a: "approve" | "waive" | "check") => void }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-xs uppercase tracking-wider text-slate-500">
            <th className="py-2 pr-3">Patient</th>
            <th className="py-2 pr-3">Clinic</th>
            <th className="py-2 pr-3">Appointment</th>
            <th className="py-2 pr-3">Fee</th>
            <th className="py-2 pr-3">Status</th>
            <th className="py-2" />
          </tr>
        </thead>
        <tbody>
          {fees.map((f) => {
            const canDecide = f.status === "pending" || f.status === "declined";
            return (
              <tr key={f.id} className="border-t border-slate-100 align-top">
                <td className="py-2 pr-3 text-slate-800">
                  {f.name}
                  {!f.customerId && <div className="text-xs text-amber-700">Not a patient yet: no card on file</div>}
                </td>
                <td className="py-2 pr-3 text-slate-600">{f.clinic}</td>
                <td className="py-2 pr-3 text-slate-600 whitespace-nowrap">{when(f.apptAt)}</td>
                <td className="py-2 pr-3 text-slate-800 whitespace-nowrap">
                  {f.kind} · {money(f.amountCents)}
                </td>
                <td className="py-2 pr-3 text-slate-600">
                  {f.statusLabel}
                  {f.error ? <div className="text-xs text-red-700">{f.error}</div> : null}
                </td>
                <td className="py-2 text-right whitespace-nowrap">
                  {canDecide && (
                    <>
                      <button className="btn-primary !py-1 text-xs" disabled={busy === f.id || !f.customerId} onClick={() => onDecide(f.id, "approve")}>
                        Approve and charge
                      </button>{" "}
                      <button className="btn-secondary !py-1 text-xs" disabled={busy === f.id} onClick={() => onDecide(f.id, "waive")}>
                        Waive
                      </button>
                    </>
                  )}
                  {f.canCheck && (
                    <button className="btn-secondary !py-1 text-xs" disabled={busy === f.id} onClick={() => onDecide(f.id, "check")}>
                      Check in Fortis
                    </button>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function WinBackTable({ rows }: { rows: FlowsData["winBack"] }) {
  if (!rows.length) return <p className="text-sm text-slate-500">Nobody right now.</p>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-xs uppercase tracking-wider text-slate-500">
            <th className="py-2 pr-3">Patient</th>
            <th className="py-2 pr-3">Clinic</th>
            <th className="py-2 pr-3">Plan ended</th>
            <th className="py-2 pr-3">Steps done</th>
            <th className="py-2 pr-3">Next</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((w) => (
            <tr key={w.id} className="border-t border-slate-100">
              <td className="py-2 pr-3 text-slate-800">{w.name}</td>
              <td className="py-2 pr-3 text-slate-600">{w.clinic}</td>
              <td className="py-2 pr-3 text-slate-600">{day(w.endedAt)}</td>
              <td className="py-2 pr-3 text-slate-600">{w.step} of 2</td>
              <td className="py-2 pr-3 text-slate-600">
                {w.status === "active" ? when(w.nextAt) : STOP_LABEL[w.stopReason ?? ""] ?? w.stopReason ?? w.status}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
