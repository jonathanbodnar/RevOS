"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { trackEvent } from "@/components/track";
import {
  CANCEL_CHANNELS,
  CANCEL_CHANNEL_LABEL,
  CANCEL_REASONS,
  CANCEL_REASON_LABEL,
  type CancelChannel,
  type CancelReason,
} from "@/lib/churn/vocab";

/**
 * The patient page's cancel request card: where the latest request stands
 * (worded on the server), and "Forward cancel request" for clinic admins,
 * providers and super admins. Clinics never cancel plans themselves;
 * Premiere Wellness decides.
 */
export function CancelRequestCard({
  customerId,
  statusText,
  undecided,
  canForward,
  isStaff,
}: {
  customerId: string;
  /** null: no request yet. */
  statusText: string | null;
  /** A request is waiting for a decision (no second one until it's decided). */
  undecided: boolean;
  canForward: boolean;
  isStaff: boolean;
}) {
  const router = useRouter();
  const [, startTransition] = useTransition();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reason, setReason] = useState<CancelReason>("cancellation");
  const [channel, setChannel] = useState<CancelChannel>("phone");
  const [written, setWritten] = useState("");
  const [notes, setNotes] = useState("");

  function show() {
    setOpen(true);
    setError(null);
    trackEvent("ui.cancel_request.open", { target: customerId });
  }
  function close() {
    setOpen(false);
    trackEvent("ui.cancel_request.cancel", { target: customerId });
  }

  async function submit() {
    setBusy(true);
    setError(null);
    const res = await fetch(`/api/clinic/customers/${customerId}/cancel-requests`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        reason,
        ...(isStaff ? { channel } : {}),
        writtenNoticeOn: written || null,
        notes: notes.trim() || null,
      }),
    });
    setBusy(false);
    if (!res.ok) {
      const d = (await res.json().catch(() => ({}))) as { error?: string };
      const msg = d.error || "Couldn't send the request.";
      setError(msg);
      trackEvent("ui.cancel_request.error", { target: customerId, detail: msg });
      return;
    }
    setOpen(false);
    setNotes("");
    setWritten("");
    startTransition(() => router.refresh());
  }

  if (!statusText && !canForward) return null;

  return (
    <div className="card-pad space-y-2">
      <h3 className="text-sm font-semibold text-slate-900">Cancel request</h3>
      {statusText ? (
        <p className="text-sm text-slate-600">{statusText}</p>
      ) : (
        <p className="text-xs text-slate-500">
          Premiere Wellness handles cancellations. If this patient asks to cancel, forward it here.
        </p>
      )}
      {canForward && !undecided && (
        <button className="btn-secondary text-xs px-3 py-1" onClick={show}>
          Forward cancel request
        </button>
      )}

      {open && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4">
          <div className="card-pad w-full max-w-md bg-white space-y-3">
            <h3 className="text-sm font-semibold text-slate-900">Forward cancel request</h3>
            <p className="text-xs text-slate-500">
              {isStaff
                ? "Log the request here, then decide it on Admin → Cancellations."
                : "Premiere Wellness contacts the patient, stops billing and decides any refund. You don't need to cancel anything; the outcome shows on this page."}
            </p>
            <div>
              <label className="label" htmlFor="cr-reason">
                Reason
              </label>
              <select
                id="cr-reason"
                className="input w-full text-sm"
                value={reason}
                onChange={(e) => setReason(e.target.value as CancelReason)}
              >
                {CANCEL_REASONS.map((r) => (
                  <option key={r} value={r}>
                    {CANCEL_REASON_LABEL[r]}
                  </option>
                ))}
              </select>
            </div>
            {isStaff && (
              <div>
                <label className="label" htmlFor="cr-channel">
                  How it came in
                </label>
                <select
                  id="cr-channel"
                  className="input w-full text-sm"
                  value={channel}
                  onChange={(e) => setChannel(e.target.value as CancelChannel)}
                >
                  {CANCEL_CHANNELS.map((c) => (
                    <option key={c} value={c}>
                      {CANCEL_CHANNEL_LABEL[c]}
                    </option>
                  ))}
                </select>
              </div>
            )}
            <div>
              <label className="label" htmlFor="cr-written">
                Came in writing on (optional)
              </label>
              <input
                id="cr-written"
                type="date"
                className="input w-44"
                value={written}
                onChange={(e) => setWritten(e.target.value)}
              />
            </div>
            <div>
              <label className="label" htmlFor="cr-notes">
                Notes (optional)
              </label>
              <textarea
                id="cr-notes"
                className="input w-full text-sm"
                rows={3}
                maxLength={2000}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
              />
            </div>
            {error && <p className="text-xs text-red-600">{error}</p>}
            <div className="flex justify-end gap-2 pt-1">
              <button className="btn-ghost text-xs px-3 py-1" onClick={close}>
                Cancel
              </button>
              <button className="btn-primary text-xs px-3 py-1" onClick={submit} disabled={busy}>
                {busy ? "Sending…" : "Forward request"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
