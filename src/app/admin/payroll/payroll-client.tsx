"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { trackEvent } from "@/components/track";

const fmt = (cents: number) => `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

async function send(url: string, method: string, body?: unknown) {
  const res = await fetch(url, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  }).catch(() => null);
  const d = (await res?.json().catch(() => ({}))) as { data?: Record<string, unknown>; error?: string } | undefined;
  return res?.ok ? { ok: true as const, data: d?.data ?? {} } : { ok: false as const, error: d?.error || "Something went wrong. Try again." };
}

/** Start a payroll run (defaults: the most recent 1st–14th or 15th–end). */
export function NewPayrollForm({ defaults }: { defaults: { first: string; last: string; payDate: string } }) {
  const router = useRouter();
  const [first, setFirst] = useState(defaults.first);
  const [last, setLast] = useState(defaults.last);
  const [payDate, setPayDate] = useState(defaults.payDate);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <form
      className="grid grid-cols-1 sm:grid-cols-4 gap-3 items-end"
      onSubmit={async (e) => {
        e.preventDefault();
        setError(null);
        setBusy(true);
        const r = await send("/api/admin/payroll/runs", "POST", { first, last, payDate });
        setBusy(false);
        if (!r.ok) {
          setError(r.error);
          trackEvent("ui.payouts.error", { detail: `payroll_create: ${r.error}` });
          return;
        }
        router.push(`/admin/payroll/${r.data.id as string}`);
      }}
    >
      <div>
        <label className="label">Sales from</label>
        <input type="date" className="input" value={first} onChange={(e) => setFirst(e.target.value)} />
      </div>
      <div>
        <label className="label">Through</label>
        <input type="date" className="input" value={last} onChange={(e) => setLast(e.target.value)} />
      </div>
      <div>
        <label className="label">Pay date</label>
        <input type="date" className="input" value={payDate} onChange={(e) => setPayDate(e.target.value)} />
      </div>
      <button type="submit" className="btn-primary" disabled={busy || !first || !last || !payDate}>
        {busy ? "Adding up commissions…" : "Start payroll run"}
      </button>
      {error && <div className="sm:col-span-4 text-sm text-red-600 bg-red-50 border border-red-100 rounded-md px-3 py-2">{error}</div>}
    </form>
  );
}

/** Bonuses, recompute, mark paid, reopen, delete. */
export function PayrollActions({
  runId,
  status,
  totalCents,
  implementors,
  canReopen,
}: {
  runId: string;
  status: string;
  totalCents: number;
  implementors: { id: string; name: string }[];
  canReopen: boolean;
}) {
  const router = useRouter();
  const [, startTransition] = useTransition();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [implementorId, setImplementorId] = useState(implementors[0]?.id ?? "");
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");

  async function act(action: string, body: Record<string, unknown> = {}) {
    setError(null);
    setBusy(action);
    const r = action === "delete" ? await send(`/api/admin/payroll/runs/${runId}`, "DELETE") : await send(`/api/admin/payroll/runs/${runId}`, "POST", { action, ...body });
    setBusy(null);
    if (!r.ok) {
      setError(r.error);
      trackEvent("ui.payouts.error", { target: runId, detail: `payroll_${action}: ${r.error}` });
      return false;
    }
    if (action === "delete") router.push("/admin/payroll");
    else startTransition(() => router.refresh());
    return true;
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-2">
        {status === "draft" ? (
          <>
            <button className="btn-secondary text-sm" disabled={!!busy} onClick={() => act("refresh")}>
              {busy === "refresh" ? "Recomputing…" : "Recompute commissions"}
            </button>
            <button
              className="btn-primary text-sm"
              disabled={!!busy}
              onClick={() => {
                if (confirm(`Mark ${fmt(totalCents)} paid? Pay the implementors yourself; RevOS doesn't send money.`)) act("pay", { expectedTotalCents: totalCents });
              }}
            >
              {busy === "pay" ? "Saving…" : `Mark ${fmt(totalCents)} paid`}
            </button>
            <button
              className="btn-ghost text-sm text-red-600 hover:bg-red-50"
              disabled={!!busy}
              onClick={() => {
                if (confirm("Delete this draft payroll run?")) act("delete");
              }}
            >
              Delete draft
            </button>
          </>
        ) : (
          canReopen && (
            <button
              className="btn-secondary text-sm"
              disabled={!!busy}
              onClick={() => {
                if (confirm("Reopen this payroll run?")) act("reopen");
              }}
            >
              Reopen
            </button>
          )
        )}
      </div>
      {status === "draft" && implementors.length > 0 && (
        <form
          className="card-pad grid grid-cols-1 sm:grid-cols-4 gap-2 items-end"
          onSubmit={async (e) => {
            e.preventDefault();
            if (await act("add_bonus", { implementorId, amount, note })) {
              setAmount("");
              setNote("");
            }
          }}
        >
          <div>
            <label className="label">Bonus for</label>
            <select className="input" value={implementorId} onChange={(e) => setImplementorId(e.target.value)}>
              {implementors.map((i) => (
                <option key={i.id} value={i.id}>
                  {i.name}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="label">Amount</label>
            <input className="input" inputMode="decimal" placeholder="0.00" value={amount} onChange={(e) => setAmount(e.target.value)} />
          </div>
          <div>
            <label className="label">Why</label>
            <input className="input" placeholder="e.g. 10 sales in a week" value={note} onChange={(e) => setNote(e.target.value)} />
          </div>
          <button type="submit" className="btn-secondary text-sm" disabled={!!busy || !amount || !implementorId}>
            {busy === "add_bonus" ? "Adding…" : "Add bonus"}
          </button>
        </form>
      )}
      {error && <div className="text-sm text-red-600 bg-red-50 border border-red-100 rounded-md px-3 py-2">{error}</div>}
    </div>
  );
}

export function RemoveBonusButton({ runId, lineId }: { runId: string; lineId: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  return (
    <button
      className="btn-ghost text-xs text-red-600 hover:bg-red-50"
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        const r = await send(`/api/admin/payroll/runs/${runId}`, "POST", { action: "remove_bonus", lineId });
        setBusy(false);
        if (!r.ok) {
          trackEvent("ui.payouts.error", { target: runId, detail: `payroll_remove_bonus: ${r.error}` });
          alert(r.error);
          return;
        }
        router.refresh();
      }}
    >
      Remove
    </button>
  );
}
