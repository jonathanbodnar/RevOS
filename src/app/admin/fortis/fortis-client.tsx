"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { trackEvent } from "@/components/track";
import { OpenCustomerLink } from "../transactions/open-customer-link";
import type { ClinicOption } from "../customers/assign-clinic";

type Status = {
  subscriptions: { processor: string; status: string; count: number }[];
  schedules: { processor: string; status: string; count: number }[];
  cards: { active: number; linked: number };
  activeSubscriptionsWithUnlinkedCard: number;
};

type Stuck = {
  attempts: { id: string; kind: string; targetId: string; periodKey: string; amountCents: number; error: string | null; at: string }[];
  unconfirmedCheckouts: number;
  /** Active rows RevOS doesn't bill (from before Dec 2026, never moved). */
  notBilled: {
    kind: "subscription" | "schedule";
    id: string;
    customerId: string;
    /** The clinic to open the patient in (the row's, else the patient's); null: pick one. */
    clinicId: string | null;
    customerClinicId: string | null;
    amountCents: number;
    processor: string;
  }[];
};

type Action =
  | { action: "resolve_attempt"; attemptId: string; outcome: "charged" | "not_charged"; fortisTransactionId?: string }
  | { action: "link_cards"; dryRun: boolean }
  | { action: "billing_preview" }
  | { action: "scan"; from: string; to: string };

/** Fixes offered on scan rows (src/lib/payment-fix.ts). */
type Fix =
  | { action: "fix_link"; chargeId: string; fortisTransactionId: string }
  | { action: "fix_remove_duplicate"; chargeId: string }
  | { action: "fix_record"; fortisTransactionId: string; customerId: string; kind: "sale" | "renewal" | "installment" }
  | { action: "fix_record_refund"; fortisTransactionId: string; expectChargeId?: string }
  | { action: "fix_explain"; fortisTransactionId: string; reason: string }
  | { action: "fix_unexplain"; fortisTransactionId: string };
type OnFix = (key: string, body: Fix) => void;

const count = (rows: Status["subscriptions"], processor: string, status = "active") =>
  rows.filter((r) => r.processor === processor && r.status === status).reduce((n, r) => n + r.count, 0);
/** Active rows with any processor but "fortis": nobody bills them. */
const countNotBilled = (rows: Status["subscriptions"]) =>
  rows.filter((r) => r.processor !== "fortis" && r.status === "active").reduce((n, r) => n + r.count, 0);

const money = (cents: number) => (cents / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });

export function FortisMoveClient({
  configured,
  status,
  unknownAttempts,
  stuck,
  clinics,
  lastRun,
}: {
  configured: boolean;
  status: Status;
  unknownAttempts: number;
  stuck: Stuck;
  clinics: ClinicOption[];
  lastRun: { at: string; metadata: string | null } | null;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{ title: string; data: unknown } | null>(null);
  /** Scan rows fixed since the scan: row key → what happened. */
  const [fixed, setFixed] = useState<Record<string, string>>({});
  const today = new Date().toISOString().slice(0, 10);
  const [from, setFrom] = useState("2026-08-01");
  const [to, setTo] = useState(today);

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
      if (body.action === "scan") setFixed({});
      router.refresh();
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Failed";
      setError(msg);
      trackEvent("ui.admin_fortis_move.error", { detail: `${body.action}:${msg}` });
    } finally {
      setBusy(null);
    }
  }

  async function fix(key: string, body: Fix) {
    setBusy(key);
    setError(null);
    trackEvent("ui.admin_fortis_move.fix", { detail: body.action });
    try {
      const res = await fetch("/api/admin/fortis", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const json = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(json.error || `Failed (${res.status})`);
      setFixed((f) => ({ ...f, [key]: FIX_DONE[body.action] }));
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Failed";
      setError(msg);
      trackEvent("ui.admin_fortis_move.error", { detail: `${body.action}:${msg}` });
    } finally {
      setBusy(null);
    }
  }

  const fortisSubs = count(status.subscriptions, "fortis");
  const fortisPlans = count(status.schedules, "fortis");
  const notBilled = countNotBilled(status.subscriptions) + countNotBilled(status.schedules);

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

      {(stuck.attempts.length > 0 || stuck.notBilled.length > 0 || stuck.unconfirmedCheckouts > 0) && (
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
          {stuck.notBilled.map((m) => (
            <div key={m.id} className="flex flex-wrap items-center gap-2 text-sm border-t border-slate-100 pt-2">
              <span className="text-slate-800">
                {m.kind} {m.id} · {money(m.amountCents)} · from before Dec 2026 ({m.processor}), never moved to RevOS
                billing: nobody bills it
              </span>
              {/* Opens the patient's clinic first (impersonation, audit-logged), then the profile; a row
                  with no clinic gets the clinic picker. The tap is recorded either way. */}
              <span onClickCapture={() => trackEvent("ui.admin_fortis_move.open_patient", { detail: m.kind })}>
                <OpenCustomerLink
                  customerId={m.customerId}
                  clinicId={m.clinicId}
                  customerClinicId={m.customerClinicId}
                  name="Open the patient to cancel or restart it"
                  clinics={clinics}
                />
              </span>
            </div>
          ))}
        </section>
      )}

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <Stat label="Subscriptions RevOS bills" value={fortisSubs} />
        <Stat label="Plans RevOS bills" value={fortisPlans} />
        <Stat label="Active, billed by nobody" value={notBilled} warn={notBilled > 0} />
        <Stat label="Cards linked to Fortis" value={`${status.cards.linked} / ${status.cards.active}`} />
        <Stat label="Active subs on an unlinked card" value={status.activeSubscriptionsWithUnlinkedCard} warn={status.activeSubscriptionsWithUnlinkedCard > 0} />
        <Stat label="Last billing run" value={lastRun ? new Date(lastRun.at).toLocaleString() : "—"} />
      </div>

      <section className="card-pad space-y-3">
        <h2 className="font-semibold text-slate-900">1. Link saved cards</h2>
        <p className="text-sm text-slate-500">
          Matches each card saved before Dec 2026 that has no Fortis token on record to its token (same last four and
          expiry, and the same name or email). Only a single clear match is linked. Nothing is charged.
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
        <h2 className="font-semibold text-slate-900">2. Check</h2>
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
          <ResultView data={result.data} fix={result.title === "Unmatched payments" ? { onFix: fix, fixed, busy } : undefined} />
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

const FIX_DONE: Record<Fix["action"], string> = {
  fix_link: "Linked",
  fix_remove_duplicate: "Removed",
  fix_record: "Recorded",
  fix_record_refund: "Refund recorded",
  fix_explain: "Explained",
  fix_unexplain: "Note removed",
};

/** What each scan list means, shown above it. */
const SCAN_HELP: Record<string, string> = {
  inFortisNotRevos: "Approved in Fortis, missing in RevOS. Record it on the patient (then record its refunds), or say why it isn't a patient payment.",
  linkable: "RevOS rows from LunarPay days that are provably one Fortis sale (the patient's card, no other match). Link gives them the Fortis id.",
  duplicatePlaceholders: "Rows the old LunarPay reconciler added for a payment a real charge already records. Remove checks Fortis first.",
  inRevosNotFortis: "Paid in RevOS with nothing in Fortis behind it. Check each by hand.",
  refundsNotInRevos: "Refunded in Fortis, not shown in RevOS. Record refund puts it on the charge of the newest sale on that card; rows without the button need a person.",
  explained: "Marked as not patient payments, with the refunds on the same card.",
  madeOutsideRevos: "Made in the Fortis portal, not through RevOS.",
};

type FixCtx = { onFix: OnFix; fixed: Record<string, string>; busy: string | null };

/** Counts up top, then the rows (ids, amounts, dates; never card numbers). */
function ResultView({ data, fix }: { data: unknown; fix?: FixCtx }) {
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
            {fix && SCAN_HELP[k] && v.length > 0 && <p className="text-xs text-slate-500">{SCAN_HELP[k]}</p>}
            {v.length > 0 && <Rows rows={v as Record<string, unknown>[]} fix={fix} list={k} />}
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

function Rows({ rows, fix, list }: { rows: Record<string, unknown>[]; fix?: FixCtx; list?: string }) {
  const cols = Array.from(new Set(rows.flatMap((r) => Object.keys(r)))).filter((c) => !fix || (c !== "fix" && c !== "ref")).slice(0, 9);
  const withFix = !!fix && rows.some((r) => r.fix || (list === "explained" && r.kind === "sale"));
  return (
    <div className="overflow-x-auto max-h-80 border border-slate-200 rounded">
      <table className="w-full text-xs">
        <thead className="bg-slate-50 sticky top-0">
          <tr>
            {cols.map((c) => <th key={c} className="text-left px-2 py-1 font-medium text-slate-600">{c}</th>)}
            {withFix && <th className="text-left px-2 py-1 font-medium text-slate-600">fix</th>}
          </tr>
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
              {withFix && fix && <td className="px-2 py-1 whitespace-nowrap"><FixButtons row={r} list={list ?? ""} ctx={fix} /></td>}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function FixButtons({ row, list, ctx }: { row: Record<string, unknown>; list: string; ctx: FixCtx }) {
  const fortisId = typeof row.fortisTransactionId === "string" ? row.fortisTransactionId : "";
  const chargeId = typeof row.chargeId === "string" ? row.chargeId : "";
  const key = `${list}:${fortisId || chargeId}`;
  if (ctx.fixed[key]) return <span className="text-emerald-700">{ctx.fixed[key]}</span>;
  const disabled = !!ctx.busy;
  const btn = "text-indigo-600 underline disabled:opacity-50 mr-2";
  switch (row.fix) {
    case "record_or_explain":
      return (
        <>
          <button
            className={btn}
            disabled={disabled}
            onClick={() => {
              const id = window.prompt("Patient id to record this payment on (from the patient's page address):")?.trim();
              const kind = id ? window.prompt("Was it a sale, a renewal or an installment? Type one (payouts split each differently).", "")?.trim().toLowerCase() : null;
              if (id && (kind === "sale" || kind === "renewal" || kind === "installment")) {
                ctx.onFix(key, { action: "fix_record", fortisTransactionId: fortisId, customerId: id, kind });
              } else trackEvent("ui.admin_fortis_move.dismiss", { detail: id && kind ? "fix_record:bad_kind" : "fix_record" });
            }}
          >
            Record on patient…
          </button>
          <button
            className={btn}
            disabled={disabled}
            onClick={() => {
              const reason = window.prompt("Why isn't this a patient payment? (e.g. company card test, refunded)")?.trim();
              if (reason) ctx.onFix(key, { action: "fix_explain", fortisTransactionId: fortisId, reason });
              else trackEvent("ui.admin_fortis_move.dismiss", { detail: "fix_explain" });
            }}
          >
            Not a patient payment…
          </button>
        </>
      );
    case "link":
      return (
        <button className={btn} disabled={disabled} onClick={() => ctx.onFix(key, { action: "fix_link", chargeId, fortisTransactionId: String(row.ref) })}>
          Link
        </button>
      );
    case "remove_duplicate":
      return (
        <button
          className={btn}
          disabled={disabled}
          onClick={() => {
            if (window.confirm(`Remove this placeholder? Charge ${String(row.ref)} is the real payment for that month.`))
              ctx.onFix(key, { action: "fix_remove_duplicate", chargeId });
            else trackEvent("ui.admin_fortis_move.dismiss", { detail: "fix_remove_duplicate" });
          }}
        >
          Remove duplicate
        </button>
      );
    case "record_refund":
      return (
        <button className={btn} disabled={disabled} onClick={() => ctx.onFix(key, { action: "fix_record_refund", fortisTransactionId: fortisId, expectChargeId: chargeId || undefined })}>
          Record refund
        </button>
      );
  }
  if (list === "explained" && row.kind === "sale" && fortisId) {
    return (
      <button className={btn} disabled={disabled} onClick={() => ctx.onFix(key, { action: "fix_unexplain", fortisTransactionId: fortisId })}>
        Remove note
      </button>
    );
  }
  return null;
}
