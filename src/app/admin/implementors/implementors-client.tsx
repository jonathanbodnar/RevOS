"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { formatMoneyCents } from "@/lib/format";
import { trackEvent } from "@/components/track";

type Implementor = {
  id: string;
  name: string;
  commissionCents: number;
  isActive: boolean;
  customerCount: number;
  defaultClinicId: string | null;
  /** Their public flash link (null: none yet). */
  linkUrl: string | null;
  linkUsedAt: string | null;
  /** Logins that can sign in (their dashboard). */
  logins: number;
  today: { clinicName: string | null; source: string } | null;
};

const SOURCE_LABEL: Record<string, string> = { schedule: "scheduled", default: "usual", off: "off", none: "not scheduled" };

export function ImplementorsClient({
  implementors,
  clinics,
}: {
  implementors: Implementor[];
  clinics: { id: string; name: string }[];
}) {
  const router = useRouter();
  const [, startTransition] = useTransition();
  const [name, setName] = useState("");
  const [commission, setCommission] = useState("140.00");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function add(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    const res = await fetch("/api/admin/implementors", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name,
        commissionCents: Math.round(parseFloat(commission || "0") * 100),
      }),
    });
    setBusy(false);
    if (!res.ok) {
      const d = (await res.json().catch(() => ({}))) as { error?: string };
      setError(d.error || "Failed to add implementor.");
      return;
    }
    setName("");
    setCommission("140.00");
    startTransition(() => router.refresh());
  }

  async function patch(id: string, body: Record<string, unknown>) {
    const res = await fetch(`/api/admin/implementors/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const d = (await res.json().catch(() => ({}))) as { error?: string };
      setError(d.error || "Couldn't save.");
      trackEvent("ui.admin_implementors.error", { detail: `patch:${d.error ?? res.status}` });
    }
    startTransition(() => router.refresh());
  }

  async function makeLink(i: Implementor) {
    if (i.linkUrl && !confirm(`Make a new link for ${i.name}? The old one stops working.`)) return;
    trackEvent("ui.admin_implementors.link_create", { detail: i.linkUrl ? "replace" : "new" });
    const res = await fetch(`/api/admin/implementors/${i.id}/link`, { method: "POST" });
    const d = (await res.json().catch(() => ({}))) as { data?: { url: string }; error?: string };
    if (!res.ok || !d.data) {
      setError(d.error || "Couldn't make the link.");
      trackEvent("ui.admin_implementors.error", { detail: `link:${d.error ?? res.status}` });
      return;
    }
    await navigator.clipboard?.writeText(d.data.url).catch(() => undefined);
    startTransition(() => router.refresh());
  }

  async function revokeLink(i: Implementor) {
    if (!confirm(`Turn off ${i.name}'s link? It stops working at once.`)) return;
    trackEvent("ui.admin_implementors.link_revoke");
    const res = await fetch(`/api/admin/implementors/${i.id}/link`, { method: "DELETE" }).catch(() => null);
    if (!res?.ok) {
      setError("Couldn't turn the link off. Try again.");
      trackEvent("ui.admin_implementors.error", { detail: `revoke:${res?.status ?? "network"}` });
    }
    startTransition(() => router.refresh());
  }

  async function remove(id: string) {
    if (!confirm("Delete this implementor? Their customers keep their history.")) return;
    await fetch(`/api/admin/implementors/${id}`, { method: "DELETE" });
    startTransition(() => router.refresh());
  }

  return (
    <div className="space-y-6">
      <form onSubmit={add} className="card-pad flex flex-wrap items-end gap-3">
        <div className="flex-1 min-w-[180px]">
          <label className="label">Name</label>
          <input
            className="input"
            required
            placeholder="Jane Implementor"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </div>
        <div className="w-40">
          <label className="label">Commission ($ / down payment)</label>
          <input
            className="input"
            inputMode="decimal"
            value={commission}
            onChange={(e) => setCommission(e.target.value)}
          />
        </div>
        <button className="btn-primary" disabled={busy}>
          {busy ? "Adding…" : "Add implementor"}
        </button>
        {error && (
          <div className="w-full text-sm text-red-600 bg-red-50 border border-red-100 rounded-md px-3 py-2">
            {error}
          </div>
        )}
      </form>

      <div className="card overflow-hidden">
        <table className="table">
          <thead>
            <tr>
              <th>Name</th>
              <th>Usual clinic</th>
              <th>Today</th>
              <th>Flash link</th>
              <th>Commission</th>
              <th>Customers</th>
              <th>Status</th>
              <th className="text-right pr-3">Actions</th>
            </tr>
          </thead>
          <tbody>
            {implementors.length === 0 && (
              <tr>
                <td colSpan={8} className="text-center text-slate-500 py-8">
                  No implementors yet.
                </td>
              </tr>
            )}
            {implementors.map((i) => (
              <tr key={i.id}>
                <td className="font-medium text-slate-900">
                  <Link className="underline" href={`/admin/implementors/${i.id}`}>
                    {i.name}
                  </Link>
                  <div className="text-xs text-slate-500">{i.logins ? `${i.logins} login${i.logins === 1 ? "" : "s"}` : "No login yet"}</div>
                </td>
                <td>
                  <select
                    className="input !py-1 text-sm"
                    value={i.defaultClinicId ?? ""}
                    onChange={(e) => {
                      trackEvent("ui.admin_implementors.set_usual_clinic", { detail: e.target.value ? "set" : "none" });
                      void patch(i.id, { defaultClinicId: e.target.value || null });
                    }}
                  >
                    <option value="">None</option>
                    {clinics.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                </td>
                <td className="text-sm text-slate-700">
                  {i.today ? (
                    <>
                      {i.today.clinicName ?? "—"} <span className="text-xs text-slate-500">({SOURCE_LABEL[i.today.source] ?? i.today.source})</span>
                    </>
                  ) : (
                    "—"
                  )}
                </td>
                <td className="text-sm">
                  {i.linkUrl ? (
                    <div className="flex flex-wrap items-center gap-1">
                      <button
                        className="btn-ghost text-xs px-2 py-1"
                        onClick={() => {
                          trackEvent("ui.admin_implementors.link_copy");
                          void navigator.clipboard?.writeText(i.linkUrl!);
                        }}
                      >
                        Copy link
                      </button>
                      <button className="btn-ghost text-xs px-2 py-1" onClick={() => void makeLink(i)}>
                        New link
                      </button>
                      <button className="btn-ghost text-xs px-2 py-1 text-red-600" onClick={() => void revokeLink(i)}>
                        Turn off
                      </button>
                      <div className="w-full text-xs text-slate-500">{i.linkUsedAt ? `Last used ${new Date(i.linkUsedAt).toLocaleString()}` : "Not used yet"}</div>
                    </div>
                  ) : (
                    <button className="btn-secondary text-xs px-2 py-1" disabled={!i.isActive} onClick={() => void makeLink(i)}>
                      Make link (copies it)
                    </button>
                  )}
                </td>
                <td>{formatMoneyCents(i.commissionCents)}</td>
                <td className="text-slate-600">{i.customerCount}</td>
                <td>
                  <span className={i.isActive ? "badge-green" : "badge-slate"}>
                    {i.isActive ? "active" : "inactive"}
                  </span>
                </td>
                <td className="text-right pr-3">
                  <div className="flex items-center justify-end gap-1">
                    <button
                      className="btn-ghost text-xs px-2 py-1"
                      onClick={() => {
                        const v = prompt("New commission ($ per down payment)", (i.commissionCents / 100).toFixed(2));
                        if (v === null) return;
                        const cents = Math.round(parseFloat(v) * 100);
                        if (!Number.isNaN(cents) && cents >= 0) patch(i.id, { commissionCents: cents });
                      }}
                    >
                      Edit fee
                    </button>
                    <button
                      className="btn-ghost text-xs px-2 py-1"
                      onClick={() => patch(i.id, { isActive: !i.isActive })}
                    >
                      {i.isActive ? "Deactivate" : "Activate"}
                    </button>
                    <button
                      className="btn-ghost text-red-600 hover:bg-red-50 text-xs px-2 py-1"
                      onClick={() => remove(i.id)}
                    >
                      Delete
                    </button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
