"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { trackEvent } from "@/components/track";

type Key = { id: string; name: string; prefix: string; createdAt: string; lastUsedAt: string | null; revokedAt: string | null };

/** Make, copy (once) and revoke the clinic's API keys. */
export function ApiKeysClient({ keys }: { keys: Key[] }) {
  const router = useRouter();
  const [name, setName] = useState("");
  const [fresh, setFresh] = useState<{ name: string; key: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  async function create(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    const res = await fetch("/api/clinic/api-keys", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name }) }).catch(() => null);
    const d = (await res?.json().catch(() => ({}))) as { data?: { name: string; key: string }; error?: string } | undefined;
    setBusy(false);
    if (!res?.ok || !d?.data) {
      const msg = d?.error || "Couldn't make the key.";
      setError(msg);
      trackEvent("ui.clinic_api.error", { detail: msg });
      return;
    }
    setFresh({ name: d.data.name, key: d.data.key });
    setCopied(false);
    setName("");
    router.refresh();
  }

  async function revoke(id: string) {
    if (!confirm("Revoke this key? Anything using it stops working right away.")) return;
    const res = await fetch(`/api/clinic/api-keys/${id}`, { method: "DELETE" }).catch(() => null);
    if (!res?.ok) {
      trackEvent("ui.clinic_api.error", { target: id, detail: "revoke failed" });
      alert("Couldn't revoke the key.");
      return;
    }
    router.refresh();
  }

  return (
    <div className="space-y-4">
      {fresh && (
        <div className="card-pad border border-amber-200 bg-amber-50 space-y-2">
          <p className="text-sm text-amber-900">
            Copy the key for <span className="font-medium">{fresh.name}</span> now. It isn&apos;t shown again.
          </p>
          <div className="flex gap-2 items-center">
            <code className="text-xs bg-white border border-amber-200 rounded px-2 py-1 break-all flex-1">{fresh.key}</code>
            <button
              className="btn-secondary text-xs"
              onClick={async () => {
                await navigator.clipboard?.writeText(fresh.key).catch(() => {});
                setCopied(true);
                trackEvent("ui.clinic_api_key.copy");
              }}
            >
              {copied ? "Copied" : "Copy"}
            </button>
          </div>
        </div>
      )}
      <form onSubmit={create} className="flex gap-2 items-end flex-wrap">
        <div className="flex-1 min-w-[200px]">
          <label className="label">New key name</label>
          <input className="input" placeholder="e.g. Accounting dashboard" value={name} onChange={(e) => setName(e.target.value)} maxLength={60} />
        </div>
        <button type="submit" className="btn-primary" disabled={busy || !name.trim()}>
          {busy ? "Making…" : "Make a key"}
        </button>
      </form>
      {error && <div className="text-sm text-red-600 bg-red-50 border border-red-100 rounded-md px-3 py-2">{error}</div>}
      <div className="card overflow-hidden">
        <table className="table">
          <thead>
            <tr>
              <th>Name</th>
              <th>Key</th>
              <th>Made</th>
              <th>Last used</th>
              <th className="text-right pr-5">·</th>
            </tr>
          </thead>
          <tbody>
            {keys.length === 0 && (
              <tr>
                <td colSpan={5} className="text-center text-slate-500 py-6">
                  No keys yet.
                </td>
              </tr>
            )}
            {keys.map((k) => (
              <tr key={k.id} className={k.revokedAt ? "opacity-50" : ""}>
                <td className="font-medium text-slate-900">{k.name}</td>
                <td>
                  <code className="text-xs">{k.prefix}…</code>
                </td>
                <td className="text-slate-600">{k.createdAt.slice(0, 10)}</td>
                <td className="text-slate-600">{k.lastUsedAt ? k.lastUsedAt.slice(0, 10) : "Never"}</td>
                <td className="text-right pr-5">
                  {k.revokedAt ? (
                    <span className="text-xs text-slate-500">revoked {k.revokedAt.slice(0, 10)}</span>
                  ) : (
                    <button className="btn-ghost text-xs text-red-600 hover:bg-red-50" onClick={() => revoke(k.id)}>
                      Revoke
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
