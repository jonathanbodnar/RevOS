"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { trackEvent } from "@/components/track";

type Status = {
  subscriptions: { processor: string; status: string; count: number }[];
  schedules: { processor: string; status: string; count: number }[];
  cards: { active: number; linked: number };
  activeSubscriptionsWithUnlinkedCard: number;
};

type Stuck = {
  attempts: { id: string; kind: string; targetId: string; periodKey: string; amountCents: number; error: string | null; at: string }[];
  unconfirmedCheckouts: number;
  moving: { kind: "subscription" | "schedule"; id: string; customerId: string; amountCents: number }[];
};

type Action =
  | { action: "resolve_attempt"; attemptId: string; outcome: "charged" | "not_charged"; fortisTransactionId?: string }
  | { action: "recheck_moving"; kind: "subscription" | "schedule"; id: string }
  | { action: "link_cards"; dryRun: boolean }
  | { action: "move"; dryRun: boolean; limit: number }
  | { action: "move_one"; subscriptionId: string; dryRun: boolean }
  | { action: "billing_preview" }
  | { action: "scan"; from: string; to: string };

const count = (rows: Status["subscriptions"], processor: string, status = "active") =>
  rows.filter((r) => r.processor === processor && r.status === status).reduce((n, r) => n + r.count, 0);

const money = (cents: number) => (cents / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });

export function FortisMoveClient({
  configured,
  status,
  unknownAttempts,
  stuck,
  lastRun,
}: {
  configured: boolean;
  status: Status;
  unknownAttempts: number;
  stuck: Stuck;
  lastRun: { at: string; metadata: string | null } | null;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{ title: string; data: unknown } | null>(null);
  const today = new Date().toISOString().slice(0, 10);
  const [from, setFrom] = useState("2026-08-01");
  const [to, setTo] = useState(today);
  const [oneId, setOneId] = useState("");

  async function run(label: string, body: Action) {
    setBusy(label);
    setError(null);
    trackEvent("ui.admin_fortis_move.run", {
      detail: `${body.action}${"dryRun" in body && body.dryRun ? ":dry" : ""}${"outcome" in body ? `:${body.outcome}` : ""}`,
    });
    try {
      const res = await fetch("/api/admin/fortis", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const json = (await res.json().catch(() => ({}))) as { data?: unknown; error?: string };
      if (!res.ok) throw new Error(json.error || `Failed (${res.status})`);
      setResult({ title: label, data: json.data });
      router.refresh();
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Failed";
      setError(msg);
      trackEvent("ui.admin_fortis_move.error", { detail: `${body.action}:${msg}` });
    } finally {
      setBusy(null);
    }
  }

  const lunarpaySubs = count(status.subscriptions, "lunarpay");
  const movingSubs = count(status.subscriptions, "moving");
  const fortisSubs = count(status.subscriptions, "fortis");
  const lunarpayPlans = count(status.schedules, "lunarpay");
  const fortisPlans = count(status.schedules, "fortis");

  return (
    <div className="space-y-6">
      {!configured && (
        <div className="card-pad border-amber-200 bg-amber-50/60 text-sm text-amber-900">
          Fortis isn&apos;t configured on the server yet. Add FORTIS_DEVELOPER_ID, FORTIS_USER_ID, FORTIS_USER_API_KEY and
          FORTIS_LOCATION_ID in Railway.
        </div>
      )}
      {unknownAttempts > 0 && (
        <div className="card-pad border-red-200 bg-red-50/60 text-sm text-red-900">
          {unknownAttempts} charge{unknownAttempts === 1 ? "" : "s"} got no answer from Fortis. Check them in the Fortis
          portal before anything else; RevOS won&apos;t try those periods again until they&apos;re settled.
        </div>
      )}

      {(stuck.attempts.length > 0 || stuck.moving.length > 0 || stuck.unconfirmedCheckouts > 0) && (
        <section className="card-pad space-y-3 border-red-200">
          <h2 className="font-semibold text-slate-900">Needs a person</h2>
          {stuck.unconfirmedCheckouts > 0 && (
            <p className="text-sm text-red-900">
              {stuck.unconfirmedCheckouts} checkout{stuck.unconfirmedCheckouts === 1 ? "" : "s"} couldn&apos;t be confirmed (audit
              log: payment_link.unconfirmed). Find each in the Fortis portal and tell the clinic.
            </p>
          )}
          {stuck.attempts.map((a) => (
            <div key={a.id} className="flex flex-wrap items-center gap-2 text-sm border-t border-slate-100 pt-2">
              <span className="text-slate-800">
                {a.kind} {a.targetId} · {a.periodKey} · {money(a.amountCents)} · {new Date(a.at).toLocaleString()}
              </span>
              <span className="text-xs text-slate-500">{a.error ?? ""}</span>
              <button
                className="btn-secondary"
                disabled={!!busy}
                onClick={() => {
                  const id = window.prompt("Fortis transaction id for this charge (from the Fortis portal):")?.trim();
                  if (id) void run(`Resolve ${a.id}`, { action: "resolve_attempt", attemptId: a.id, outcome: "charged", fortisTransactionId: id });
                }}
              >
                Fortis charged it…
              </button>
              <button
                className="btn-secondary"
                disabled={!!busy}
                onClick={() => {
                  if (window.confirm("Fortis has no charge for this? The next billing run will charge it."))
                    void run(`Resolve ${a.id}`, { action: "resolve_attempt", attemptId: a.id, outcome: "not_charged" });
                }}
              >
                Not charged
              </button>
            </div>
          ))}
          {stuck.moving.map((m) => (
            <div key={m.id} className="flex flex-wrap items-center gap-2 text-sm border-t border-slate-100 pt-2">
              <span className="text-slate-800">
                {m.kind} {m.id} · {money(m.amountCents)} · LunarPay&apos;s cancel wasn&apos;t confirmed; nobody bills it
              </span>
              <button className="btn-secondary" disabled={!!busy} onClick={() => run(`Re-check ${m.id}`, { action: "recheck_moving", kind: m.kind, id: m.id })}>
                Re-check LunarPay
              </button>
            </div>
          ))}
        </section>
      )}

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <Stat label="Subscriptions RevOS bills" value={fortisSubs} />
        <Stat label="Still at LunarPay" value={lunarpaySubs} warn={lunarpaySubs > 0} />
        <Stat label="Being moved" value={movingSubs} warn={movingSubs > 0} />
        <Stat label="Plans RevOS / LunarPay" value={`${fortisPlans} / ${lunarpayPlans}`} />
        <Stat label="Cards linked to Fortis" value={`${status.cards.linked} / ${status.cards.active}`} />
        <Stat label="Active subs on an unlinked card" value={status.activeSubscriptionsWithUnlinkedCard} warn={status.activeSubscriptionsWithUnlinkedCard > 0} />
        <Stat label="Last billing run" value={lastRun ? new Date(lastRun.at).toLocaleString() : "—"} />
      </div>

      <section className="card-pad space-y-3">
        <h2 className="font-semibold text-slate-900">1. Link saved cards</h2>
        <p className="text-sm text-slate-500">
          Matches each card saved through LunarPay to its Fortis vault (same last four and expiry, and the same name or
          email). Only a single clear match is linked. Nothing is charged.
        </p>
        <div className="flex flex-wrap gap-2">
          <button className="btn-secondary" disabled={!!busy || !configured} onClick={() => run("Link cards (dry run)", { action: "link_cards", dryRun: true })}>
            {busy === "Link cards (dry run)" ? "Checking…" : "Dry run"}
          </button>
          <button className="btn-primary" disabled={!!busy || !configured} onClick={() => run("Link cards", { action: "link_cards", dryRun: false })}>
            {busy === "Link cards" ? "Linking…" : "Link cards"}
          </button>
        </div>
      </section>

      <section className="card-pad space-y-3">
        <h2 className="font-semibold text-slate-900">2. Move billing off LunarPay</h2>
        <p className="text-sm text-slate-500">
          For each subscription and plan LunarPay still bills: cancel it at LunarPay, confirm it&apos;s cancelled, then
          RevOS bills it from LunarPay&apos;s next date. Anything due in the next 2 days waits for a later run. Its card
          must be linked first.
        </p>
        <div className="flex flex-wrap gap-2">
          <button className="btn-secondary" disabled={!!busy || !configured} onClick={() => run("Move (dry run)", { action: "move", dryRun: true, limit: 200 })}>
            {busy === "Move (dry run)" ? "Checking…" : "Dry run (all)"}
          </button>
          <button className="btn-primary" disabled={!!busy || !configured} onClick={() => run("Move 5", { action: "move", dryRun: false, limit: 5 })}>
            {busy === "Move 5" ? "Moving…" : "Move 5"}
          </button>
          <button className="btn-primary" disabled={!!busy || !configured} onClick={() => run("Move 25", { action: "move", dryRun: false, limit: 25 })}>
            {busy === "Move 25" ? "Moving…" : "Move 25"}
          </button>
        </div>
        <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-slate-100">
          <span className="text-sm text-slate-600">Move one subscription (can be due as soon as 2 hours out):</span>
          <input className="input w-72" placeholder="RevOS subscription id" value={oneId} onChange={(e) => setOneId(e.target.value.trim())} />
          <button className="btn-secondary" disabled={!!busy || !configured || !oneId} onClick={() => run("Move one (dry run)", { action: "move_one", subscriptionId: oneId, dryRun: true })}>
            {busy === "Move one (dry run)" ? "Checking…" : "Dry run"}
          </button>
          <button className="btn-primary" disabled={!!busy || !configured || !oneId} onClick={() => run("Move one", { action: "move_one", subscriptionId: oneId, dryRun: false })}>
            {busy === "Move one" ? "Moving…" : "Move this one"}
          </button>
        </div>
      </section>

      <section className="card-pad space-y-3">
        <h2 className="font-semibold text-slate-900">3. Check</h2>
        <div className="flex flex-wrap items-end gap-2">
          <button className="btn-secondary" disabled={!!busy || !configured} onClick={() => run("Billing preview", { action: "billing_preview" })}>
            {busy === "Billing preview" ? "Checking…" : "What billing would charge now"}
          </button>
          <label className="text-sm text-slate-600">
            From <input type="date" className="input ml-1" value={from} onChange={(e) => setFrom(e.target.value)} />
          </label>
          <label className="text-sm text-slate-600">
            To <input type="date" className="input ml-1" value={to} onChange={(e) => setTo(e.target.value)} />
          </label>
          <button className="btn-secondary" disabled={!!busy || !configured} onClick={() => run("Unmatched payments", { action: "scan", from, to })}>
            {busy === "Unmatched payments" ? "Scanning…" : "Scan for unmatched payments"}
          </button>
        </div>
      </section>

      {error && <div className="card-pad border-red-200 bg-red-50/60 text-sm text-red-900">{error}</div>}
      {result && (
        <section className="card-pad space-y-2">
          <h2 className="font-semibold text-slate-900">{result.title}</h2>
          <ResultView data={result.data} />
        </section>
      )}
    </div>
  );
}

function Stat({ label, value, warn }: { label: string; value: number | string; warn?: boolean }) {
  return (
    <div className={`card-pad ${warn ? "border-amber-200" : ""}`}>
      <div className="text-xs text-slate-500">{label}</div>
      <div className={`text-lg font-semibold ${warn ? "text-amber-700" : "text-slate-900"}`}>{value}</div>
    </div>
  );
}

/** Counts up top, then the rows (ids, amounts, dates; never card numbers). */
function ResultView({ data }: { data: unknown }) {
  if (Array.isArray(data)) {
    const counts = data.reduce<Record<string, number>>((m, r: { kind?: string; outcome?: string }) => {
      const k = `${r.kind ?? ""} ${r.outcome ?? ""}`.trim();
      m[k] = (m[k] ?? 0) + 1;
      return m;
    }, {});
    return (
      <div className="space-y-2 text-sm">
        <ul className="list-disc pl-5">
          {Object.entries(counts).map(([k, n]) => (
            <li key={k}>
              {k}: {n}
            </li>
          ))}
        </ul>
        <Rows rows={data as Record<string, unknown>[]} />
      </div>
    );
  }
  const obj = (data ?? {}) as Record<string, unknown>;
  return (
    <div className="space-y-3 text-sm">
      {Object.entries(obj).map(([k, v]) =>
        Array.isArray(v) ? (
          <div key={k}>
            <div className="font-medium text-slate-800">
              {k} ({v.length})
            </div>
            {v.length > 0 && <Rows rows={v as Record<string, unknown>[]} />}
          </div>
        ) : (
          <div key={k}>
            <span className="text-slate-500">{k}:</span>{" "}
            <span className="text-slate-900">{typeof v === "object" ? JSON.stringify(v) : String(v)}</span>
          </div>
        ),
      )}
    </div>
  );
}

function Rows({ rows }: { rows: Record<string, unknown>[] }) {
  const cols = Array.from(new Set(rows.flatMap((r) => Object.keys(r)))).slice(0, 8);
  return (
    <div className="overflow-x-auto max-h-80 border border-slate-200 rounded">
      <table className="w-full text-xs">
        <thead className="bg-slate-50 sticky top-0">
          <tr>{cols.map((c) => <th key={c} className="text-left px-2 py-1 font-medium text-slate-600">{c}</th>)}</tr>
        </thead>
        <tbody>
          {rows.slice(0, 500).map((r, i) => (
            <tr key={i} className="border-t border-slate-100">
              {cols.map((c) => (
                <td key={c} className="px-2 py-1 text-slate-800 whitespace-nowrap">
                  {c === "amountCents" && typeof r[c] === "number"
                    ? money(r[c] as number)
                    : c === "customerId" && r[c]
                    ? <a className="text-indigo-600 underline" href={`/clinic/customers/${String(r[c])}`}>{String(r[c])}</a>
                    : r[c] == null
                    ? "—"
                    : typeof r[c] === "object"
                    ? JSON.stringify(r[c])
                    : String(r[c])}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
