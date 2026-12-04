"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition } from "react";
import { formatDate } from "@/lib/format";
import { formatPhone, storablePhone } from "@/lib/phone";
import { coreMetrics, segmentalMetrics, type InBodyTestRow } from "@/lib/inbody-display";

type Test = InBodyTestRow & {
  id: string;
  testedAt: string | null;
  equip: string | null;
  equipSerial: string | null;
  phone: string | null;
  account: string | null;
  matchStatus: string;
  resultStatus: string;
  fetchError: string | null;
  dismissedAt: string | null;
  dismissedReason: string | null;
  customer: { id: string; name: string } | null;
  clinicName: string | null;
};

/**
 * Phone that copies its bare digits on click.
 *
 * Displayed formatted because the table is read by humans, but what lands on
 * the clipboard is the unpunctuated number — that's the form InBody's portal
 * and the device itself use, so it can be pasted straight across.
 */
function CopyPhone({ phone }: { phone: string | null }) {
  const [copied, setCopied] = useState(false);

  if (!phone) return <>—</>;
  const bare = storablePhone(phone) ?? phone;

  async function copy() {
    try {
      await navigator.clipboard.writeText(bare);
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    } catch {
      // Clipboard blocked (insecure context / permissions) — leave the label
      // alone rather than claiming a copy that didn't happen.
    }
  }

  return (
    <button
      type="button"
      onClick={copy}
      title={`Copy ${bare}`}
      className="hover:underline decoration-dotted underline-offset-2 tabular-nums"
    >
      {copied ? <span className="text-green-600">Copied</span> : formatPhone(phone)}
    </button>
  );
}

const TABS = [
  { id: "queue", label: "Needs mapping" },
  { id: "needs_data", label: "Mapped, no data" },
  { id: "mapped", label: "Mapped & syncing" },
  { id: "dismissed", label: "Dismissed" },
  { id: "all", label: "All" },
] as const;

type SearchResult = {
  id: string;
  label: string;
  email: string | null;
  phone: string | null;
  clinic: string | null;
};

export function InBodyClient({
  tests,
  webhookUrl,
  canFetch,
  webhookSecretConfigured,
  tab,
  tabCounts,
}: {
  tests: Test[];
  webhookUrl: string;
  canFetch: boolean;
  webhookSecretConfigured: boolean;
  tab: string;
  tabCounts: Record<string, number>;
}) {
  const router = useRouter();
  const [, startTransition] = useTransition();
  const [expanded, setExpanded] = useState<string | null>(null);
  const [mapFor, setMapFor] = useState<Test | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [conn, setConn] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [syncResult, setSyncResult] = useState<string | null>(null);
  const [backfilling, setBackfilling] = useState(false);
  const [backfillResult, setBackfillResult] = useState<string | null>(null);
  const [rematching, setRematching] = useState(false);
  const [rematchResult, setRematchResult] = useState<string | null>(null);
  const [renormalizing, setRenormalizing] = useState(false);
  const [renormalizeResult, setRenormalizeResult] = useState<string | null>(null);

  async function rematch() {
    setRematching(true);
    setRematchResult(null);
    const res = await fetch("/api/admin/inbody/rematch", { method: "POST" });
    const d = (await res.json().catch(() => ({}))) as {
      scanned?: number;
      matched?: number;
      ambiguous?: number;
      error?: string;
    };
    setRematching(false);
    setRematchResult(
      res.ok
        ? `Scanned ${d.scanned ?? 0}; paired ${d.matched ?? 0}${d.ambiguous ? `; ${d.ambiguous} ambiguous` : ""}.`
        : `Error: ${d.error || "re-match failed"}`,
    );
    startTransition(() => router.refresh());
  }

  async function renormalize() {
    setRenormalizing(true);
    setRenormalizeResult(null);
    const res = await fetch("/api/admin/inbody/renormalize", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // Every stored scan, not the newest 500, so a new field reaches them all.
      body: JSON.stringify({ limit: 2000 }),
    });
    const d = (await res.json().catch(() => ({}))) as {
      scanned?: number;
      updated?: number;
      unreadable?: number;
      withVisceralFat?: number;
      visceralFields?: string[];
      error?: string;
    };
    setRenormalizing(false);
    // The visceral part confirms the field mapping: if no scan got a level,
    // the field names show what the device calls it.
    const visceral =
      d.withVisceralFat || !d.updated
        ? `; visceral fat level on ${d.withVisceralFat ?? 0}`
        : `; no visceral fat level found${d.visceralFields?.length ? ` (fields: ${d.visceralFields.join(", ")})` : ""}`;
    setRenormalizeResult(
      res.ok
        ? `Scanned ${d.scanned ?? 0}; updated ${d.updated ?? 0}${visceral}${d.unreadable ? `; ${d.unreadable} unreadable` : ""}.`
        : `Error: ${d.error || "re-map failed"}`,
    );
    startTransition(() => router.refresh());
  }

  async function toggleDismiss(t: Test) {
    const dismissing = !t.dismissedAt;
    let reason: string | null = null;
    if (dismissing) {
      reason = prompt(
        "Remove this scan from the mapping queue?\n\nOptional: why (e.g. walk-in, not a patient / device test).",
        "",
      );
      // prompt() returns null when cancelled — an empty string is a valid
      // "dismiss with no reason", so only bail on an outright cancel.
      if (reason === null) return;
    }
    setBusyId(t.id);
    await fetch(`/api/admin/inbody/tests/${t.id}/dismiss`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ dismissed: dismissing, reason: reason || undefined }),
    });
    setBusyId(null);
    startTransition(() => router.refresh());
  }

  async function syncToday() {
    setSyncing(true);
    setSyncResult(null);
    const res = await fetch("/api/admin/inbody/sync-today", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    const d = (await res.json().catch(() => ({}))) as {
      found?: number;
      ingested?: number;
      errors?: string[];
    };
    setSyncing(false);
    if (d.errors && d.errors.length > 0) {
      setSyncResult(`Error: ${d.errors[0]}`);
    } else {
      setSyncResult(`Found ${d.found ?? 0}, ingested ${d.ingested ?? 0}.`);
    }
    startTransition(() => router.refresh());
  }

  async function testConnection() {
    setConn("Testing…");
    const res = await fetch("/api/admin/inbody/connection-test", { method: "POST" });
    const d = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      status?: number;
      body?: string;
      egressIp?: string | null;
      keyFingerprint?: string;
      account?: string;
    };
    // A 401 from InBody is the same generic message whether the caller's IP
    // isn't allow-listed, the key is wrong, or the daily quota is spent — so
    // show what we called with, to make those distinguishable.
    const context = [
      d.egressIp ? `from IP ${d.egressIp}` : null,
      d.account ? `account ${d.account}` : null,
      d.keyFingerprint ? `key ${d.keyFingerprint}` : null,
    ]
      .filter(Boolean)
      .join(" · ");
    setConn(
      (d.ok
        ? `Success (HTTP ${d.status})`
        : `Failed (HTTP ${d.status ?? "?"}): ${d.body || "no response"}`) +
        (context ? ` — ${context}` : ""),
    );
  }

  async function backfillExisting() {
    setBackfilling(true);
    setBackfillResult(null);
    const res = await fetch("/api/admin/inbody/backfill", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ limit: 200 }),
    });
    const d = (await res.json().catch(() => ({}))) as {
      scanned?: number;
      fetched?: number;
      mapped?: number;
      remaining?: number;
      stoppedEarly?: boolean;
      errors?: string[];
      error?: string;
    };
    setBackfilling(false);
    if (!res.ok) {
      // The request can die mid-run (each row costs two InBody calls), and the
      // rows already written stay written — so never call that a clean failure.
      setBackfillResult(
        `Interrupted: ${d.error || d.errors?.[0] || "the run did not finish"}. ` +
          `Anything already fetched was saved — reload and run it again to continue.`,
      );
      return;
    }
    setBackfillResult(
      `Scanned ${d.scanned ?? 0}; fetched ${d.fetched ?? 0}; mapped ${d.mapped ?? 0}` +
        `${d.errors?.length ? `; ${d.errors.length} errors` : ""}.` +
        (d.remaining
          ? ` ${d.remaining} still pending — run again to continue.`
          : " Nothing left to backfill.") +
        (d.stoppedEarly ? " (stopped at the time limit)" : ""),
    );
    startTransition(() => router.refresh());
  }

  async function refetch(id: string) {
    setBusyId(id);
    await fetch(`/api/admin/inbody/tests/${id}/refetch`, { method: "POST" });
    setBusyId(null);
    startTransition(() => router.refresh());
  }

  async function unmap(id: string) {
    if (!confirm("Remove the customer mapping for this test?")) return;
    setBusyId(id);
    await fetch(`/api/admin/inbody/tests/${id}/map`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ customerId: null }),
    });
    setBusyId(null);
    startTransition(() => router.refresh());
  }

  return (
    <div className="space-y-4">
      <div className="card-pad space-y-2">
        <div className="text-sm font-semibold text-slate-900">Webhook setup</div>
        <p className="text-xs text-slate-500">
          In LookinBody Web → API Setup → Webhook, enter this URL <em>and</em> add a
          custom header (any name, e.g. <code>apikey</code>) whose value equals{" "}
          <code>INBODY_WEBHOOK_SECRET</code>. Deliveries without that header are
          rejected. LookinBody&apos;s &quot;Send Test&quot; must return 200 for it to
          save the webhook.
        </p>
        {!webhookSecretConfigured && (
          <p className="text-xs text-red-600">
            <code>INBODY_WEBHOOK_SECRET</code> is not set — all incoming webhooks
            are being rejected with 503 until it is configured.
          </p>
        )}
        <div className="flex items-center gap-2">
          <code className="flex-1 text-xs bg-slate-50 border border-slate-200 rounded px-2 py-1.5 break-all">
            {webhookUrl}
          </code>
          <button
            className="btn-ghost text-xs px-2 py-1"
            onClick={() => navigator.clipboard?.writeText(webhookUrl)}
          >
            Copy
          </button>
        </div>
        <div className="flex items-center gap-3 pt-1">
          <button className="btn-ghost text-xs px-2 py-1" onClick={testConnection}>
            Test API connection
          </button>
          {conn && <span className="text-xs text-slate-600">{conn}</span>}
        </div>
        <div className="flex items-center gap-3 pt-1">
          <button className="btn-ghost text-xs px-2 py-1" onClick={syncToday} disabled={syncing}>
            {syncing ? "Syncing…" : "Pull today's InBody data"}
          </button>
          {syncResult && <span className="text-xs text-slate-600">{syncResult}</span>}
        </div>
        <div className="flex items-center gap-3 pt-1">
          <button
            className="btn-ghost text-xs px-2 py-1"
            onClick={backfillExisting}
            disabled={backfilling || !canFetch}
          >
            {backfilling ? "Backfilling…" : "Backfill existing tests"}
          </button>
          {backfillResult && <span className="text-xs text-slate-600">{backfillResult}</span>}
        </div>
        {/* Both of these are deliberately NOT gated on canFetch — they call
            InBody zero times, which is exactly why they still work when the
            data API is down. */}
        <div className="flex items-center gap-3 pt-1">
          <button className="btn-ghost text-xs px-2 py-1" onClick={rematch} disabled={rematching}>
            {rematching ? "Re-matching…" : "Re-run phone matching"}
          </button>
          {rematchResult && <span className="text-xs text-slate-600">{rematchResult}</span>}
        </div>
        <div className="flex items-center gap-3 pt-1">
          <button
            className="btn-ghost text-xs px-2 py-1"
            onClick={renormalize}
            disabled={renormalizing}
          >
            {renormalizing ? "Re-mapping…" : "Re-map stored results"}
          </button>
          {renormalizeResult && (
            <span className="text-xs text-slate-600">{renormalizeResult}</span>
          )}
        </div>
        {!canFetch && (
          <p className="text-xs text-amber-600">
            Metrics fetch requires both <code>INBODY_API_KEY</code> and{" "}
            <code>INBODY_ACCOUNT</code>. Notifications are still stored when
            credentials are unavailable.
          </p>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2 text-sm">
        {TABS.map((t) => (
          <Link
            key={t.id}
            href={`/admin/inbody?filter=${t.id}`}
            className={tab === t.id ? "btn-primary px-3 py-1" : "btn-ghost px-3 py-1"}
          >
            {t.label}
            <span className="ml-1.5 text-xs opacity-70">{tabCounts[t.id] ?? 0}</span>
          </Link>
        ))}
      </div>

      <div className="card overflow-hidden">
        <table className="table">
          <thead>
            <tr>
              <th>Tested</th>
              <th>Phone</th>
              <th>Customer</th>
              <th>Weight / BMI / PBF</th>
              <th>Status</th>
              <th className="text-right pr-3">Actions</th>
            </tr>
          </thead>
          <tbody>
            {tests.length === 0 && (
              <tr>
                <td colSpan={6} className="text-center text-slate-500 py-8">
                  No InBody tests yet.
                </td>
              </tr>
            )}
            {tests.map((t) => (
              <FragmentRow
                key={t.id}
                t={t}
                expanded={expanded === t.id}
                busy={busyId === t.id}
                onToggle={() => setExpanded(expanded === t.id ? null : t.id)}
                onMap={() => setMapFor(t)}
                onUnmap={() => unmap(t.id)}
                onRefetch={() => refetch(t.id)}
                onDismiss={() => toggleDismiss(t)}
                canFetch={canFetch}
              />
            ))}
          </tbody>
        </table>
      </div>

      {mapFor && (
        <MapModal
          test={mapFor}
          onClose={() => setMapFor(null)}
          onMapped={() => {
            setMapFor(null);
            startTransition(() => router.refresh());
          }}
        />
      )}
    </div>
  );
}

function FragmentRow({
  t,
  expanded,
  busy,
  onToggle,
  onMap,
  onUnmap,
  onRefetch,
  onDismiss,
  canFetch,
}: {
  t: Test;
  expanded: boolean;
  busy: boolean;
  onToggle: () => void;
  onMap: () => void;
  onUnmap: () => void;
  onRefetch: () => void;
  onDismiss: () => void;
  canFetch: boolean;
}) {
  const core = coreMetrics(t);
  const summary = `${core[0].value} / ${core[5].value} / ${core[6].value}`;
  return (
    <>
      <tr>
        <td className="text-slate-600 text-xs">
          {t.testedAt ? formatDate(t.testedAt) : "—"}
          {t.equip && <div className="text-slate-400">{t.equip}</div>}
        </td>
        <td className="text-slate-600 text-xs">
          <CopyPhone phone={t.phone} />
        </td>
        <td>
          {t.customer ? (
            <Link
              href={`/clinic/customers/${t.customer.id}`}
              className="text-indigo-600 hover:underline text-sm"
            >
              {t.customer.name}
            </Link>
          ) : (
            <span className="badge-yellow">unmatched</span>
          )}
          {/* Present even on an unmatched scan: it comes from the device's
              clinic, so staff can see whose walk-in this was. */}
          {t.clinicName && (
            <div className="text-xs text-slate-400">
              {t.clinicName}
              {!t.customer && t.equipSerial ? ` · ${t.equipSerial}` : ""}
            </div>
          )}
        </td>
        <td className="text-slate-600 text-xs">{summary}</td>
        <td>
          <ResultBadge status={t.resultStatus} />
          {t.matchStatus === "ambiguous" && (
            <div className="text-xs text-amber-600 mt-0.5">multiple phone matches</div>
          )}
          {t.dismissedAt && (
            <div className="text-xs text-slate-400 mt-0.5">
              dismissed{t.dismissedReason ? `: ${t.dismissedReason}` : ""}
            </div>
          )}
        </td>
        <td className="text-right pr-3">
          <div className="flex items-center justify-end gap-1">
            <button className="btn-ghost text-xs px-2 py-1" onClick={onToggle}>
              {expanded ? "Hide" : "Details"}
            </button>
            {t.customer ? (
              <button className="btn-ghost text-xs px-2 py-1" onClick={onUnmap} disabled={busy}>
                Unmap
              </button>
            ) : (
              <button className="btn-ghost text-xs px-2 py-1" onClick={onMap} disabled={busy}>
                Map
              </button>
            )}
            {canFetch && (
              <button className="btn-ghost text-xs px-2 py-1" onClick={onRefetch} disabled={busy}>
                {busy ? "…" : "Refetch"}
              </button>
            )}
            <button className="btn-ghost text-xs px-2 py-1" onClick={onDismiss} disabled={busy}>
              {t.dismissedAt ? "Restore" : "Dismiss"}
            </button>
          </div>
        </td>
      </tr>
      {expanded && (
        <tr>
          <td colSpan={6} className="bg-slate-50">
            <MetricDetail t={t} />
          </td>
        </tr>
      )}
    </>
  );
}

function MetricDetail({ t }: { t: Test }) {
  const core = coreMetrics(t);
  const seg = segmentalMetrics(t);
  return (
    <div className="p-4 grid grid-cols-1 md:grid-cols-2 gap-6">
      <div>
        <div className="text-xs font-semibold uppercase tracking-wide text-slate-500 mb-2">
          Body composition
        </div>
        <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm">
          {core.map((m) => (
            <div key={m.label} className="flex justify-between border-b border-slate-100 py-1">
              <dt className="text-slate-500">{m.label}</dt>
              <dd className="font-medium text-slate-900">{m.value}</dd>
            </div>
          ))}
        </dl>
      </div>
      <div>
        <div className="text-xs font-semibold uppercase tracking-wide text-slate-500 mb-2">
          Segmental Lean Analysis
        </div>
        <table className="w-full text-sm">
          <thead>
            <tr className="text-slate-400 text-xs">
              <th className="text-left font-normal">Segment</th>
              <th className="text-right font-normal">Lean mass</th>
              <th className="text-right font-normal">%</th>
            </tr>
          </thead>
          <tbody>
            {seg.map((s) => (
              <tr key={s.segment} className="border-b border-slate-100">
                <td className="py-1 text-slate-500">{s.segment}</td>
                <td className="py-1 text-right font-medium text-slate-900">{s.mass}</td>
                <td className="py-1 text-right text-slate-600">{s.pct}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {t.fetchError && (
          <p className="text-xs text-amber-600 mt-3">{t.fetchError}</p>
        )}
      </div>
    </div>
  );
}

function ResultBadge({ status }: { status: string }) {
  const cls =
    status === "fetched"
      ? "badge-green"
      : status === "error"
        ? "badge-red"
        : status === "matched_no_data"
          ? "badge-yellow"
          : "badge-slate";
  return <span className={cls}>{status}</span>;
}

function MapModal({
  test,
  onClose,
  onMapped,
}: {
  test: Test;
  onClose: () => void;
  onMapped: () => void;
}) {
  const [q, setQ] = useState("");
  const [results, setResults] = useState<SearchResult[]>([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const debounce = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (debounce.current) clearTimeout(debounce.current);
    if (q.trim().length < 2) {
      setResults([]);
      return;
    }
    debounce.current = setTimeout(async () => {
      setLoading(true);
      const res = await fetch(`/api/admin/customers/search?q=${encodeURIComponent(q)}`);
      const d = (await res.json().catch(() => ({ results: [] }))) as { results: SearchResult[] };
      setResults(d.results || []);
      setLoading(false);
    }, 250);
    return () => {
      if (debounce.current) clearTimeout(debounce.current);
    };
  }, [q]);

  // Prefill with the test's phone to make matching easy.
  useEffect(() => {
    if (test.phone) setQ(test.phone);
  }, [test.phone]);

  async function map(customerId: string) {
    setSaving(true);
    setError(null);
    const res = await fetch(`/api/admin/inbody/tests/${test.id}/map`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ customerId }),
    });
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    setSaving(false);
    if (!res.ok) {
      setError(body.error || "Mapping failed.");
      return;
    }
    onMapped();
  }

  return (
    <div
      className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4"
      onClick={onClose}
    >
      <div
        className="bg-white rounded-lg shadow-xl w-full max-w-lg p-5 space-y-4"
        onClick={(e) => e.stopPropagation()}
      >
        <div>
          <h3 className="text-sm font-semibold text-slate-900">Map InBody test to a customer</h3>
          <p className="text-xs text-slate-500 mt-0.5">
            Test phone: <CopyPhone phone={test.phone} /> ·{" "}
            {test.testedAt ? formatDate(test.testedAt) : "—"}
          </p>
        </div>
        <input
          autoFocus
          className="input"
          placeholder="Search by name, email, or phone"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        <div className="max-h-72 overflow-auto border border-slate-100 rounded-md divide-y">
          {loading && <div className="p-3 text-xs text-slate-400">Searching…</div>}
          {!loading && results.length === 0 && q.trim().length >= 2 && (
            <div className="p-3 text-xs text-slate-400">No customers found.</div>
          )}
          {results.map((r) => (
            <button
              key={r.id}
              disabled={saving}
              onClick={() => map(r.id)}
              className="w-full text-left px-3 py-2 hover:bg-slate-50 disabled:opacity-50"
            >
              <div className="text-sm font-medium text-slate-900">{r.label}</div>
              <div className="text-xs text-slate-500">
                {[r.email, r.phone && formatPhone(r.phone), r.clinic].filter(Boolean).join(" · ")}
              </div>
            </button>
          ))}
        </div>
        {error && <p className="text-xs text-red-600">{error}</p>}
        <div className="flex justify-end">
          <button className="btn-ghost text-sm" onClick={onClose}>
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}
