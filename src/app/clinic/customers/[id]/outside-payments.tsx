"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { trackEvent } from "@/components/track";

type Entry = { id: string; amountCents: number; collectedOn: string; method: string; methodLabel: string; implementorName: string | null; note: string | null };

const METHODS = [
  { value: "cash", label: "Cash" },
  { value: "cherry", label: "Cherry" },
  { value: "patientnow", label: "PatientNow" },
  { value: "other", label: "Other" },
];

function fmt(cents: number) {
  return `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/**
 * Sales the patient paid at the clinic (cash, Cherry, PatientNow, other). Not
 * charged here: logged so the clinic's payout takes back RevOS's share and
 * the implementor fee. Care Credit has its own card.
 */
export function OutsidePayments({
  customerId,
  entries,
  implementors,
  defaultImplementorId,
}: {
  customerId: string;
  entries: Entry[];
  implementors: { id: string; name: string }[];
  defaultImplementorId: string | null;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [method, setMethod] = useState("cash");
  const [amount, setAmount] = useState("");
  const [date, setDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [implementorId, setImplementorId] = useState(defaultImplementorId ?? "");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function add(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    const res = await fetch(`/api/clinic/customers/${customerId}/outside-payments`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ method, amount, collectedOn: date, implementorId, note: note || undefined }),
    }).catch(() => null);
    setBusy(false);
    if (!res?.ok) {
      const d = (await res?.json().catch(() => ({}))) as { error?: string } | undefined;
      const msg = d?.error || "Failed to log the payment.";
      setError(msg);
      trackEvent("ui.outside_payment.error", { target: customerId, detail: msg });
      return;
    }
    setAmount("");
    setNote("");
    startTransition(() => router.refresh());
  }

  async function remove(id: string) {
    if (!confirm("Delete this payment?")) return;
    const res = await fetch(`/api/clinic/customers/${customerId}/outside-payments/${id}`, { method: "DELETE" }).catch(() => null);
    if (!res?.ok) {
      const d = (await res?.json().catch(() => ({}))) as { error?: string } | undefined;
      const msg = d?.error || "Failed to delete.";
      trackEvent("ui.outside_payment.error", { target: customerId, detail: `delete: ${msg}` });
      alert(msg);
      return;
    }
    startTransition(() => router.refresh());
  }

  const total = entries.reduce((s, e) => s + e.amountCents, 0);
  return (
    <div className="card-pad">
      <div className="flex items-baseline justify-between mb-1">
        <h3 className="text-sm font-semibold text-slate-900">Paid at the clinic</h3>
        {total > 0 && <span className="text-xs text-slate-500">{fmt(total)} logged</span>}
      </div>
      <p className="text-xs text-slate-500 mb-3">
        Cash, Cherry or PatientNow the clinic collected itself. Not charged here: the clinic&apos;s payout takes back RevOS&apos;s
        share and the implementor fee.
      </p>

      {entries.length > 0 && (
        <ul className="divide-y divide-slate-100 mb-4">
          {entries.map((e) => (
            <li key={e.id} className="flex items-center justify-between py-2">
              <div>
                <div className="text-sm font-medium text-slate-900">
                  {fmt(e.amountCents)} <span className="badge-slate ml-1 text-[10px]">{e.methodLabel}</span>
                </div>
                <div className="text-xs text-slate-500">
                  {new Date(e.collectedOn).toLocaleDateString("en-US", { timeZone: "UTC" })}
                  {e.implementorName ? ` · ${e.implementorName}` : ""}
                  {e.note ? ` · ${e.note}` : ""}
                </div>
              </div>
              <button className="btn-ghost text-red-600 hover:bg-red-50 text-xs" disabled={pending} onClick={() => remove(e.id)}>
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}

      <form onSubmit={add} className="space-y-2 border-t border-slate-100 pt-3">
        <div className="grid grid-cols-2 gap-2">
          <div>
            <label className="label">Method</label>
            <select className="input" value={method} onChange={(e) => setMethod(e.target.value)}>
              {METHODS.map((m) => (
                <option key={m.value} value={m.value}>
                  {m.label}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="label">Amount</label>
            <input className="input" inputMode="decimal" placeholder="0.00" value={amount} onChange={(e) => setAmount(e.target.value)} />
          </div>
          <div>
            <label className="label">Date collected</label>
            <input type="date" className="input" value={date} onChange={(e) => setDate(e.target.value)} />
          </div>
          <div>
            <label className="label">Sold by</label>
            <select className="input" value={implementorId} onChange={(e) => setImplementorId(e.target.value)}>
              <option value="">No implementor</option>
              {implementors.map((i) => (
                <option key={i.id} value={i.id}>
                  {i.name}
                </option>
              ))}
            </select>
          </div>
        </div>
        <div>
          <label className="label">Note (optional)</label>
          <input className="input" value={note} onChange={(e) => setNote(e.target.value)} />
        </div>
        {error && <div className="text-sm text-red-600 bg-red-50 border border-red-100 rounded-md px-3 py-2">{error}</div>}
        <button type="submit" className="btn-primary w-full" disabled={busy || !amount}>
          {busy ? "Logging…" : "Log payment"}
        </button>
      </form>
    </div>
  );
}
