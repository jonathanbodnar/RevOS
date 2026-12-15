"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { formatPhone } from "@/lib/phone";
import { textProblems } from "@/lib/texting/messages";

type Settings = {
  smsEnabled: boolean;
  marketingEnabled: boolean;
  accountTextsEnabled: boolean;
  smsFromNumber: string | null;
  messagingProfileId: string | null;
  smsHelpText: string | null;
};
type Outbound = { id: string; at: string; phone: string; kind: string; status: string; detail: string };
type Inbound = { id: string; at: string; phone: string; text: string };

const STATUS_BADGE: Record<string, string> = {
  queued: "badge-yellow",
  sent: "badge-indigo",
  delivered: "badge-green",
  failed: "badge-red",
  skipped: "badge-slate",
};

async function call<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { ...init, headers: { "Content-Type": "application/json" } });
  const body = (await res.json().catch(() => ({}))) as { data?: T; error?: string };
  if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
  return body.data as T;
}

/** Page errors, dismissed confirmations and switch taps, recorded as a code only. */
function track(reason: string, action: "ui.texting.error" | "ui.texting.dismiss" | "ui.texting.account_toggle" = "ui.texting.error") {
  void fetch("/api/call-center/events", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action, reason }),
    keepalive: true,
  }).catch(() => {});
}

export function TextingClient(props: {
  settings: Settings;
  defaultHelp: string;
  numbers: { e164: string; clinic: string }[];
  consent: { appointments: number; marketing: number; optedOut: number; account: number };
  telnyx: { apiKey: boolean; webhookKey: boolean; appUrl: string | null };
  outbound: Outbound[];
  inbound: Inbound[];
}) {
  const router = useRouter();
  const s = props.settings;
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string; where: string } | null>(null);
  const known = props.numbers.some((n) => n.e164 === s.smsFromNumber);
  const [from, setFrom] = useState(s.smsFromNumber ?? "");
  const [other, setOther] = useState(!known && !!s.smsFromNumber);
  const [help, setHelp] = useState(s.smsHelpText ?? props.defaultHelp);
  const [testTo, setTestTo] = useState("");

  async function run(where: string, fn: () => Promise<string>, errReason: string) {
    setBusy(where);
    setMsg(null);
    try {
      setMsg({ ok: true, text: await fn(), where });
      router.refresh();
    } catch (e) {
      track(errReason);
      setMsg({ ok: false, text: e instanceof Error ? e.message : "That didn't work.", where });
    } finally {
      setBusy(null);
    }
  }
  const save = (where: string, patch: Record<string, unknown>, done: string) =>
    run(where, async () => {
      await call("/api/call-center/admin/texting", { method: "PUT", body: JSON.stringify(patch) });
      return done;
    }, `${where}_failed`);

  function toggleTexting() {
    if (!s.smsEnabled) {
      const ok = window.confirm(
        "Turn texting on?\n\nPatients with consent will start getting texts from Premier Wellness: booked, moved and cancelled texts from the desk, reminders before each appointment, and answers to STOP, START, HELP and YES.\n\nOnly do this once the Telnyx campaign is approved and this number is assigned to it.",
      );
      if (!ok) return track("texting_on", "ui.texting.dismiss");
    }
    void save("switch", { smsEnabled: !s.smsEnabled }, s.smsEnabled ? "Texting is off. Nothing more will be sent." : "Texting is on.");
  }
  function toggleOffers() {
    if (!s.marketingEnabled) {
      const ok = window.confirm(
        "Turn offers on?\n\nOffers only ever go to people who ticked the offers box on the web form, at most 4 a month each, 11 AM to 8 PM Eastern. Nothing is sent until someone queues an offer.",
      );
      if (!ok) return track("offers_on", "ui.texting.dismiss");
    }
    void save("offers", { marketingEnabled: !s.marketingEnabled }, s.marketingEnabled ? "Offers are off." : "Offers are on.");
  }
  function toggleAccountTexts() {
    if (!s.accountTextsEnabled) {
      const ok = window.confirm(
        "Turn account texts on?\n\nPatients who ticked the account-texts box get texts from Premier Wellness about their plan: a welcome at the sale, receipts, a reminder before each renewal, a link when a card is declined, and card requests when a sale has no card.\n\nOnly do this once the Telnyx campaign lists these messages (some carry a save-card link).",
      );
      if (!ok) return track("account_on", "ui.texting.dismiss");
    }
    track(s.accountTextsEnabled ? "off" : "on", "ui.texting.account_toggle");
    void save(
      "account",
      { accountTextsEnabled: !s.accountTextsEnabled },
      s.accountTextsEnabled ? "Account texts are off." : "Account texts are on.",
    );
  }

  const helpProblems = help.trim() ? textProblems(help.trim(), "help") : [];
  const note = (where: string) =>
    msg && msg.where === where ? <div className={`text-sm mt-2 ${msg.ok ? "text-emerald-700" : "text-red-700"}`}>{msg.text}</div> : null;

  return (
    <div className="space-y-6 max-w-5xl">
      <div className="card-pad space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div className="section-title">Texting</div>
            <div className="section-subtitle">Texts go out as Premier Wellness from one number. Nothing is sent while texting is off.</div>
          </div>
          <span className={s.smsEnabled ? "badge-green" : "badge-slate"}>{s.smsEnabled ? "On" : "Off"}</span>
        </div>
        <div className={`rounded-lg border px-4 py-3 text-sm ${s.smsEnabled ? "border-emerald-100 bg-emerald-50 text-emerald-900" : "border-amber-200 bg-amber-50 text-amber-900"}`}>
          {s.smsEnabled ? (
            <>Texting is on. Patients with consent get appointment texts, and replies are answered.</>
          ) : (
            <>
              <b className="font-semibold">Texting is off.</b> Turning it on sends real texts to patients who agreed: booked, moved and cancelled
              texts from the desk, reminders 2 days, 1 day and the same day before each appointment, and answers to STOP, START, HELP and YES.
              Only turn it on once the Telnyx campaign is approved and the number below is assigned to it.
            </>
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          <button className={s.smsEnabled ? "btn-danger" : "btn-primary"} disabled={busy !== null || (!s.smsEnabled && !s.smsFromNumber)} onClick={toggleTexting}>
            {s.smsEnabled ? "Turn texting off" : "Turn texting on"}
          </button>
          <button className="btn-secondary" disabled={busy !== null || !s.smsEnabled} onClick={toggleOffers}>
            {s.marketingEnabled ? "Turn offers off" : "Turn offers on"}
          </button>
          <button className="btn-secondary" disabled={busy !== null || !s.smsEnabled} onClick={toggleAccountTexts}>
            {s.accountTextsEnabled ? "Turn account texts off" : "Turn account texts on"}
          </button>
          <Link href="/call-center/texting/offers" className="btn-ghost">
            Send an offer
          </Link>
        </div>
        {!s.smsFromNumber && <p className="text-xs text-ink-subtle">Pick the number below before turning texting on.</p>}
        {note("switch")}
        {note("offers")}
        {note("account")}
        <p className="text-xs text-ink-subtle">
          Account texts (welcome, receipts, renewal reminders, card texts) are {s.accountTextsEnabled ? "on" : "off"}. They need their own
          switch because the Telnyx campaign has to list them first.
        </p>
        <p className="text-xs text-ink-subtle">
          On file: {props.consent.appointments} {props.consent.appointments === 1 ? "number" : "numbers"} with appointment texts on,{" "}
          {props.consent.account} with account texts on, {props.consent.marketing} with offers on, {props.consent.optedOut} replied STOP.
        </p>
      </div>

      <div className="card-pad space-y-4">
        <div>
          <div className="section-title">Number</div>
          <div className="section-subtitle">Every text goes out from this number, and replies come back to it.</div>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <div>
            <label className="label" htmlFor="sms-from">
              Texts go out from
            </label>
            <select
              id="sms-from"
              className="input !w-auto"
              value={other ? "__other" : from}
              onChange={(e) => {
                if (e.target.value === "__other") {
                  setOther(true);
                  setFrom("");
                } else {
                  setOther(false);
                  setFrom(e.target.value);
                }
              }}
            >
              <option value="">Pick a number</option>
              {props.numbers.map((n) => (
                <option key={n.e164} value={n.e164}>
                  {formatPhone(n.e164)} ({n.clinic})
                </option>
              ))}
              <option value="__other">Another number in Telnyx…</option>
            </select>
          </div>
          {other && <input className="input !w-48" placeholder="+12145550100" value={from} onChange={(e) => setFrom(e.target.value)} aria-label="Number (E.164)" />}
          <button className="btn-secondary" disabled={busy !== null || !from || from === s.smsFromNumber} onClick={() => save("number", { smsFromNumber: from }, "Number saved.")}>
            Save number
          </button>
        </div>
        {note("number")}

        <div className="border-t border-line pt-4">
          <div className="text-sm font-medium text-ink">Connect texting in Telnyx</div>
          <p className="text-sm text-ink-muted mt-0.5">
            Points this number&apos;s messaging profile at RevOS ({props.telnyx.appUrl ?? "this site"}/api/webhooks/telnyx), so delivery reports and
            replies (STOP, HELP, YES) reach us. Creates a US-only profile if the number has none. Assign the number to the approved 10DLC campaign in
            the Telnyx portal as well.
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-3">
            <button
              className="btn-secondary"
              disabled={busy !== null || !s.smsFromNumber || !props.telnyx.apiKey}
              onClick={() =>
                run(
                  "connect",
                  async () => {
                    const r = await call<{ created: boolean }>("/api/call-center/admin/texting/connect", { method: "POST" });
                    return r.created ? "Created a messaging profile and put the number on it." : "The number's messaging profile now sends events to RevOS.";
                  },
                  "connect_failed",
                )
              }
            >
              {busy === "connect" ? "Connecting…" : s.messagingProfileId ? "Connect again" : "Connect texting in Telnyx"}
            </button>
            <span className="text-xs text-ink-subtle">
              {!props.telnyx.apiKey
                ? "Set TELNYX_API_KEY first."
                : !props.telnyx.webhookKey
                  ? "Set TELNYX_PUBLIC_KEY, or replies will be refused."
                  : s.messagingProfileId
                    ? `Messaging profile ${s.messagingProfileId}`
                    : "Not connected yet."}
            </span>
          </div>
          {note("connect")}
        </div>
      </div>

      <div className="card-pad space-y-3">
        <div>
          <div className="section-title">HELP reply</div>
          <div className="section-subtitle">Sent when someone texts HELP or INFO. Set the support phone and email here once they&apos;re known.</div>
        </div>
        <textarea className="input" rows={3} value={help} onChange={(e) => setHelp(e.target.value)} aria-label="HELP reply" />
        <div className="flex flex-wrap items-center gap-3 text-xs">
          <span className={help.trim().length > 320 ? "text-red-700" : "text-ink-subtle"}>{help.trim().length} / 320</span>
          {helpProblems.map((p) => (
            <span key={p} className="text-red-700">
              It {p}.
            </span>
          ))}
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            className="btn-secondary"
            disabled={busy !== null || helpProblems.length > 0 || help.trim() === (s.smsHelpText ?? props.defaultHelp)}
            onClick={() => save("help", { smsHelpText: help.trim() === props.defaultHelp ? null : help.trim() }, "HELP reply saved.")}
          >
            Save HELP reply
          </button>
          {s.smsHelpText && (
            <button
              className="btn-ghost"
              disabled={busy !== null}
              onClick={() => {
                setHelp(props.defaultHelp);
                void save("help", { smsHelpText: null }, "Back to the default HELP reply.");
              }}
            >
              Use the default
            </button>
          )}
        </div>
        {note("help")}
      </div>

      <div className="card-pad space-y-3">
        <div>
          <div className="section-title">Send a test text</div>
          <div className="section-subtitle">To your own phone. It goes through every check except consent, so texting must be on.</div>
        </div>
        <div className="flex flex-wrap gap-2">
          <input className="input !w-48" placeholder="(214) 555-0100" value={testTo} onChange={(e) => setTestTo(e.target.value)} aria-label="Send a test to" />
          <button
            className="btn-secondary"
            disabled={busy !== null || testTo.replace(/\D/g, "").length < 10}
            onClick={() =>
              run(
                "test",
                async () => (await call<{ message: string }>("/api/call-center/admin/texting/test", { method: "POST", body: JSON.stringify({ phone: testTo }) })).message,
                "test_failed",
              )
            }
          >
            {busy === "test" ? "Sending…" : "Send test"}
          </button>
        </div>
        {note("test")}
      </div>

      <div className="card overflow-hidden">
        <div className="px-5 pt-4 pb-3">
          <div className="section-title">Texts sent</div>
          <div className="section-subtitle">The latest 50, Central time. Skipped texts say why.</div>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-left text-[11px] uppercase tracking-wider text-ink-subtle border-y border-line">
              <tr>
                <th className="px-5 py-2 font-medium">Time</th>
                <th className="px-3 py-2 font-medium">To</th>
                <th className="px-3 py-2 font-medium">Text</th>
                <th className="px-3 py-2 font-medium">Status</th>
                <th className="px-5 py-2 font-medium">Detail</th>
              </tr>
            </thead>
            <tbody>
              {props.outbound.length === 0 && (
                <tr>
                  <td colSpan={5} className="px-5 py-4 text-ink-muted">
                    No texts yet.
                  </td>
                </tr>
              )}
              {props.outbound.map((m) => (
                <tr key={m.id} className="border-b border-line last:border-b-0">
                  <td className="px-5 py-2 tabular-nums text-ink-muted whitespace-nowrap">{m.at}</td>
                  <td className="px-3 py-2 tabular-nums whitespace-nowrap">{m.phone}</td>
                  <td className="px-3 py-2">{m.kind}</td>
                  <td className="px-3 py-2">
                    <span className={STATUS_BADGE[m.status] ?? "badge-slate"}>{m.status}</span>
                  </td>
                  <td className="px-5 py-2 text-ink-muted">{m.detail}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className="card overflow-hidden">
        <div className="px-5 pt-4 pb-3">
          <div className="section-title">Texts received</div>
          <div className="section-subtitle">The latest 30. Replies that aren't a keyword also show in the lead&apos;s history on the desk.</div>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-left text-[11px] uppercase tracking-wider text-ink-subtle border-y border-line">
              <tr>
                <th className="px-5 py-2 font-medium">Time</th>
                <th className="px-3 py-2 font-medium">From</th>
                <th className="px-5 py-2 font-medium">Text</th>
              </tr>
            </thead>
            <tbody>
              {props.inbound.length === 0 && (
                <tr>
                  <td colSpan={3} className="px-5 py-4 text-ink-muted">
                    No replies yet.
                  </td>
                </tr>
              )}
              {props.inbound.map((m) => (
                <tr key={m.id} className="border-b border-line last:border-b-0">
                  <td className="px-5 py-2 tabular-nums text-ink-muted whitespace-nowrap">{m.at}</td>
                  <td className="px-3 py-2 tabular-nums whitespace-nowrap">{m.phone}</td>
                  <td className="px-5 py-2">{m.text}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
