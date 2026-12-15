"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { trackEvent } from "@/components/track";

const fmt = (cents: number) =>
  (cents < 0 ? "−" : "") + `$${(Math.abs(cents) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

async function send(url: string, method: string, body?: unknown): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; error: string }> {
  const res = await fetch(url, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  }).catch(() => null);
  const d = (await res?.json().catch(() => ({}))) as { data?: Record<string, unknown>; error?: string } | undefined;
  if (!res || !res.ok) return { ok: false, error: d?.error || "Something went wrong. Try again." };
  return { ok: true, data: d?.data ?? {} };
}

function ErrorText({ error }: { error: string | null }) {
  if (!error) return null;
  return <div className="text-sm text-red-600 bg-red-50 border border-red-100 rounded-md px-3 py-2">{error}</div>;
}

/** Start a payout run for a clinic. */
export function NewRunForm({
  clinics,
  defaults,
}: {
  clinics: { id: string; name: string }[];
  /** Per clinic: the day after its last run (or null), and yesterday. */
  defaults: Record<string, { first: string; last: string }>;
}) {
  const router = useRouter();
  const [clinicId, setClinicId] = useState(clinics[0]?.id ?? "");
  const [first, setFirst] = useState(defaults[clinics[0]?.id ?? ""]?.first ?? "");
  const [last, setLast] = useState(defaults[clinics[0]?.id ?? ""]?.last ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function pick(id: string) {
    setClinicId(id);
    setFirst(defaults[id]?.first ?? "");
    setLast(defaults[id]?.last ?? "");
  }

  async function start(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    const r = await send("/api/admin/payouts/runs", "POST", { clinicId, first, last });
    setBusy(false);
    if (!r.ok) {
      setError(r.error);
      trackEvent("ui.payouts.error", { target: clinicId, detail: r.error });
      return;
    }
    router.push(`/admin/payouts/${r.data.id as string}`);
  }

  if (clinics.length === 0) return <p className="text-sm text-slate-500">No clinics yet.</p>;
  return (
    <form onSubmit={start} className="grid grid-cols-1 sm:grid-cols-4 gap-3 items-end">
      <div>
        <label className="label">Clinic</label>
        <select className="input" value={clinicId} onChange={(e) => pick(e.target.value)}>
          {clinics.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>
      </div>
      <div>
        <label className="label">First day</label>
        <input type="date" className="input" value={first} onChange={(e) => setFirst(e.target.value)} />
      </div>
      <div>
        <label className="label">Last day</label>
        <input type="date" className="input" value={last} onChange={(e) => setLast(e.target.value)} />
      </div>
      <button type="submit" className="btn-primary" disabled={busy || !clinicId || !first || !last}>
        {busy ? "Working out the lines…" : "Start payout run"}
      </button>
      <div className="sm:col-span-4">
        <ErrorText error={error} />
      </div>
    </form>
  );
}

/** Recompute, settle, reopen or delete a payout run. */
export function RunActions({
  runId,
  status,
  totalCents,
  canReopen,
  today,
}: {
  runId: string;
  status: string;
  totalCents: number;
  canReopen: boolean;
  today: string;
}) {
  const router = useRouter();
  const [, startTransition] = useTransition();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [settling, setSettling] = useState(false);
  const [paidOn, setPaidOn] = useState(today);
  const [dueOn, setDueOn] = useState("");
  const [note, setNote] = useState("");

  async function act(action: string, body: Record<string, unknown> = {}) {
    setError(null);
    setBusy(action);
    const r = action === "delete" ? await send(`/api/admin/payouts/runs/${runId}`, "DELETE") : await send(`/api/admin/payouts/runs/${runId}`, "POST", { action, ...body });
    setBusy(null);
    if (!r.ok) {
      setError(r.error);
      trackEvent("ui.payouts.error", { target: runId, detail: `${action}: ${r.error}` });
      return;
    }
    setSettling(false);
    if (action === "delete") router.push("/admin/payouts");
    else startTransition(() => router.refresh());
  }

  const settleLabel = totalCents > 0 ? `Mark ${fmt(totalCents)} paid` : totalCents < 0 ? `Invoice the clinic ${fmt(-totalCents)}` : "Close (nothing owed)";

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-2">
        {status === "draft" && (
          <>
            <button className="btn-secondary text-sm" disabled={!!busy} onClick={() => act("refresh")}>
              {busy === "refresh" ? "Recomputing…" : "Recompute"}
            </button>
            <button
              className="btn-primary text-sm"
              disabled={!!busy}
              onClick={() => {
                setSettling(true);
                trackEvent("ui.payouts.open", { target: runId, detail: "settle" });
              }}
            >
              {settleLabel}
            </button>
            <button
              className="btn-ghost text-sm text-red-600 hover:bg-red-50"
              disabled={!!busy}
              onClick={() => {
                if (confirm("Delete this draft run? Its payments go back to being unclaimed.")) act("delete");
              }}
            >
              Delete draft
            </button>
          </>
        )}
        {status !== "draft" && canReopen && (
          <button
            className="btn-secondary text-sm"
            disabled={!!busy}
            onClick={() => {
              if (confirm(status === "paid" ? "Reopen this run? The payout it recorded is removed." : status === "invoiced" ? "Reopen this run? Its invoice is removed." : "Reopen this run?")) act("reopen");
            }}
          >
            {busy === "reopen" ? "Reopening…" : "Reopen"}
          </button>
        )}
      </div>
      {settling && (
        <div className="card-pad space-y-3 max-w-lg">
          <p className="text-sm text-slate-700">
            {totalCents > 0
              ? `Records a payout of ${fmt(totalCents)} to the clinic. Send the check or transfer yourself; RevOS doesn't move money.`
              : totalCents < 0
                ? `The clinic collected more than it was due. Creates an invoice for ${fmt(-totalCents)}.`
                : "Nothing is owed either way. Closes the run."}
          </p>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="label">{totalCents < 0 ? "Invoice date" : "Paid on"}</label>
              <input type="date" className="input" value={paidOn} onChange={(e) => setPaidOn(e.target.value)} />
            </div>
            {totalCents < 0 && (
              <div>
                <label className="label">Due (default 14 days)</label>
                <input type="date" className="input" value={dueOn} onChange={(e) => setDueOn(e.target.value)} />
              </div>
            )}
          </div>
          <div>
            <label className="label">Note (optional)</label>
            <input className="input" value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. Check #1042" />
          </div>
          <div className="flex gap-2">
            <button
              className="btn-primary text-sm"
              disabled={!!busy || !paidOn}
              onClick={() => act("settle", { expectedTotalCents: totalCents, paidOn, dueOn: dueOn || undefined, note: note || undefined })}
            >
              {busy === "settle" ? "Saving…" : settleLabel}
            </button>
            <button
              className="btn-ghost text-sm"
              onClick={() => {
                setSettling(false);
                trackEvent("ui.payouts.cancel", { target: runId, detail: "settle" });
              }}
            >
              Cancel
            </button>
          </div>
        </div>
      )}
      <ErrorText error={error} />
    </div>
  );
}

/** Record a payment on an invoice, or void it. */
export function InvoiceActions({ invoiceId, remainingCents, canVoid, today }: { invoiceId: string; remainingCents: number; canVoid: boolean; today: string }) {
  const router = useRouter();
  const [, startTransition] = useTransition();
  const [amount, setAmount] = useState((remainingCents / 100).toFixed(2));
  const [paidOn, setPaidOn] = useState(today);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function post(body: Record<string, unknown>) {
    setError(null);
    setBusy(true);
    const r = await send(`/api/admin/payouts/invoices/${invoiceId}`, "POST", body);
    setBusy(false);
    if (!r.ok) {
      setError(r.error);
      trackEvent("ui.payouts.error", { target: invoiceId, detail: `${String(body.action)}: ${r.error}` });
      return;
    }
    startTransition(() => router.refresh());
  }

  return (
    <div className="space-y-3">
      {remainingCents > 0 && (
        <form
          className="grid grid-cols-1 sm:grid-cols-4 gap-2 items-end"
          onSubmit={(e) => {
            e.preventDefault();
            post({ action: "payment", amount, paidOn, note: note || undefined });
          }}
        >
          <div>
            <label className="label">Amount paid</label>
            <input className="input" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
          </div>
          <div>
            <label className="label">Paid on</label>
            <input type="date" className="input" value={paidOn} onChange={(e) => setPaidOn(e.target.value)} />
          </div>
          <div>
            <label className="label">Note</label>
            <input className="input" value={note} onChange={(e) => setNote(e.target.value)} placeholder="Check # or transfer" />
          </div>
          <button type="submit" className="btn-primary text-sm" disabled={busy || !amount}>
            {busy ? "Saving…" : "Record payment"}
          </button>
        </form>
      )}
      {canVoid && (
        <button
          className="btn-ghost text-sm text-red-600 hover:bg-red-50"
          disabled={busy}
          onClick={() => {
            if (confirm("Void this invoice? It stays on the list as void.")) post({ action: "void" });
          }}
        >
          Void invoice
        </button>
      )}
      <ErrorText error={error} />
    </div>
  );
}

/** A one-off invoice (payout runs make their own). */
export function NewInvoiceForm({ clinics, today }: { clinics: { id: string; name: string }[]; today: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [clinicId, setClinicId] = useState(clinics[0]?.id ?? "");
  const [amount, setAmount] = useState("");
  const [issuedOn, setIssuedOn] = useState(today);
  const [dueOn, setDueOn] = useState("");
  const [kind, setKind] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!open) {
    return (
      <button
        className="btn-secondary text-sm"
        onClick={() => {
          setOpen(true);
          trackEvent("ui.payouts.open", { detail: "new_invoice" });
        }}
      >
        New invoice
      </button>
    );
  }
  return (
    <form
      className="card-pad grid grid-cols-1 sm:grid-cols-3 gap-2 items-end"
      onSubmit={async (e) => {
        e.preventDefault();
        setError(null);
        setBusy(true);
        const r = await send("/api/admin/payouts/invoices", "POST", { clinicId, amount, issuedOn, dueOn: dueOn || undefined, kind: kind || undefined, note: note || undefined });
        setBusy(false);
        if (!r.ok) {
          setError(r.error);
          trackEvent("ui.payouts.error", { target: clinicId, detail: `new_invoice: ${r.error}` });
          return;
        }
        router.push(`/admin/payouts/invoices/${r.data.id as string}`);
      }}
    >
      <div>
        <label className="label">Clinic</label>
        <select className="input" value={clinicId} onChange={(e) => setClinicId(e.target.value)}>
          {clinics.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>
      </div>
      <div>
        <label className="label">Amount</label>
        <input className="input" inputMode="decimal" placeholder="0.00" value={amount} onChange={(e) => setAmount(e.target.value)} />
      </div>
      <div>
        <label className="label">For</label>
        <input className="input" placeholder="e.g. Cash sales, November" value={kind} onChange={(e) => setKind(e.target.value)} />
      </div>
      <div>
        <label className="label">Invoice date</label>
        <input type="date" className="input" value={issuedOn} onChange={(e) => setIssuedOn(e.target.value)} />
      </div>
      <div>
        <label className="label">Due</label>
        <input type="date" className="input" value={dueOn} onChange={(e) => setDueOn(e.target.value)} />
      </div>
      <div>
        <label className="label">Note</label>
        <input className="input" value={note} onChange={(e) => setNote(e.target.value)} />
      </div>
      <div className="sm:col-span-3 flex gap-2">
        <button type="submit" className="btn-primary text-sm" disabled={busy || !amount || !clinicId}>
          {busy ? "Saving…" : "Create invoice"}
        </button>
        <button
          type="button"
          className="btn-ghost text-sm"
          onClick={() => {
            setOpen(false);
            trackEvent("ui.payouts.cancel", { detail: "new_invoice" });
          }}
        >
          Cancel
        </button>
      </div>
      <div className="sm:col-span-3">
        <ErrorText error={error} />
      </div>
    </form>
  );
}

