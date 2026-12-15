"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { trackEvent } from "@/components/track";
import { OpenCustomerLink } from "../transactions/open-customer-link";
import type { ClinicOption } from "../customers/assign-clinic";
import {
  CANCEL_CHANNELS,
  CANCEL_CHANNEL_LABEL,
  CANCEL_REASONS,
  CANCEL_REASON_LABEL,
  REFUND_DECISIONS,
  REFUND_LABEL,
  type RefundDecision,
} from "@/lib/churn/vocab";

export type QueueRow = {
  id: string;
  status: string;
  statusLabel: string;
  reason: string;
  reasonLabel: string;
  channel: string;
  channelLabel: string;
  source: string;
  receivedLabel: string;
  waitingDays: number | null;
  writtenNoticeOn: string | null;
  writtenLabel: string | null;
  notes: string | null;
  outcome: string | null;
  refundText: string | null;
  saveAttemptLabel: string | null;
  decidedLabel: string | null;
  requestedBy: string | null;
  customer: { id: string; name: string; clinicId: string | null; isActive: boolean };
  clinicId: string | null;
  clinicName: string;
  plans: { ref: string; label: string }[];
  endedPlans: number;
  card: string | null;
  paidLabel: string;
  lastPaidLabel: string | null;
};

const act = (id: string, detail: string) => trackEvent("ui.admin_cancel_requests.action", { target: id, detail });
const fail = (id: string, detail: string) => trackEvent("ui.admin_cancel_requests.error", { target: id, detail });

async function post(url: string, body?: unknown, method = "POST"): Promise<string | null> {
  const res = await fetch(url, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.ok) return null;
  const d = (await res.json().catch(() => ({}))) as { error?: string };
  return d.error || "Something went wrong.";
}

export function CancelQueue({ rows, clinics }: { rows: QueueRow[]; clinics: ClinicOption[] }) {
  const router = useRouter();
  const [, startTransition] = useTransition();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<{ id: string; msg: string } | null>(null);
  const [deciding, setDeciding] = useState<QueueRow | null>(null);
  const [editing, setEditing] = useState<QueueRow | null>(null);
  const refresh = () => startTransition(() => router.refresh());

  async function run(row: QueueRow, detail: string, url: string, body?: unknown) {
    setBusy(row.id);
    setError(null);
    act(row.id, detail);
    const msg = await post(url, body);
    setBusy(null);
    if (msg) {
      setError({ id: row.id, msg });
      fail(row.id, msg);
      return false;
    }
    refresh();
    return true;
  }

  if (!rows.length) {
    return <div className="card-pad text-sm text-slate-500 text-center py-8">No cancel requests here.</div>;
  }

  return (
    <>
      <div className="card overflow-x-auto">
        <table className="table">
          <thead>
            <tr>
              <th>Patient</th>
              <th>Reason</th>
              <th>Came in</th>
              <th>Plans</th>
              <th>Card and payments</th>
              <th>Notes</th>
              <th className="text-right pr-3">Status</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id} className="align-top">
                <td className="min-w-[10rem]">
                  <OpenCustomerLink
                    customerId={r.customer.id}
                    clinicId={r.clinicId ?? r.customer.clinicId}
                    customerClinicId={r.customer.clinicId}
                    name={r.customer.name}
                    clinics={clinics}
                  />
                  <div className="text-xs text-slate-500">
                    {r.clinicName}
                    {!r.customer.isActive && <span className="badge-slate ml-1 text-[10px]">inactive</span>}
                  </div>
                </td>
                <td className="text-sm">{r.reasonLabel}</td>
                <td className="text-xs text-slate-600 whitespace-nowrap">
                  <div>
                    {r.channelLabel} · {r.receivedLabel}
                  </div>
                  <div className={r.writtenLabel ? "text-slate-500" : "text-amber-700"}>
                    {r.writtenLabel ? `In writing ${r.writtenLabel}` : "Not in writing yet"}
                  </div>
                  {r.requestedBy && <div className="text-slate-400">by {r.requestedBy}</div>}
                  {r.waitingDays !== null && (
                    <div className={r.waitingDays >= 3 ? "text-red-600 font-medium" : "text-slate-500"}>
                      Waiting {r.waitingDays} {r.waitingDays === 1 ? "day" : "days"}
                    </div>
                  )}
                </td>
                <td className="text-xs text-slate-600">
                  {r.plans.length ? (
                    r.plans.map((p) => <div key={p.ref}>{p.label}</div>)
                  ) : (
                    <span className="text-slate-400">No active plan</span>
                  )}
                  {r.endedPlans > 0 && <div className="text-slate-400">{r.endedPlans} ended</div>}
                </td>
                <td className="text-xs text-slate-600">
                  <div className={r.card ? "" : "text-amber-700"}>{r.card ?? "No card on file"}</div>
                  <div>{r.paidLabel}</div>
                  {r.lastPaidLabel && <div className="text-slate-400">{r.lastPaidLabel}</div>}
                </td>
                <td className="text-xs text-slate-600 max-w-[16rem] whitespace-pre-wrap">{r.notes || "—"}</td>
                <td className="text-right pr-3 text-xs">
                  <div className="font-medium text-slate-800">{r.statusLabel}</div>
                  {r.saveAttemptLabel && <div className="text-slate-500">{r.saveAttemptLabel}</div>}
                  {r.decidedLabel && <div className="text-slate-500">{r.decidedLabel}</div>}
                  {r.refundText && <div className="text-slate-500">{r.refundText}</div>}
                  <div className="flex justify-end gap-1 mt-1 flex-wrap">
                    {r.status === "open" && (
                      <button
                        className="btn-ghost text-xs px-2 py-1"
                        disabled={busy === r.id}
                        onClick={() => {
                          if (!confirm("Put this patient on the clinic's call desk to offer a pause first?")) return;
                          void run(r, "save_attempt", `/api/admin/cancel-requests/${r.id}/save-attempt`);
                        }}
                      >
                        Save attempt
                      </button>
                    )}
                    {(r.status === "open" || r.status === "save_attempt" || r.status === "deciding") && (
                      <button
                        className="btn-primary text-xs px-2 py-1"
                        disabled={busy === r.id}
                        onClick={() => {
                          act(r.id, "decide_open");
                          setDeciding(r);
                        }}
                      >
                        Decide
                      </button>
                    )}
                    {r.status === "decided" && (
                      <button
                        className="btn-primary text-xs px-2 py-1"
                        disabled={busy === r.id}
                        onClick={() => {
                          if (!confirm("The refund is done? Close this request.")) return;
                          void run(r, "close", `/api/admin/cancel-requests/${r.id}/close`);
                        }}
                      >
                        Refund done, close
                      </button>
                    )}
                    <button
                      className="btn-ghost text-xs px-2 py-1"
                      onClick={() => {
                        act(r.id, "edit_open");
                        setEditing(r);
                      }}
                    >
                      Edit
                    </button>
                  </div>
                  {error?.id === r.id && <div className="text-red-600 mt-1">{error.msg}</div>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {deciding && (
        <DecideDialog
          row={deciding}
          onClose={() => {
            act(deciding.id, "decide_cancel");
            setDeciding(null);
          }}
          onDone={() => {
            setDeciding(null);
            refresh();
          }}
        />
      )}
      {editing && (
        <EditDialog
          row={editing}
          onClose={() => setEditing(null)}
          onDone={() => {
            setEditing(null);
            refresh();
          }}
        />
      )}
    </>
  );
}

function DecideDialog({ row, onClose, onDone }: { row: QueueRow; onClose: () => void; onDone: () => void }) {
  const [outcome, setOutcome] = useState<"cancelled" | "kept">("cancelled");
  const [plans, setPlans] = useState<string[]>(row.plans.map((p) => p.ref));
  const [refund, setRefund] = useState<RefundDecision | "">("");
  const [amount, setAmount] = useState("");
  const [written, setWritten] = useState(row.writtenNoticeOn ?? "");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit() {
    setError(null);
    const cents = amount.trim() ? Math.round(Number(amount.replace(/[$,]/g, "")) * 100) : null;
    if (outcome === "cancelled" && !refund) return setError("Pick a refund decision.");
    if (outcome === "cancelled" && refund === "partial" && !(cents && cents > 0)) return setError("Enter the refund amount.");
    setBusy(true);
    act(row.id, `decide:${outcome}${outcome === "cancelled" ? `:${refund}` : ""}`);
    const msg = await post(`/api/admin/cancel-requests/${row.id}/decide`, {
      outcome,
      plans: outcome === "cancelled" ? plans : [],
      refundDecision: outcome === "cancelled" ? refund : null,
      refundCents: outcome === "cancelled" && refund === "partial" ? cents : null,
      writtenNoticeOn: written || null,
      note: note.trim() || null,
    });
    setBusy(false);
    if (msg) {
      setError(msg);
      fail(row.id, msg);
      return;
    }
    onDone();
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4">
      <div className="card-pad w-full max-w-lg bg-white space-y-3">
        <h3 className="text-sm font-semibold text-slate-900">Decide: {row.customer.name}</h3>
        <div className="flex gap-4 text-sm">
          <label className="flex items-center gap-1.5">
            <input type="radio" checked={outcome === "cancelled"} onChange={() => setOutcome("cancelled")} />
            Cancel
          </label>
          <label className="flex items-center gap-1.5">
            <input type="radio" checked={outcome === "kept"} onChange={() => setOutcome("kept")} />
            Keep (they&apos;re staying)
          </label>
        </div>

        {outcome === "cancelled" && (
          <>
            <div>
              <div className="label">Stop billing for</div>
              {row.plans.length ? (
                row.plans.map((p) => (
                  <label key={p.ref} className="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={plans.includes(p.ref)}
                      onChange={(e) => setPlans(e.target.checked ? [...plans, p.ref] : plans.filter((x) => x !== p.ref))}
                    />
                    {p.label}
                  </label>
                ))
              ) : (
                <p className="text-xs text-slate-500">No active plan to stop.</p>
              )}
              <p className="text-xs text-slate-500 mt-1">
                Billing stops right away. With no plan left, the patient is marked inactive.
              </p>
            </div>
            <div>
              <div className="label">Refund</div>
              <div className="flex flex-wrap gap-3 text-sm">
                {REFUND_DECISIONS.map((d) => (
                  <label key={d} className="flex items-center gap-1.5">
                    <input type="radio" checked={refund === d} onChange={() => setRefund(d)} />
                    {REFUND_LABEL[d]}
                  </label>
                ))}
              </div>
              {refund === "partial" && (
                <input
                  className="input w-36 mt-2"
                  placeholder="Amount ($)"
                  inputMode="decimal"
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                />
              )}
              {refund && refund !== "none" && (
                <p className="text-xs text-slate-500 mt-1">
                  Issue the refund from the patient&apos;s Transactions, then close this request.
                </p>
              )}
            </div>
          </>
        )}

        <div>
          <label className="label" htmlFor="decide-written">
            Came in writing on
          </label>
          <input id="decide-written" type="date" className="input w-44" value={written} onChange={(e) => setWritten(e.target.value)} />
        </div>
        <div>
          <label className="label" htmlFor="decide-note">
            Add a note (optional)
          </label>
          <textarea id="decide-note" className="input w-full text-sm" rows={2} maxLength={2000} value={note} onChange={(e) => setNote(e.target.value)} />
        </div>
        {error && <p className="text-xs text-red-600">{error}</p>}
        <div className="flex justify-end gap-2 pt-1">
          <button className="btn-ghost text-xs px-3 py-1" onClick={onClose}>
            Back
          </button>
          <button className="btn-primary text-xs px-3 py-1" onClick={submit} disabled={busy}>
            {busy ? "Saving…" : outcome === "kept" ? "Keep them" : "Cancel billing"}
          </button>
        </div>
      </div>
    </div>
  );
}

function EditDialog({ row, onClose, onDone }: { row: QueueRow; onClose: () => void; onDone: () => void }) {
  const [reason, setReason] = useState(row.reason);
  const [channel, setChannel] = useState(row.channel);
  const [written, setWritten] = useState(row.writtenNoticeOn ?? "");
  const [notes, setNotes] = useState(row.notes ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit() {
    setBusy(true);
    setError(null);
    act(row.id, "edit");
    const msg = await post(
      `/api/admin/cancel-requests/${row.id}`,
      { reason, channel, writtenNoticeOn: written || null, notes: notes.trim() || null },
      "PATCH",
    );
    setBusy(false);
    if (msg) {
      setError(msg);
      fail(row.id, msg);
      return;
    }
    onDone();
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4">
      <div className="card-pad w-full max-w-md bg-white space-y-3">
        <h3 className="text-sm font-semibold text-slate-900">Edit request: {row.customer.name}</h3>
        <div>
          <label className="label" htmlFor="edit-reason">
            Reason
          </label>
          <select id="edit-reason" className="input w-full text-sm" value={reason} onChange={(e) => setReason(e.target.value)}>
            {CANCEL_REASONS.map((r) => (
              <option key={r} value={r}>
                {CANCEL_REASON_LABEL[r]}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className="label" htmlFor="edit-channel">
            How it came in
          </label>
          <select id="edit-channel" className="input w-full text-sm" value={channel} onChange={(e) => setChannel(e.target.value)}>
            {CANCEL_CHANNELS.map((c) => (
              <option key={c} value={c}>
                {CANCEL_CHANNEL_LABEL[c]}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className="label" htmlFor="edit-written">
            Came in writing on
          </label>
          <input id="edit-written" type="date" className="input w-44" value={written} onChange={(e) => setWritten(e.target.value)} />
        </div>
        <div>
          <label className="label" htmlFor="edit-notes">
            Notes
          </label>
          <textarea id="edit-notes" className="input w-full text-sm" rows={4} maxLength={4000} value={notes} onChange={(e) => setNotes(e.target.value)} />
        </div>
        {error && <p className="text-xs text-red-600">{error}</p>}
        <div className="flex justify-end gap-2 pt-1">
          <button className="btn-ghost text-xs px-3 py-1" onClick={onClose}>
            Cancel
          </button>
          <button className="btn-primary text-xs px-3 py-1" onClick={submit} disabled={busy}>
            {busy ? "Saving…" : "Save"}
          </button>
        </div>
      </div>
    </div>
  );
}
