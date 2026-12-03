"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { BRAND_PREFIX, STOP_LINE, offerChecks } from "@/lib/texting/messages";

function track(reason: string) {
  void fetch("/api/call-center/events", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "ui.texting_offers.error", reason }),
    keepalive: true,
  }).catch(() => {});
}

export function OffersClient(props: { on: boolean; smsEnabled: boolean; recipients: number; last30: Record<string, number> }) {
  const router = useRouter();
  const [body, setBody] = useState(`${BRAND_PREFIX} \n${STOP_LINE}`);
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const checks = offerChecks(body);
  const ready = props.on && props.recipients > 0 && checks.every((c) => c.ok) && confirm === "SEND";

  async function send() {
    setBusy(true);
    setMsg(null);
    try {
      const res = await fetch("/api/call-center/admin/texting/offers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ body: body.trim(), confirm }),
      });
      const j = (await res.json().catch(() => ({}))) as { data?: { queued: number }; error?: string };
      if (!res.ok) {
        track(res.status === 409 ? "refused" : "server");
        setMsg({ ok: false, text: j.error || "That didn't work." });
        return;
      }
      setMsg({ ok: true, text: `Queued ${j.data?.queued ?? 0} offers. They go out between 11 AM and 8 PM Eastern.` });
      setConfirm("");
      router.refresh();
    } catch {
      track("network");
      setMsg({ ok: false, text: "Couldn't reach the server." });
    } finally {
      setBusy(false);
    }
  }

  const sent = (props.last30.sent ?? 0) + (props.last30.delivered ?? 0);
  return (
    <div className="space-y-5">
      <div className="card-pad space-y-3">
        <div>
          <div className="section-title">Send an offer</div>
          <div className="section-subtitle">
            Marketing texts go only to people who ticked the offers box on the web form (never desk or imported leads), at most 4 a month each,
            between 11 AM and 8 PM Eastern (8 AM to 8 PM everywhere in the US).
          </div>
        </div>
        {!props.on && (
          <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
            {props.smsEnabled ? "Offers are off." : "Texting is off."} Turn {props.smsEnabled ? "offers" : "texting and offers"} on on the{" "}
            <Link href="/call-center/texting" className="underline">
              Texting page
            </Link>{" "}
            first.
          </div>
        )}
        <textarea className="input font-mono text-sm" rows={5} value={body} onChange={(e) => setBody(e.target.value)} aria-label="Offer text" />
        <ul className="space-y-1 text-sm">
          {checks.map((c) => (
            <li key={c.key} className={c.ok ? "text-emerald-700" : "text-red-700"}>
              {c.ok ? "✓" : "✗"} {c.label}
            </li>
          ))}
        </ul>
        <p className="text-sm text-ink">
          Goes to <b>{props.recipients.toLocaleString()}</b> {props.recipients === 1 ? "person" : "people"} with offers consent who haven&apos;t replied STOP
          and are under this month&apos;s cap.
        </p>
        <div className="flex flex-wrap items-end gap-2">
          <div>
            <label className="label" htmlFor="offer-confirm">
              Type SEND to confirm
            </label>
            <input id="offer-confirm" className="input !w-32" value={confirm} onChange={(e) => setConfirm(e.target.value.toUpperCase())} />
          </div>
          <button className="btn-primary" disabled={!ready || busy} onClick={send}>
            {busy ? "Queueing…" : `Queue ${props.recipients.toLocaleString()} offers`}
          </button>
        </div>
        {msg && <div className={`text-sm ${msg.ok ? "text-emerald-700" : "text-red-700"}`}>{msg.text}</div>}
      </div>
      <div className="card-pad text-sm text-ink-muted">
        Last 30 days: {sent} sent, {props.last30.queued ?? 0} waiting, {props.last30.failed ?? 0} failed, {props.last30.skipped ?? 0} skipped.
      </div>
    </div>
  );
}
